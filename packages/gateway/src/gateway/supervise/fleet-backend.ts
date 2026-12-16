/**
 * supervise/fleet-backend — FleetRunBackend（arch/service-topology-p0c.md §4.2）。
 *
 * 对 gateway 其余部分呈现与 RemoteRunBackend 相同的契约面（startRun / control / health），
 * 内部把 N 个 run 实例当一个服务路由（§2.2：run 服务=实例池，一实例一进程一端口）。
 *
 * 路由规则（§4.2 + 2026-11-11 securityIntegrity 修复对齐）：
 * - `startRun`：sticky（sessionId → instanceId，会话亲和 §7.1）+ per-session 单飞闸门
 *   （§5.1 run lease 近似：同会话第二个并发 run 直拒）；新会话选 ready 且 inFlight 最低实例。
 * - `control`：session-scoped（op 带 sessionId）→ sticky 实例；fleet-wide 维护 op
 *   （retireAgent/reloadAgent/setClientTools/reattestSecurity/probeAgent）→ fan-out 全部实例
 *   （每实例都持有全量装配，必须逐实例应用）；`pulse` → pulse 归属实例单发。
 * - `health`：聚合（inFlightRuns/retiredRunners 求和；mountedAgents 取 max——同一批 agent
 *   的多副本）；不可达实例进 `unreachableInstances`（fail-loud 可见）。
 *
 * pulse lease（§5.2）：归属表 key → instanceId 由本类持有（单一事实源），归属**决策**
 * 归 PulseScheduler（首见分配 / 持有者消失转移）；本类只按表定向。
 *
 * @module gateway/supervise/fleet-backend
 */

import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { RunBackendHealth } from '@octopi-agent/engine/harness/activation/run-backend.js';
import type {
  RunControlOp,
  RunControlResponse,
  PulseSpec,
  RunSmokeReport,
} from '@octopi-agent/engine/harness/activation/run-protocol.js';
import type { RunRequest } from '@octopi-agent/engine/harness/activation/index.js';
import type { InstanceRecord, RouteConfig } from './registry.js';

/** 实例级契约面（RemoteRunBackend 即其实现） */
export interface InstanceBackend {
  startRun(req: RunRequest): AsyncIterable<AgentEvent>;
  control(op: RunControlOp, options?: { timeoutMs?: number | null }): Promise<RunControlResponse>;
  health(): Promise<RunBackendHealth>;
  /** 冒烟（健康门 §4.3）：装配热路径自检，不是 run */
  smoke(): Promise<RunSmokeReport>;
  /** 停止实例（drain 收摊用；幂等） */
  stop(): Promise<void>;
  /** 实例信息（registry 回填 port/pid 的真源；可选——假实现可省） */
  info?: { port: number; pid: number };
}

/** 注册条目：事实（record）+ 执行面（backend） */
export interface FleetEntry {
  record: InstanceRecord;
  backend: InstanceBackend;
}

/** fleet-wide 维护 op：每实例都持有全量装配，必须 fan-out 应用 */
const FLEET_WIDE_OPS = new Set([
  'retireAgent',
  'reloadAgent',
  'setClientTools',
  'reattestSecurity',
  // MAJ-2：每实例都持有 knowledge 准入快照，必须逐实例同步（否则旧快照 fail-open）
  'syncKnowledgeState',
]);

/**
 * run lease 记录（§7.2，P1-2 单飞换骨）：同会话至多一个活动 run。
 * TTL 是记录泄漏兜底（run 终态回调/onExit 丢失时可抢占回收）；
 * 续租由 run-notify 活动事件驱动（Q1 拍板：事件+进程存活判据+超长 TTL）。
 */
