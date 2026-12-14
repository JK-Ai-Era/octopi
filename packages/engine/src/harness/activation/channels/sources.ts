/**
 * ChannelEntrySources — channels/ 文件真源的条目归集（arch/channels-store.md §4 修订：
 * octopi.json channels[] 已退役，不再参与装配——一次性迁出走 `octopi migrate channels`，
 * 残留只告警不读取，不留双源）。
 */

import type { ChannelFileRecord } from './store.js';

/** 待装配条目（store 归一形状） */
export interface SourcedChannelEntry {
  /** 归一装配条目（ChannelConfig 键名：type|plugin/name/apiKey(引用形态)/网络字段/options/归属） */
  entry: Record<string, unknown>;
  source: 'store';
  /** 注册名（= 渠道实例名） */
  name: string;
}

/** 归集结果 */
export interface MergeChannelResult {
  entries: SourcedChannelEntry[];
  /** 坏源/告警（调用方外显到启动日志，不静默） */
  warnings: string[];
}

/**
 * 归集 channels/ 真源条目（唯一来源；legacy 已退役）。
 *
 * @param storeRecords - ChannelStore.load() 的合法记录
 * @returns 归集条目 + 告警清单
 */
export function mergeChannelEntries(storeRecords: ChannelFileRecord[]): MergeChannelResult {
  const entries: SourcedChannelEntry[] = [];
  for (const record of storeRecords) {
    const channel = record.channel;
    entries.push({
      entry: {
        ...(channel.type !== undefined ? { type: channel.type } : {}),
        ...(channel.plugin !== undefined ? { plugin: channel.plugin } : {}),
        name: channel.name,
        // 密钥引用形态；装配侧用 expandEnvPlaceholders + 凭证库单源展开
        apiKey: channel.apiKeyRef,
        ...(channel.port !== undefined ? { port: channel.port } : {}),
        ...(channel.host !== undefined ? { host: channel.host } : {}),
        ...(channel.path !== undefined ? { path: channel.path } : {}),
        ...(channel.corsOrigins !== undefined ? { corsOrigins: channel.corsOrigins } : {}),
        options: channel.options,
        tenantId: channel.tenantId,
        ownerUserId: channel.ownerUserId,
      },
      source: 'store',
      name: channel.name,
    });
  }
  return { entries, warnings: [] };
}

/**
 * octopi.json channels[] 残留退役告警（发现即外显；数据不生效、不读取）。
 *
 * @param legacyEntries - octopi.json 的 channels[]（若存在）
 * @returns 告警文案；无残留返回 null
 */
export function legacyChannelsNotice(legacyEntries: unknown): string | null {
  if (!Array.isArray(legacyEntries) || legacyEntries.length === 0) return null;
  return (
    `octopi.json channels[] (${legacyEntries.length} entr${legacyEntries.length === 1 ? 'y' : 'ies'}) is retired and IGNORED — ` +
    'channel accounts live in ~/.octopi/channels/<name>.json; run `octopi migrate channels` to migrate once'
  );
}

/**
 * 渠道条目有效注册名：name 缺省或空串回落 plugin ?? type——与装配/归集同口径。
 * gateway 管理面（视图/重名检查/更新/删除）一律用本判定，勿再手写推导。
 *
 * @param entry - 渠道条目（store 归一形状）
 * @returns 有效注册名
 */
export function effectiveChannelName(entry: Record<string, unknown>): string {
  const name = entry.name;
  if (typeof name === 'string' && name !== '') return name;
  return String(entry.plugin ?? entry.type ?? '');
}
