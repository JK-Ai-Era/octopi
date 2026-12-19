/**
 * AssembleManifest → ContextLayersSnapshot（Web/可观测 DTO）
 *
 * UI 只消费本快照，不在前端重算层状态。
 * 未注册 / 空 / 丢弃 / 失败 是四种不同事实。
 */

import type { AssembleManifest, ContextLayerId, LayerManifestEntry } from './layer-types.js';
import { LAYER_ORDER, LAYER_PRIORITY } from './layer-types.js';
import type { SlotTag } from './turn-envelope.js';
import { estimateTextTokens } from './token-estimate-fns.js';

/** 全量层 id（含 Information 之外的契约层；UI 始终展示这 7 行） */
export const ALL_LAYER_IDS: readonly ContextLayerId[] = [
  'wisdom',
  'persona',
  'skill',
  'knowledge',
  'cognition',
  'memory',
  'runtime',
] as const;

export type LayerUiStatus =
  | 'idle'
  | 'included'
  | 'empty'
  | 'dropped'
  | 'error'
  | 'unregistered';

export interface LayerRuntimeView {
  id: ContextLayerId;
  /** E8 装配位置（system/snapshot）；同 id 双实例时主行=system、附加行=snapshot */
  placement?: 'system' | 'snapshot';
  status: LayerUiStatus;
  included: boolean;
  tokens: number;
  budgetTokens: number;
  priority: number;
  order: number;
  droppable: boolean;
  reason?: string;
  dropped?: string;
  sources?: string[];
  /** 层正文截断预览 */
  preview?: string;
  /** 层正文全文（通常仅 REST；WS 事件会剥离） */
  content?: string;
}

export interface ContextLayersSnapshot {
  sessionId: string;
  assembledAt?: number;
  systemBudget: number;
  structureReserve?: number;
  usedTokens: number;
  /** 易变快照组实际使用 token（E8；无 snapshot 层时缺省） */
  usedSnapshotTokens?: number;
  shares: Partial<Record<ContextLayerId, number>>;
  query?: string;
  /** 恒为契约层顺序，便于 UI 直接渲染 */
  layers: LayerRuntimeView[];
  enabledLayerIds: ContextLayerId[];
  /**
   * 消息侧插槽（turn_context 中非 ContextLayer 承载的槽：knowledge_grounding / session_attachments）。
   * 与 layers 并列、独立分账（usedSlotTokens）；不进入 system prompt。
   */
  messageSlots?: MessageSlotView[];
  /** 消息插槽实际使用 token（与 usedSnapshotTokens 分开记账） */
  usedSlotTokens?: number;
  /** 装配失败回退字符串拼接时为 true */
  fallback?: boolean;
  fallbackError?: string;
}

/** 消息插槽视图（易变组内的非层槽位） */
export interface MessageSlotView {
  tag: SlotTag;
  status: 'included' | 'empty';
  included: boolean;
  tokens: number;
  chars: number;
  /** 槽位专属元信息（knowledge_grounding：mode / query / hitCount / coverage / sources） */
  meta?: Record<string, unknown>;
  /** 正文截断预览（WS 携带；不进入模型输入） */
  preview?: string;
  /** 正文全文（通常仅 REST；WS 广播前剥离） */
  content?: string;
}

/** 消息插槽预览字符数（与层 preview 同口径） */
export const MESSAGE_SLOT_PREVIEW_CHARS = 400;

/**
 * 构造单条消息插槽视图（正文为空也返回 empty 视图——空槽不进 turn_context，
 * 但观测面仍显式呈现空插槽，与易变组层行保持一致的呈现逻辑）
 *
 * @param params.tag - 槽位标签（SLOT_TAGS）
 * @param params.body - 槽位正文（与写入 turn_context 的正文同源）
 * @param params.meta - 槽位专属元信息（空槽也保留，例如 grounding 的 query）
 * @returns MessageSlotView（空正文时 status='empty'、included=false）
 */
export function buildMessageSlotView(params: {
  tag: SlotTag;
  body: string;
  meta?: Record<string, unknown>;
}): MessageSlotView {
  const body = params.body.trim();
  if (!body) {
    return {
      tag: params.tag,
      status: 'empty',
      included: false,
      tokens: 0,
      chars: 0,
      ...(params.meta ? { meta: params.meta } : {}),
    };
  }
  return {
    tag: params.tag,
    status: 'included',
    included: true,
    tokens: estimateTextTokens(body),
    chars: body.length,
    ...(params.meta ? { meta: params.meta } : {}),
    preview: body.slice(0, MESSAGE_SLOT_PREVIEW_CHARS),
    content: body,
  };
}

/**
 * 把消息插槽合并进快照（覆盖旧 slots；空数组清除）
 *
 * @param snapshot - 装配层快照
 * @param slots - 本轮消息槽位视图
 * @returns 新快照（含 messageSlots / usedSlotTokens）
 */
export function withMessageSlots(
  snapshot: ContextLayersSnapshot,
  slots: readonly MessageSlotView[],
): ContextLayersSnapshot {
  const messageSlots = slots.length > 0 ? [...slots] : undefined;
  const usedSlotTokens = messageSlots
    ? messageSlots.reduce((sum, slot) => sum + slot.tokens, 0)
    : 0;
  return {
    ...snapshot,
    messageSlots,
    usedSlotTokens: usedSlotTokens > 0 ? usedSlotTokens : undefined,
  };
}