interface RunLeaseRecord {
  sessionId: string;
  instanceId: string;
  runId: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface FleetRunBackendOptions {
  /**
   * 路由期望状态（§5.1，与 FleetOps 共享同一对象）：新会话只进
   * versionPointer 版本的 ready 副本（§4.2）。
   */
  route: RouteConfig;
  /**
   * run lease TTL（毫秒；配置字段 fleet.leaseTtlMs，缺省 12h——超长兜底语义，
   * 活动事件持续续租，正常 run 终态即释放，TTL 只回收泄漏记录）。
   */
  leaseTtlMs?: number;
}

export class FleetRunBackend {
  private readonly entries = new Map<string, FleetEntry>();
  /** 会话亲和（§7.1）：sticky sessionId → instanceId */
  private readonly sticky = new Map<string, string>();
  /** run lease 表（§7.2，P1-2）：同会话至多一个活动 run；TTL 兜底 + 活动事件续租 */
  private readonly runLeases = new Map<string, RunLeaseRecord>();
  private leaseTtlMs: number;
  /** pulse lease 归属表（§5.2）：key → 持有 instanceId */
  private readonly pulseOwner = new Map<string, string>();
  /** 回执路由表：notify 的 callId/approvalId/askId → 源实例（点对点回执第三类 op） */
  private readonly replyRoute = new Map<string, string>();
  private readonly route: RouteConfig;

  /**
   * @param options - route（期望状态，与 FleetOps 共享同一对象；新会话按 versionPointer 定版本）
   */
  constructor(options: FleetRunBackendOptions) {
    this.route = options.route;
    this.leaseTtlMs = options.leaseTtlMs ?? 43_200_000;
  }

  /**
   * 注册实例（重复 instanceId fail-loud）。
   * @param entry - 实例记录 + 执行面
   * @returns void
   */
  register(entry: FleetEntry): void {
    if (this.entries.has(entry.record.instanceId)) {
      throw new Error(`supervise: instance "${entry.record.instanceId}" already registered`);
    }
    this.entries.set(entry.record.instanceId, entry);
  }

  /**
   * 注销实例：sticky 与 pulse 归属随之失效（下次路由/调度时重分配）。
   * @param instanceId - 实例标识
   * @returns 是否存在并移除
   */
  unregister(instanceId: string): boolean {
    const removed = this.entries.delete(instanceId);
    for (const [sessionId, id] of [...this.sticky]) {
      if (id === instanceId) this.sticky.delete(sessionId);
    }
    for (const [key, id] of [...this.pulseOwner]) {
      if (id === instanceId) this.pulseOwner.delete(key);
    }
    for (const [key, id] of [...this.replyRoute]) {
      if (id === instanceId) this.replyRoute.delete(key);
    }
    for (const [sid, lease] of [...this.runLeases]) {
      if (lease.instanceId === instanceId) this.runLeases.delete(sid);
    }
    return removed;
  }

  /**
   * @returns 全部注册条目快照
   */
  list(): FleetEntry[] {
    return [...this.entries.values()];
  }

  /**
   * run 派发：sticky + run lease + 最少负载分配（§4.2）。错误经事件流抛（契约错误面两形态之一）。
   * lease 语义（§7.2，P1-2 单飞换骨）：同会话至多一个活动 run，冲突直拒 `lease_held`
   * （带持有者 instanceId/runId/剩余 TTL——fail-loud 可见性）；TTL 过期记录可抢占回收。
   * @param req - run 请求（纯数据）
   * @returns 协议事件流
   */
  startRun(req: RunRequest): AsyncIterable<AgentEvent> {
    const self = this;
    return (async function* () {
      const now = Date.now();
      const held = self.runLeases.get(req.sessionId);
      if (held && held.expiresAt > now) {
        throw new Error(
          `supervise: lease_held — session "${req.sessionId}" run lease held by instance ` +
            `"${held.instanceId}" (run ${held.runId}, ttl ${held.expiresAt - now}ms remaining)`,
        );
      }
      const target = self.resolveForRun(req.sessionId);
      const runId = randomUUID();
      self.runLeases.set(req.sessionId, {
        sessionId: req.sessionId,
        instanceId: target.record.instanceId,
        runId,
        acquiredAt: now,
        expiresAt: now + self.leaseTtlMs,
      });
      self.sticky.set(req.sessionId, target.record.instanceId);
      target.record.load.inFlightRuns += 1;
      try {
        yield* target.backend.startRun(req);
      } finally {
        const cur = self.runLeases.get(req.sessionId);
        if (cur?.runId === runId) self.runLeases.delete(req.sessionId);
        target.record.load.inFlightRuns = Math.max(0, target.record.load.inFlightRuns - 1);
      }
    })();
  }

