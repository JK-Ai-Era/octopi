/**
 * runtime.mjs — 跨进程账号解析（arch/channels-store.md §4 修订）。
 *
 * 会话 run 的工具执行在 run-serve-child 子进程，主进程的渠道装配（进程内注册表）
 * 跨不过该边界——工具的账号来源 = channels/ 文件（唯一真源；octopi.json channels[]
 * 已退役不读取）；密钥经 ${ENV}/${cred:} 展开（凭证库单源，只驻内存）。
 */

import { homedir } from 'node:os';
import path from 'node:path';
import { ChannelStore } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { mergeChannelEntries } from '@octopi-agent/engine/harness/activation/channels/sources.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';
import { registerSecretValue } from '@octopi-agent/engine/harness/governance/credentials/secret-registry.js';

/**
 * OCTOPI_HOME（对称 send-audit 口径）。
 *
 * @returns 运行时 home 目录
 */
export function octopiHome() {
  return process.env.OCTOPI_HOME?.trim() || path.join(homedir(), '.octopi');
}

/**
 * 密钥展开（review H3 收紧）：只接受 `${cred:NAME}`（vault 三态解析）与 `${VAR}`
 * （env，缺失 fail-loud）；展开值仅驻内存并进打码注册表。非引用形态一律拒
 * （store 校验已拒明文落文件；此处是手改文件的第二道闸——明文不再兼容使用）。
 */
function expandSecret(ref, home, accountName) {
  const text = String(ref);
  const cred = /^\$\{cred:([\w.-]+)\}$/.exec(text);
  if (cred) {
    try {
      return resolveCredentialRefSync(home, cred[1]);
    } catch (err) {
      throw new Error(
        `email: account "${accountName}" secret unresolved: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const env = /^\$\{([A-Za-z_][\w]*)\}$/.exec(text);
  if (env) {
    const value = process.env[env[1]];
    if (value === undefined) {
      throw new Error(
        `email: account "${accountName}" secret unresolved: environment variable ${env[1]} is not set`,
      );
    }
    registerSecretValue(value);
    return value;
  }
  throw new Error(
    `email: account "${accountName}" secret reference form is refused (only \${cred:NAME} or \${VAR}): ${text}`,
  );
}

/**
 * 读全部 email 账号（channels/ 文件唯一真源；octopi.json channels[] 已退役不读取）。
 * 密钥展开仅驻内存，绝不落盘/绝不进结果对象。
 *
 * @returns {{ accounts: Array<Record<string, unknown>>, badPaths: string[] }} 账号清单与损坏文件
 */
export function loadEmailAccounts() {
  const home = octopiHome();
  const store = new ChannelStore(path.join(home, 'channels'));
  const { records, errors } = store.load();
  const badPaths = errors.map((e) => `${e.path}: ${e.error}`);
  const merged = mergeChannelEntries(records);
  const accounts = [];
  for (const sourced of merged.entries) {
    const entry = sourced.entry;
    const plugin = String(entry.plugin ?? '');
    if (plugin !== 'email') continue;
    const name = String(entry.name ?? entry.plugin ?? '');
    const options = entry.options ?? {};
    const ref = String(entry.apiKey ?? entry.apiKeyRef ?? '');
    let apiKey = '';
    try {
      apiKey = ref === '' ? '' : expandSecret(ref, home, name);
    } catch (err) {
      // 坏账号不连坐（review H2 附带）：单账号密钥解析失败进 badPaths，其余照常
      badPaths.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    accounts.push({
      name,
      address: String(options.address ?? ''),
      options,
      apiKey,
      // 连接器测试缝（__setTestSeams）；生产不设 → 默认 imapflow/nodemailer 真连
      imapConnect: testSeams.imapConnect,
      createTransport: testSeams.createTransport,
    });
  }
  return { accounts, badPaths };
}

/** 测试缝（仅测试注入连接器；生产不设=默认实现）。 */
const testSeams = { imapConnect: undefined, createTransport: undefined };

/**
 * 注入测试缝（测试专用；生产绝不调用）。
 *
 * @param {{ imapConnect?: unknown, createTransport?: unknown }} [next] - 缝覆盖
 */
export function __setTestSeams(next) {
  testSeams.imapConnect = next?.imapConnect;
  testSeams.createTransport = next?.createTransport;
}
