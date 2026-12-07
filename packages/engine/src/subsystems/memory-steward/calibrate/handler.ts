/**
 * memory.steward.calibrate — 召回地板校准批任务 + 遥测汇总（OP-RECALL-1 P3）
 *
 * 陈旧（换签名/题库/分位、语料 ≥1.5×、超期）时重算地板；随后汇总 near_miss /
 * anchor_bypass 计数与 top-1 分布桶。惰性触发（检索路径）之外的兜底，兼作
 * 校准失败后的重试面。无校准能力的 store 静默跳过。
 */

import type {
  SubsystemInput,
  SubsystemOutput,
  InjectedDependencies,
} from '@octopi-agent/engine/harness/collaboration/autonomous-subsystem/types.js';

const DEP_MEMORY_STORE = 'memoryStore';
const DEP_CONFIG = '__subsystem_config__';

interface CalibrateConfig {
  /** 遥测汇总窗口（默认 7 天） */
  reportWindowMs?: number;
  /**
   * near-miss 率告警阈值（默认 1.0）：窗口内 near-miss 样本数 / 有产出检索数 ≥ 此值
   * 即视为「地板可能过高」——按规格 §3.3 提前重算 + 出报告（v1 不自动降地板）。
   */
  nearMissWarnRatio?: number;
}

/** 校准能力的 duck-typed 面：InMemory / 第三方 store 无此方法组 */
interface CalibratableStore {
  computeRecallFloor: () => Promise<{
    floor: number;
    sampleCount: number;
    corpusSize: number;
    quantile: number;
  } | null>;
  calibrationStaleStatus: () => { stale: boolean; reason?: string };
  recallTelemetryStats: (opts?: { sinceMs?: number }) => {
    nearMiss: number;
    anchorBypass: number;
    floorPassBuckets: Array<{ bucket: string; count: number }>;
    writeFailed?: boolean;
  };
  /** 闸门计数读口（OP-RECALL-2 P2'；无则报告里不带闸门段） */
  recallGateStats?: () => {
    pass: number;
    drop: number;
    fallbackPass: number;
    fallbackDrop: number;
    readFailed?: boolean;
    writeFailed?: boolean;
  };
  calibratedRecallFloor?: number | null;
}

async function handler(
  _input: SubsystemInput,
  deps?: InjectedDependencies,
): Promise<SubsystemOutput> {
  const memoryStore = deps?.[DEP_MEMORY_STORE] as CalibratableStore | undefined;
  if (!memoryStore) {
    throw new Error('memory.steward.calibrate: memoryStore not injected');
  }
  const config = (deps?.[DEP_CONFIG] as CalibrateConfig | undefined) ?? {};
  const reportWindowMs = config.reportWindowMs ?? 604_800_000;
  const nearMissWarnRatio = config.nearMissWarnRatio ?? 1.0;

  if (
    typeof memoryStore.computeRecallFloor !== 'function' ||
    typeof memoryStore.calibrationStaleStatus !== 'function' ||
    typeof memoryStore.recallTelemetryStats !== 'function'
  ) {
    // InMemory 等无校准能力：跳过不算失败
    return {
      act: {
        mode: 'inject',
        status: 'success',
        target: 'memory-store',
        messages: [{
          role: 'system',
          content: 'memory.steward.calibrate skipped (store has no recall calibration)',
        }],
        ops: [],
      },
      signals: [],
    };
  }

  const status = memoryStore.calibrationStaleStatus();
  const telemetry = memoryStore.recallTelemetryStats({ sinceMs: Date.now() - reportWindowMs });
  // 闸门计数（OP-RECALL-2 P2'）：F1 常量定标的数据源之一；store 不支持则不带该段
  const gate =
    typeof memoryStore.recallGateStats === 'function' ? memoryStore.recallGateStats() : null;

  // near-miss 率 = 窗口内 near-miss 样本 / 有产出（top-1 过地板）检索数。
  // 率高 = 大量条目压着地板下沿落选 → 地板可能过高（规格 §3.3：报告，不自动降）
  const floorPassRetrieves = telemetry.floorPassBuckets.reduce((s, b) => s + b.count, 0);
  const nearMissRatio = telemetry.nearMiss / Math.max(1, floorPassRetrieves);
  const floorPossiblyTooHigh = nearMissRatio >= nearMissWarnRatio;

  // 陈旧或 near-miss 率超阈都重算（后者即规格的「突增提前重算」；缓存命中时重算零 API 成本）
  const record =
    status.stale || floorPossiblyTooHigh ? await memoryStore.computeRecallFloor() : null;
  const floorLabel = record
    ? record.floor.toFixed(3)
    : (memoryStore.calibratedRecallFloor ?? null) !== null
      ? 'kept'
      : 'none';

  return {
    act: {
      mode: 'inject',
      status: 'success',
      target: 'memory-store',
      messages: [{
        role: 'system',
        content:
          `memory.steward.calibrated stale=${status.stale}` +
          `${status.reason ? ` reason=${status.reason}` : ''}` +
          ` floor=${floorLabel}` +
          ` samples=${record?.sampleCount ?? '-'} corpus=${record?.corpusSize ?? '-'}` +
          ` near_miss=${telemetry.nearMiss} anchor_bypass=${telemetry.anchorBypass}` +
          ` near_miss_ratio=${nearMissRatio.toFixed(2)}` +
          `${floorPossiblyTooHigh ? ' floor_possibly_too_high' : ''}` +
          `${telemetry.writeFailed ? ' telemetry_write_failed' : ''}` +
          (gate
            ? ` gate_pass=${gate.pass} gate_drop=${gate.drop} fallback_pass=${gate.fallbackPass} fallback_drop=${gate.fallbackDrop}`
            : '') +
          `${gate?.readFailed ? ' gate_stats_read_failed' : ''}`,
      }],
      ops: [],
    },
    signals: [{
      action: 'suggest',
      reason: 'Recall floor calibration maintenance pass',
      data: {
        stale: status.stale,
        reason: status.reason ?? null,
        record,
        telemetry: { ...telemetry, floorPassRetrieves, nearMissRatio, floorPossiblyTooHigh },
        reportWindowMs,
      },
    }],
  };
}

export default {
  handler,
  contract: { input: 'CalibrateInput', output: 'CalibrateResult' },
  dependencies: [DEP_MEMORY_STORE],
};

export { handler };