  /**
   * lease 续租（run-notify 活动事件驱动，Q1 拍板）：刷 TTL；无 lease 为 no-op。
   * @param sessionId - 会话 id
   * @returns void
   */
  renewRunLease(sessionId: string, fromInstance?: string): void {
    const held = this.runLeases.get(sessionId);
    // MIN-1：只认持有实例的续租（防旁观实例的 notify 误延长他人 lease）
    if (held && (fromInstance === undefined || held.instanceId === fromInstance)) {
      held.expiresAt = Date.now() + this.leaseTtlMs;
    }
  }

  /**
   * TTL 播种（config.fleet.leaseTtlMs；启动 config 播种区调用，与 replicasPerVersion 同区）。
   * @param leaseTtlMs - TTL 毫秒（正整数）
   * @returns void
   */
  setLeaseTtlMs(leaseTtlMs: number): void {
    this.leaseTtlMs = leaseTtlMs;
  }

  /**
   * lease 快照（诊断/拒信息）。
   * @param sessionId - 会话 id
   * @returns 当前 lease；无则 undefined
   */
  runLeaseSnapshot(
    sessionId: string,
  ): { instanceId: string; runId: string; expiresAt: number } | undefined {
    const held = this.runLeases.get(sessionId);
    return held
      ? { instanceId: held.instanceId, runId: held.runId, expiresAt: held.expiresAt }
      : undefined;
  }

  /**
   * 结构化 fan-out（P1-3 漂移处置编排用）：全部注册实例逐个派发，返回 per-instance
   * 成败明细。control() 的 fleet-wide 聚合复用本方法（单一 fan-out 事实源）。
   * @param op - fleet-wide 控制 op
   * @param options.timeoutMs - 传输层预算透传
   * @returns 每实例结果数组（instanceId / ok / error 可选）
   */
  async fanOut(
    op: RunControlOp,
    options?: { timeoutMs?: number | null },
  ): Promise<
    Array<{ instanceId: string; ok: boolean; error?: string }>
  > {
    const targets = [...this.entries.values()];
    const results = await Promise.allSettled(
      targets.map((entry) => entry.backend.control(op, options)),
    );
    return results.map((result, i) => {
      const instanceId = targets[i].record.instanceId;
      if (result.status === 'rejected') {
        return {
          instanceId,
          ok: false,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        };
      }
      return result.value.ok
        ? { instanceId, ok: true }
        : { instanceId, ok: false, error: result.value.error.message };
    });
  }