/**
 * 将 manifest 映射为 UI 快照（始终 7 层；缺注册的层标 unregistered）
 *
 * @param params.manifest - Assembler 产出
 * @param params.enabledLayerIds - 本轮启用层；缺省用 manifest.layers 的 id
 * @param params.query - 检索查询（可选）
 * @param params.assembledAt - 时间戳（可选）
 * @param params.fallback - 是否走了 concat 回退
 * @returns ContextLayersSnapshot
 */
export function buildContextLayersSnapshot(params: {
  manifest: AssembleManifest;
  enabledLayerIds?: ContextLayerId[];
  query?: string;
  assembledAt?: number;
  fallback?: boolean;
  fallbackError?: string;
}): ContextLayersSnapshot {
  const { manifest } = params;
  // E8：同 id 可有 system/snapshot 双条目（如 runtime 双实例）——按 id#placement 分键；
  // 主行（七层表）优先取 system 份，snapshot 份追加为附加行，观测面不丢内容
  const entryByKey = new Map<string, LayerManifestEntry>();
  for (const entry of manifest.layers) {
    const placement = entry.placement === 'snapshot' ? 'snapshot' : 'system';
    entryByKey.set(`${entry.id}#${placement}`, entry);
  }
  const dualSnapshotExtras = manifest.layers.filter(
    (e) => e.placement === 'snapshot' && entryByKey.has(`${e.id}#system`),
  );
  const enabled =
    params.enabledLayerIds ??
    manifest.layers.map((l) => l.id);
  const enabledSet = new Set(enabled);

  const toView = (entry: LayerManifestEntry): LayerRuntimeView => ({
    id: entry.id,
    placement: entry.placement === 'snapshot' ? 'snapshot' : 'system',
    status: deriveLayerStatus(entry),
    included: entry.included,
    tokens: entry.tokens,
    budgetTokens: entry.budgetTokens ?? 0,
    priority: entry.priority,
    order: entry.order,
    droppable: entry.droppable ?? entry.id !== 'persona',
    reason: entry.reason,
    dropped: entry.dropped,
    sources: entry.sources,
    preview: entry.preview,
    content: entry.content,
  });

  const layers: LayerRuntimeView[] = ALL_LAYER_IDS.map((id) => {
    const entry = entryByKey.get(`${id}#system`) ?? entryByKey.get(`${id}#snapshot`);
    const droppable =
      entry?.droppable ?? (id !== 'persona');
    const base = {
      id,
      // 占位行（unregistered/idle）也带 placement：契约缺省 = query 择取层（memory/cognition/wisdom）
      // 属快照组、其余属 system 组（layers.ts 各层构造 placement），否则 UI 分组会把它们错放进 System
      placement: id === 'memory' || id === 'cognition' || id === 'wisdom' ? ('snapshot' as const) : ('system' as const),
      priority: entry?.priority ?? LAYER_PRIORITY[id],
      order: entry?.order ?? LAYER_ORDER[id],
      droppable,
    };
    if (!entry && !enabledSet.has(id)) {
      return {
        ...base,
        status: 'unregistered' as const,
        included: false,
        tokens: 0,
        budgetTokens: 0,
        reason: 'not registered in production assembler',
      };
    }
    if (!entry) {
      return {
        ...base,
        status: 'idle' as const,
        included: false,
        tokens: 0,
        budgetTokens: 0,
      };
    }
    return toView(entry);
  });
  // 双生 snapshot 条目（如 runtime 易变份）追加为附加行，观测面不丢内容
  layers.push(...dualSnapshotExtras.map(toView));

  return {
    sessionId: manifest.sessionId,
    assembledAt: params.assembledAt,
    systemBudget: manifest.systemBudget,
    structureReserve: manifest.structureReserve,
    usedTokens: manifest.usedTokens,
    usedSnapshotTokens: manifest.usedSnapshotTokens,
    shares: manifest.shares,
    query: params.query,
    layers,
    enabledLayerIds: ALL_LAYER_IDS.filter((id) => enabledSet.has(id)),
    fallback: params.fallback,
    fallbackError: params.fallbackError,
  };
}

/** 从 manifest 条目推导 UI 状态 */
export function deriveLayerStatus(entry: LayerManifestEntry): LayerUiStatus {
  if (entry.included) return 'included';
  const reason = entry.reason ?? '';
  if (/assemble failed/i.test(reason)) return 'error';
  if (reason === 'empty' || reason === '') return 'empty';
  if (/budget|truncated to empty|exhausted/i.test(reason)) return 'dropped';
  return 'empty';
}

/**
 * 构造「尚无装配」的空快照（UI 教学空态用）
 *
 * @param sessionId - 会话 id
 * @returns 七层均为 idle 的快照
 */
export function emptyContextLayersSnapshot(sessionId: string): ContextLayersSnapshot {
  return {
    sessionId,
    systemBudget: 0,
    usedTokens: 0,
    // 默认无 layerShares 硬顶；历史 LAYER_DEFAULT_SHARE 不再驱动装配
    shares: {},
    layers: ALL_LAYER_IDS.map((id) => ({
      id,
      status: 'idle' as const,
      included: false,
      tokens: 0,
      budgetTokens: 0,
      priority: LAYER_PRIORITY[id],
      order: LAYER_ORDER[id],
      droppable: id !== 'persona',
    })),
    enabledLayerIds: [],
  };
}
