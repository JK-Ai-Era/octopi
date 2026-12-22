/**
 * `~/.octopi/channels/` http 渠道生效值读取 —— CLI/向导/gateway 的单源。
 *
 * 背景（arch/channels-store.md §4 修订）：`octopi.json channels[]` 已退役（残留只告警、
 * 不读取），http 渠道条目唯一来源 = `~/.octopi/channels/` 文件。历史上「端口/密钥从
 * octopi.json 读」的消费点分散在 daemon/console-access-key/isRemoteBind/serve fork——
 * 迁移后各自漂移过一轮，收敛到本模块。
 *
 * 密钥展开口径与 daemon 装配一致（expandEnvPlaceholders + 凭证库单源解析）：
 * `apiKeyRef` 只存 `${cred:NAME}` / `${VAR}` 引用形态，展开后的值仅驻内存。
 *
 * @module
 */

import { join } from 'node:path';
import { ChannelStore } from '../harness/activation/channels/store.js';
import { mergeChannelEntries } from '../harness/activation/channels/sources.js';
import { resolveCredentialRefSync } from '../harness/governance/credentials/vault-ref.js';
import { expandEnvPlaceholders, loadOctopiEnvFile } from './env.js';

/** http 渠道生效条目（仅消费面关心的字段） */
export interface EffectiveHttpChannel {
  type: 'http';
  host?: string;
  port?: number;
  path?: string;
  /** 文件里的引用形态原文（`${cred:NAME}` / `${VAR}`；无密钥则缺省） */
  apiKeyRef?: string;
  /** 已展开的生效密钥；未解析时恒为引用形态字面量（归一化保证，调用方按「含 ${」判定） */
  apiKey?: string;
}

/**
 * 展开渠道条目密钥引用（daemon 装配同口径；展开值仅驻内存）。
 *
 * @param apiKey - 条目里的引用形态（`${cred:NAME}` / `${VAR}`）或字面量
 * @param octopiHome - OCTOPI_HOME（凭证库所在）
 * @returns 展开后的值；解析不出时保留原引用字面量
 */
export function expandChannelEntryApiKey(apiKey: string, octopiHome: string): string {
  return expandEnvPlaceholders(apiKey, {
    resolveCredentialRef: (name) => resolveCredentialRefSync(octopiHome, name),
  });
}

/**
 * 读取 channels/ 真源里 `type:'http'` 的生效条目（密钥已展开）。
 *
 * 只读、不缓存（注：ChannelStore 构造会确保存在 channels/ 并收紧权限——良性
 * mkdir/chmod 副作用，不写入任何记录）。加载错误与「无 http 条目」分开回报：
 * 坏目录/坏文件 ≠ 没配置，调用方据此决定是「读不到」还是「无密钥」，不许把坏文件谎报成 none。
 * 本函数不抛错（读取面契约）；装配面（daemon 直调 expandChannelEntryApiKey）另行 fail-loud。
 *
 * @param octopiHome - OCTOPI_HOME
 * @returns http 条目与加载错误（errors 非空 = 有渠道文件损坏/不可读）
 */
export function readHttpChannelEntry(octopiHome: string): {
  entry: EffectiveHttpChannel | undefined;
  loadErrors: Array<{ path: string; error: string }>;
} {
  // .env 装载时机约束（config-admin/env.ts）：凭证库主密钥等必须先进 process.env
  // 才能解开 ${cred:} —— 与 octopi migrate channels 同口径；幂等、无 .env 即跳过
  loadOctopiEnvFile(octopiHome);
  let load: ReturnType<ChannelStore['load']>;
  try {
    const store = new ChannelStore(join(octopiHome, 'channels'));
    load = store.load();
  } catch (err) {
    return {
      entry: undefined,
      loadErrors: [{ path: join(octopiHome, 'channels'), error: err instanceof Error ? err.message : String(err) }],
    };
  }
  const found = mergeChannelEntries(load.records).entries.find((s) => s.entry.type === 'http');
  if (!found) return { entry: undefined, loadErrors: load.errors };
  const entry = { ...(found.entry as Record<string, unknown>) } as {
    type?: string;
    host?: string;
    port?: number;
    path?: string;
    apiKey?: string;
  };
  const rawKey = typeof entry.apiKey === 'string' && entry.apiKey !== '' ? entry.apiKey : undefined;
  let expanded: string | undefined;
  if (rawKey !== undefined) {
    try {
      expanded = expandChannelEntryApiKey(rawKey, octopiHome);
    } catch {
      expanded = ''; // 引用解析抛错（主密钥未部署/凭证库缺名）→ 归入「未解析」
    }
    // 解析失败/解析为空都归一为「保留引用原文」：`${cred:}` 抛错、`${VAR}` 空串两种
    // 底层行为不外泄——调用方按「含 ${」判定未解析的契约由此成立
    if (!expanded) expanded = rawKey;
  }
  return {
    entry: {
      type: 'http',
      host: entry.host,
      port: entry.port,
      path: entry.path,
      ...(rawKey !== undefined ? { apiKeyRef: rawKey } : {}),
      ...(expanded !== undefined ? { apiKey: expanded } : {}),
    },
    loadErrors: load.errors,
  };
}