  /**
   * 控制派发：session-scoped → sticky 实例；fleet-wide → fan-out；pulse → 归属实例。
   * 未知 op 形态 fail-loud（不静默吞）。
   * @param op - 纯数据控制 op
   * @returns 执行结果（ok:false 不抛——调用方裁决）
   */
  async control(op: RunControlOp, options?: { timeoutMs?: number | null }): Promise<RunControlResponse> {
    if (op.type === 'pulse') {
      const owner = this.pulseOwner.get(op.key);
      if (!owner) {
        return {
          ok: false,
          error: { message: `supervise: no pulse owner for key "${op.key}"` },
        };
      }
      const entry = this.entries.get(owner);
      if (!entry) {
        return {
          ok: false,
          error: { message: `supervise: pulse owner "${owner}" for key "${op.key}" is gone` },
        };
      }
      return entry.backend.control(op, options);
    }

    // 点对点回执（实现期暴露的第三类 op）：notify 出处已登记源实例，按回执键定向；
    // 一问一答，成功即拆除路由（callId/approvalId/askId 实例内唯一）
    const replyKey =
      op.type === 'approvalReply'
        ? `approval:${op.approvalId}`
        : op.type === 'clientToolResult'
          ? `clientTool:${op.callId}`
          : op.type === 'jobToolResult'
            ? `jobTool:${op.callId}`
            : op.type === 'messageToolResult'
              ? `messageTool:${op.callId}`
              : op.type === 'askUserReply'
                ? `askUser:${op.askId}`
                : undefined;
    if (replyKey) {
      const owner = this.replyRoute.get(replyKey);
      if (!owner) {
        return { ok: false, error: { message: `supervise: no reply route for "${replyKey}"` } };
      }
      const entry = this.entries.get(owner);
      if (!entry) {
        return { ok: false, error: { message: `supervise: reply target "${owner}" for "${replyKey}" is gone` } };
      }
      const res = await entry.backend.control(op, options);
      // 一问一答无论成败都是终态（MAJ-1：失败残留即泄漏）
      this.replyRoute.delete(replyKey);
      return res;
    }

    if (op.type === 'contextHealth') {
      // MAJ-2：诊断探针（agentId 维度，无 sessionId）——每实例全量装配，任一可答；
      // 取最闲 ready 实例透传原始结果（不走 fan-out 的 appliedOn 形状）。
      try {
        return (await this.pickLeastLoaded().backend.control(op, options));
      } catch (err) {
        return {
          ok: false,
          error: { message: `supervise: contextHealth unreachable: ${err instanceof Error ? err.message : String(err)}` },
        };
      }
    }

    if (FLEET_WIDE_OPS.has(op.type)) {
      const targets = [...this.entries.values()];
      if (targets.length === 0) {
        return { ok: false, error: { message: `supervise: no instances for fleet-wide op "${op.type}"` } };
      }
      const perInstance = await this.fanOut(op, options);
      const failed: string[] = [];
      for (const r of perInstance) {
        if (!r.ok) {
          failed.push(`${r.instanceId}: ${r.error}`);
        }
      }
      if (failed.length > 0) {
        return {
          ok: false,
          error: { message: `supervise: fleet-wide "${op.type}" failed on ${failed.length}/${targets.length}: ${failed.join('; ')}` },
        };
      }
      return {
        ok: true,
        result: {
          appliedOn: perInstance.filter((r) => r.ok).map((r) => r.instanceId),
          perInstance,
        },
      };
    }

    if ('sessionId' in op && typeof op.sessionId === 'string') {
      // MIN-9：该会话从未跑过 run（无 sticky）时落到最闲实例——单机多实例下可能是
      // 跨进程写同一会话文件（进程内 sessionLock 不跨进程）。P1 run lease 正式化；
      // 这里显式留痕，不静默。inboxOffer 例外收紧（NIT-5）：它是「有无活跃 Run」的
      // 探测，无 sticky 且无 lease = 无活跃 Run（'dispatched' 常态答案）不告警；
      // 无 sticky 却有 lease（网关重启后残留）才是真写风险，照告。
      if (
        !this.sticky.has(op.sessionId) &&
        (op.type !== 'inboxOffer' || this.runLeases.has(op.sessionId))
      ) {
        console.warn(
          `[supervise] session-scoped "${op.type}" for "${op.sessionId}" has no sticky instance (no prior run); routing to least-loaded — cross-process session writes are lease-unprotected until P1`,
        );
      }
      const entry = this.resolveForSession(op.sessionId);
      return entry.backend.control(op, options);
    }

    return {
      ok: false,
      error: { message: `supervise: unrouteable control op "${op.type}" (no sessionId, not fleet-wide, not pulse)` },
    };
  }

