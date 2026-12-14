/**
 * runtime.mjs — 跨进程账号解析（arch/channels-store.md §4）。
 *
 * 会话 run 的工具执行在 run-serve-child 子进程，主进程的渠道装配（进程内注册表）
 * 跨不过该边界——工具的账号来源改为 channels/ 文件（真源）∪ octopi.json channels[]
 * （只读兼容）；密钥经 ${ENV}/${cred:} 展开（凭证库单源，只驻内存）。
 */

import { homedir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { ChannelStore } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { mergeChannelEntries } from '@octopi-agent/engine/harness/activation/channels/sources.js';
import { expandEnvPlaceholders } from '@octopi-agent/engine/config-admin/env.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';

/**
 * OCTOPI_HOME（对称 send-audit 口径）。
 *
 * @returns 运行时 home 目录
 */
export function octopiHome() {
  return process.env.OCTOPI_HOME?.trim() || path.join(homedir(), '.octopi');
}

/** 读 octopi.json 的 channels[] 只读兼容条目（type:http 除外）。 */
function readLegacyChannels(home) {
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'octopi.json'), 'utf8'));
    const list = Array.isArray(raw.channels) ? raw.channels : [];
    return list.filter((e) => e && typeof e === 'object' && e.type !== 'http');
  } catch {
    // octopi.json 缺失/损坏不静默吞：工具面以 channels/ 真源为准，legacy 失联如实进 errors
    return { broken: true };
  }
}

/** 密钥展开（${ENV}/${cred:} 单源；明文原样）。解析失败 fail-loud 带账号名。 */
function expandSecret(ref, home, accountName) {
  try {
    return expandEnvPlaceholders(String(ref), {
      resolveCredentialRef: (name) => resolveCredentialRefSync(home, name),
    });
  } catch (err) {
    throw new Error(
      `email: account "${accountName}" secret unresolved: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 读全部 email 账号（channels/ 真源 ∪ octopi.json legacy；同名真源优先）。
 * 密钥展开仅驻内存，绝不落盘/绝不进结果对象。
 *
 * @returns {{ accounts: Array<Record<string, unknown>>, badPaths: string[] }} 账号清单与损坏文件
 */
export function loadEmailAccounts() {
  const home = octopiHome();
  const store = new ChannelStore(path.join(home, 'channels'));
  const { records, errors } = store.load();
  const legacyRaw = readLegacyChannels(home);
  const legacy = Array.isArray(legacyRaw) ? legacyRaw : [];
  const badPaths = errors.map((e) => `${e.path}: ${e.error}`);
  if (!Array.isArray(legacyRaw)) {
    badPaths.push('octopi.json: unreadable — legacy channels[] unavailable');
  }
  const merged = mergeChannelEntries(records, legacy);
  const accounts = [];
  for (const sourced of merged.entries) {
    const entry = sourced.entry;
    const plugin = String(entry.plugin ?? '');
    if (plugin !== 'email') continue;
    const name = String(entry.name ?? entry.plugin ?? '');
    const options = entry.options ?? {};
    const ref = String(entry.apiKey ?? entry.apiKeyRef ?? '');
    const apiKey = ref === '' ? '' : expandSecret(ref, home, name);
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

/**
 * 解析单个账号（fail-loud：未命名且多账号/未知名/损坏文件都如实报）。
 *
 * @param {string} [requestedName] - 实例名（单账号可省）
 * @returns {Record<string, unknown>} 账号（含内存态明文 apiKey）
 */
export function resolveEmailAccount(requestedName) {
  const { accounts, badPaths } = loadEmailAccounts();
  const names = accounts.map((a) => a.name);
  if (requestedName !== undefined && requestedName !== '') {
    const found = accounts.find((a) => a.name === requestedName);
    if (!found) {
      throw new Error(
        `email: account "${requestedName}" not found (available: ${names.join(', ') || 'none'})${
          badPaths.length > 0 ? `; broken channel files: ${badPaths.join('; ')}` : ''
        }`,
      );
    }
    return found;
  }
  if (accounts.length === 1) return accounts[0];
  throw new Error(
    `email: account name required (available: ${names.join(', ') || 'none'})${
      badPaths.length > 0 ? `; broken channel files: ${badPaths.join('; ')}` : ''
    }`,
  );
}
