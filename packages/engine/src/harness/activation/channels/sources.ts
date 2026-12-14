/**
 * ChannelEntrySources — channels/ 真源 ∪ octopi.json channels[] 只读兼容的条目归集
 * （arch/channels-store.md §4：同名真源优先；legacy 只读兼容+告警；任何条目不静默丢）。
 */

import type { ChannelFileRecord } from './store.js';

/** 带来源标记的待装配条目 */
export interface SourcedChannelEntry {
  /** 原形状条目（store 条目已归一为 ChannelConfig 键名；legacy 原样透传） */
  entry: Record<string, unknown>;
  source: 'store' | 'legacy';
  /** 注册名（冲突判定；口径 = name ?? plugin，与装配一致） */
  name: string;
}

/** 归集结果 */
export interface MergeChannelResult {
  entries: SourcedChannelEntry[];
  /** 冲突/迁移告警（调用方外显到启动日志，不静默） */
  warnings: string[];
}

/**
 * 归集两源条目：channels/ 真源优先；同名 legacy 让位并告警（不静默丢，legacy 仍在文件里）。
 *
 * @param storeRecords - ChannelStore.load() 的合法记录
 * @param legacyEntries - octopi.json 的 channels[]（只读兼容面）
 * @returns 归集条目 + 告警清单
 */
export function mergeChannelEntries(
  storeRecords: ChannelFileRecord[],
  legacyEntries: Array<Record<string, unknown>>,
): MergeChannelResult {
  const warnings: string[] = [];
  const entries: SourcedChannelEntry[] = [];
  const taken = new Set<string>();

  for (const record of storeRecords) {
    const channel = record.channel;
    entries.push({
      entry: {
        plugin: channel.plugin,
        name: channel.name,
        // 密钥引用形态；装配侧用 expandEnvPlaceholders + 凭证库单源展开
        apiKey: channel.apiKeyRef,
        options: channel.options,
        tenantId: channel.tenantId,
        ownerUserId: channel.ownerUserId,
      },
      source: 'store',
      name: channel.name,
    });
    taken.add(channel.name);
  }

  for (const legacy of legacyEntries) {
    const plugin = typeof legacy.plugin === 'string' ? legacy.plugin : undefined;
    const name =
      typeof legacy.name === 'string' && legacy.name !== ''
        ? legacy.name
        : (plugin ?? '');
    if (taken.has(name)) {
      warnings.push(
        `channel "${name}": both ~/.octopi/channels/${name}.json and octopi.json channels[] exist — using the channels/ file; remove the legacy entry`,
      );
      continue;
    }
    entries.push({ entry: legacy, source: 'legacy', name });
    taken.add(name);
  }

  return { entries, warnings };
}

/**
 * 渠道条目有效注册名（review L2 单源）：name 缺省或空串回落 plugin——与装配/归集
 * 同口径。gateway 管理面（视图/重名检查/更新/删除）一律用本判定，勿再手写 `name ?? plugin`。
 *
 * @param entry - 渠道条目（legacy 形状或 store 归一形状）
 * @returns 有效注册名
 */
export function effectiveChannelName(entry: Record<string, unknown>): string {
  const name = entry.name;
  if (typeof name === 'string' && name !== '') return name;
  return String(entry.plugin ?? '');
}