  /**
   * 健康聚合（§4.2）：求和 inFlight/retired、max mountedAgents、pulses 按 key 去重；
   * 不可达实例列名可见（fail-loud，不静默丢）。
   * @returns 聚合健康报告
   */
  async health(): Promise<RunBackendHealth> {
    const targets = [...this.entries.values()];
    const results = await Promise.allSettled(targets.map((entry) => entry.backend.health()));
    let mountedAgents = 0;
    let inFlightRuns = 0;
    let retiredRunners = 0;
    const pulses = new Map<string, PulseSpec>();
    const unreachableInstances: string[] = [];
    for (const [i, result] of results.entries()) {
      const instanceId = targets[i].record.instanceId;
      if (result.status === 'rejected') {
        unreachableInstances.push(instanceId);
        continue;
      }
      const h = result.value;
      mountedAgents = Math.max(mountedAgents, h.mountedAgents);
      inFlightRuns += h.inFlightRuns;
      retiredRunners += h.retiredRunners;
      for (const spec of h.pulses ?? []) {
        if (!pulses.has(spec.key)) pulses.set(spec.key, spec);
      }
    }
    return {
      mountedAgents,
      inFlightRuns,
      retiredRunners,
      pulses: [...pulses.values()],
      ...(unreachableInstances.length > 0 ? { unreachableInstances } : {}),
    };
  }

  /**
   * 疏散实例（drain 开始时调，幂等）：清其 sticky 亲和与 pulse 归属（§5.2「持有实例
   * drain → 转移」）。归属实际转移由 PulseScheduler 下个 resync 周期执行（其他实例同 key 接棒）。
   * @param instanceId - 实例标识
   * @returns void
   */
  evacuate(instanceId: string): void {
    for (const [sessionId, id] of [...this.sticky]) {
      if (id === instanceId) this.sticky.delete(sessionId);
    }
    for (const [key, id] of [...this.pulseOwner]) {
      if (id === instanceId) this.pulseOwner.delete(key);
    }
  }

  // ── pulse lease 面（决策归 PulseScheduler，本类持表定向）──

  /**
   * 脉搏自述清单（带来源实例；PulseScheduler 归属决策的输入）。
   * @returns 实例 × PulseSpec 清单（不可达实例跳过）
   */
  async pulseInventory(): Promise<Array<{ instanceId: string; spec: PulseSpec }>> {
    const targets = [...this.entries.values()];
    const results = await Promise.allSettled(targets.map((entry) => entry.backend.health()));
    const inventory: Array<{ instanceId: string; spec: PulseSpec }> = [];
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') continue;
      for (const spec of result.value.pulses ?? []) {
        inventory.push({ instanceId: targets[i].record.instanceId, spec });
      }
    }
    return inventory;
  }

  /**
   * @param key - 脉搏键
   * @returns 持有实例 id（无归属则 undefined）
   */
  resolvePulseOwner(key: string): string | undefined {
    return this.pulseOwner.get(key);
  }

  /**
   * 写入 pulse 归属（幂等；实例必须已注册——fail-loud）。
   * @param key - 脉搏键
   * @param instanceId - 持有实例
   * @returns void
   */
  setPulseOwner(key: string, instanceId: string): void {
    if (!this.entries.has(instanceId)) {
      throw new Error(`supervise: cannot assign pulse "${key}" to unregistered instance "${instanceId}"`);
    }
    this.pulseOwner.set(key, instanceId);
  }

  /**
   * 拆除 pulse 归属（key 消失时由调度器清理）。
   * @param key - 脉搏键
   * @returns void
   */
  clearPulseOwner(key: string): void {
    this.pulseOwner.delete(key);
  }

  // ── 诊断 ──

  /**
   * 登记回执路由（notify 出处登记 callId/approvalId/askId → 源实例；回执类 control 按此定向）。
   * @param key - 回执键（调用方拼 `approval:<id>` / `clientTool:<id>` / `askUser:<id>`）
   * @param instanceId - 源实例
   * @returns void
   */
  setReplyRoute(key: string, instanceId: string): void {
    if (!this.entries.has(instanceId)) {
      throw new Error(`supervise: cannot route reply "${key}" to unregistered instance "${instanceId}"`);
    }
    this.replyRoute.set(key, instanceId);
  }

