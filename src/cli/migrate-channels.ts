/**
 * octopi migrate channels — 一次性把 octopi.json channels[] 迁入 ~/.octopi/channels/
 * （arch/channels-store.md §4 修订：渠道配置全迁出，不留兼容层）。
 *
 * 语义（可重跑、不静默、不丢数据）：
 * - 逐条独立迁移；`channels/<name>.json` 已存在 = 跳过（幂等）；
 * - 明文 apiKey → 凭证库 `channel-<name>`（vault 先行 + 文件写失败回滚零残留，
 *   v0.147.2 写序口径）；`${cred:…}` / `${VAR}` 引用形态原样落 apiKeyRef；
 * - 全部条目成功才从 octopi.json 删除 channels[]（先 .bak 备份）；有失败保留
 *   残留 + 逐条报告，修复后重跑。
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getOctopiHome } from '../init.js';
import { loadOctopiEnvFile } from '@octopi-agent/engine/config-admin/env.js';
import { ChannelStore } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { isSecretReference } from '@octopi-agent/engine/harness/activation/channels/types.js';
import { CredentialStore } from '@octopi-agent/engine/harness/governance/credentials/store.js';

const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * migrate 子命令入口（`octopi migrate channels [--dry-run]`）。
 *
 * @param args - CLI 参数（只消费 subcommand/config/dryRun）
 */
export async function migrateCommand(args: {
  subcommand?: string;
  config?: string;
  dryRun?: boolean;
}): Promise<void> {
  if (args.subcommand !== 'channels') {
    console.error(`Unknown migrate subcommand: ${args.subcommand ?? '(none)'} — supported: channels`);
    process.exitCode = 1;
    return;
  }
  await migrateChannels(args);
}

/**
 * 执行 channels[] 迁移。
 *
 * @param args - CLI 参数（--dry-run 只报告不动盘）
 */