  /**
   * @param sessionId - 会话 id
   * @returns 当前 sticky 目标（未分配则 undefined）
   */
  routeOf(sessionId: string): string | undefined {
    return this.sticky.get(sessionId);
  }

  /**
   * @param sessionId - 会话 id
   * @returns 该会话是否有活动 run（run lease 有效即在跑；TTL 过期视为泄漏记录）
   */
  isInFlight(sessionId: string): boolean {
    const held = this.runLeases.get(sessionId);
    return held !== undefined && held.expiresAt > Date.now();
  }

  // ── 内部路由 ──

  private resolveForSession(sessionId: string): FleetEntry {
    const stickyId = this.sticky.get(sessionId);
    if (stickyId) {
      const entry = this.entries.get(stickyId);
      // 只有 ready 实例保有亲和（MAJ-5 修订 §7.1 旧语义）：drain = 停止接一切新 run
      //（含 sticky 会话后续），否则在途归零可能永不收敛；failed 同样失效。
      if (entry && entry.record.state === 'ready') return entry;
      this.sticky.delete(sessionId);
    }
    // 新会话按权重抽版本（P1-4 canary §6；sticky 会话不迁移），版本内选最闲
    return this.pickLeastLoaded(this.pickVersionForSession(sessionId));
  }

  private resolveForRun(sessionId: string): FleetEntry {
    return this.resolveForSession(sessionId);
  }

  /**
   * 新会话版本抽样（§6：会话级按权重抽，sticky 不迁移）。确定性 hash(sessionId)：
   * 同会话在同权重下稳定落同版本（可测、可重放），分布近似权重。
   * @param sessionId - 会话 id（抽样键）
   * @returns 选中的版本
   */
  private pickVersionForSession(sessionId: string): string {
    // MIN-7：运行期黑洞退避——抽样只在「有 ready 副本」的权重版本里选
    //（drain/崩溃可让某版本暂空；命中即抛会黑洞化新会话，退到有副本版本 + warn）
    const withReady = new Set(
      this.list()
        .filter((e) => e.record.state === 'ready')
        .map((e) => e.record.version),
    );
    const weights = [...this.route.weights.entries()].filter(
      ([v, w]) => w > 0 && withReady.has(v),
    );
    if (weights.length < [...this.route.weights.values()].filter((w) => w > 0).length) {
      console.warn(
        '[Supervise] weighted version with no ready replica — sampling falls back to versions with replicas',
      );
    }
    if (weights.length === 0) return this.route.versionPointer;
    if (weights.length === 1) return weights[0][0];
    let h = 0;
    for (let i = 0; i < sessionId.length; i += 1) {
      h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
    }
    const slot = h % 100;
    let acc = 0;
    for (const [version, w] of weights) {
      acc += w;
      if (slot < acc) return version;
    }
    return weights[weights.length - 1][0];
  }

  /**
   * 版本内最闲副本（§4.2；负载判据 = inFlightRuns + queued，P1-4 §7 队列深度纳入）。
   * version 未给时不限版本（contextHealth 等「任一可答」面）。
   * @param version - 版本过滤（可选）
   * @returns 最闲 ready 实例
   */
  private pickLeastLoaded(version?: string): FleetEntry {
    // ready 副本才接新会话（§4.2/§4.5；draining 不接新，其 sticky 亲和在 resolveForSession 已保）
    const candidates = this.list().filter(
      (e) => e.record.state === 'ready' && (version === undefined || e.record.version === version),
    );
    if (candidates.length === 0) {
      throw new Error(
        `supervise: no ready run instance for version "${version ?? '*'}"`,
      );
    }
    // MAJ-5 勘误：queued 暂无生产者（run 直拒无排队语义）——判据先用 inFlightRuns；
    // queued 字段保留 reserved（随 lease 排队/流控语义落地再纳入，勿空转假数据）。
    const loadOf = (e: FleetEntry): number => e.record.load.inFlightRuns;
    let best = candidates[0];
    for (const entry of candidates) {
      if (loadOf(entry) < loadOf(best)) best = entry;
    }
    return best;
  }
}