async function migrateChannels(args: {
  subcommand?: string;
  config?: string;
  dryRun?: boolean;
}): Promise<void> {
  const home = getOctopiHome();
  // .env 装载时机约束（config-admin/env.ts）：主密钥（OCTOPI_CREDENTIALS_KEY[_FILE]）等
  // 必须先进 process.env，凭证库才能解开——与 daemon 同口径
  loadOctopiEnvFile(home);
  const configPath = args.config ?? join(home, 'octopi.json');
  let raw: Record<string, unknown>;
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    console.error(`migrate channels: cannot read ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('config root must be a JSON object');
    }
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    console.error(`migrate channels: ${configPath} is broken: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  const entries = raw.channels;
  if (!Array.isArray(entries) || entries.length === 0) {
    console.log('migrate channels: nothing to migrate (no channels[] in octopi.json)');
    return;
  }

  const store = new ChannelStore(join(home, 'channels'));
  const vault = await CredentialStore.openDefault(home);
  let failed = 0;
  let migrated = 0;
  let skipped = 0;
  for (const [i, entryUnknown] of entries.entries()) {
    const label = `channels[${i}]`;
    if (typeof entryUnknown !== 'object' || entryUnknown === null || Array.isArray(entryUnknown)) {
      console.log(`  ${label}: FAILED — entry is not a JSON object`);
      failed += 1;
      continue;
    }
    const entry = entryUnknown as Record<string, unknown>;
    const name = String(entry.name ?? entry.plugin ?? entry.type ?? '');
    if (!SAFE_NAME_RE.test(name)) {
      console.log(`  ${label}: FAILED — cannot derive a safe instance name (got "${name}")`);
      failed += 1;
      continue;
    }
    if (store.read(name) !== null) {
      console.log(`  ${label} → ${name}: SKIPPED (channels/${name}.json already exists; re-run is idempotent)`);
      skipped += 1;
      continue;
    }
    // 密钥处置：引用形态原样；明文 → 凭证库 channel-<name>（vault 先行+失败回滚）
    const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : '';
    let apiKeyRef: string | undefined;
    let credName: string | undefined;
    if (apiKey !== '') {
      if (isSecretReference(apiKey)) {
        apiKeyRef = apiKey;
      } else {
        credName = `channel-${name}`;
        apiKeyRef = `\${cred:${credName}}`;
      }
    }
    if (args.dryRun === true) {
      console.log(
        `  ${label} → ${name}: WOULD MIGRATE` +
          (credName !== undefined ? ` (plaintext secret → vault "${credName}")` : ''),
      );
      migrated += 1;
      continue;
    }
    try {
      if (credName !== undefined && vault.get(credName) === null) {
        // v0.147.2 写序：新名 vault 先行；文件写失败即删回滚（零残留）
        vault.set({ name: credName, kind: 'api_key', secretValue: apiKey });
        try {
          createFromEntry(store, name, entry, apiKeyRef);
        } catch (err) {
          vault.delete(credName);
          throw err;
        }
      } else {
        createFromEntry(store, name, entry, apiKeyRef);
      }
      console.log(
        `  ${label} → ${name}: migrated` + (credName !== undefined ? ` (secret → vault "${credName}")` : ''),
      );
      migrated += 1;
    } catch (err) {
      console.log(`  ${label} → ${name}: FAILED — ${err instanceof Error ? err.message : String(err)}`);
      failed += 1;
    }
  }

  if (failed > 0) {
    console.log(
      `\nmigrate channels: ${migrated} migrated, ${skipped} skipped, ${failed} failed — channels[] kept in octopi.json ` +
        '(retired and ignored at boot). Fix the failed entries and re-run.',
    );
    process.exitCode = 1;
    return;
  }
  if (args.dryRun === true) {
    console.log(`\nmigrate channels: ${migrated} entr${migrated === 1 ? 'y' : 'ies'} would migrate (dry-run; nothing written)`);
    return;
  }
  // 全部成功：备份 + 写回删 channels[] 键（写回失败=残留告警指回本命令，不静默）
  const backupPath = `${configPath}.bak.channels-migrate-${Date.now()}`;
  copyFileSync(configPath, backupPath);
  delete raw.channels;
  writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  console.log(
    `\nmigrate channels: ${migrated} entr${migrated === 1 ? 'y' : 'ies'} migrated; ` +
      `channels[] removed from ${configPath} (backup: ${backupPath}). Restart the gateway to load the new home.`,
  );
  if (skipped > 0) {
    // SKIPPED 条目的 legacy 值随 channels[] 删除而离开配置——明说去向，不静默丢
    console.log(
      `  note: ${skipped} skipped entr${skipped === 1 ? 'y' : 'ies'} (record already existed) — their legacy values ` +
        `were dropped from octopi.json and live only in the backup (${backupPath}); the existing channels/<name>.json wins.`,
    );
  }
}

/**
 * legacy 条目 → channels/ 文件（字段对称 ChannelConfig 顶层键）。
 *
 * @param store - channels/ 存储层
 * @param name - 实例名（= 文件名）
 * @param entry - legacy 条目
 * @param apiKeyRef - 处置后的密钥引用形态（可空）
 */
function createFromEntry(
  store: ChannelStore,
  name: string,
  entry: Record<string, unknown>,
  apiKeyRef: string | undefined,
): void {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  store.create({
    name,
    type: str(entry.type),
    plugin: str(entry.plugin),
    ...(apiKeyRef !== undefined ? { apiKeyRef } : {}),
    ...(typeof entry.port === 'number' ? { port: entry.port } : {}),
    ...(str(entry.host) !== undefined ? { host: str(entry.host)! } : {}),
    ...(str(entry.path) !== undefined ? { path: str(entry.path)! } : {}),
    ...(Array.isArray(entry.corsOrigins)
      ? { corsOrigins: (entry.corsOrigins as unknown[]).filter((o): o is string => typeof o === 'string') }
      : {}),
    options:
      typeof entry.options === 'object' && entry.options !== null && !Array.isArray(entry.options)
        ? { ...(entry.options as Record<string, unknown>) }
        : {},
    ...(str(entry.tenantId) !== undefined ? { tenantId: str(entry.tenantId)! } : {}),
  });
}
