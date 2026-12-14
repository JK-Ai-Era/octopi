/**
 * `${cred:NAME}` 配置引用的同步解析（config-admin/env.ts 展开点专用）。
 *
 * 同步口径：配置加载与写前校验（loadConfig / FileConfigService.writeNow）都是同步管线，
 * 凭证解析必须同步可得——本模块直接以 node:sqlite 读 credentials.db 并用共享解密原语
 * （crypto.ts）还原明文。运行时消费方（http 工具 / connector）继续走 `CredentialStore.resolve`
 * （异步、带消费方绑定）；本解析器仅供配置展开，产出的明文进打码注册表
 * （registerSecretValue，与 store.revealSecret 同口径）后交消费方处置。
 *
 * 三态密钥（SecretMode）：env → 环境变量；file → 文件全文（去尾部换行）；
 * encrypted → AES-GCM 密文（OCTOPI_CREDENTIALS_KEY 主钥）。过期凭证拒绝解析
 * （对齐 CredentialStore.resolve 的 expiresAt 口径）。
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { decryptSecret, loadCredentialMasterKey } from './crypto.js';
import { resolveCredentialPaths } from './db.js';
import { registerSecretValue } from './secret-registry.js';

interface VaultRefRow {
  secret_mode: string;
  secret_env: string | null;
  secret_file: string | null;
  secret_cipher: Uint8Array | null;
  secret_nonce: Uint8Array | null;
  expires_at: number | null;
}

/**
 * 按名同步解析凭证库（global 域）中的密钥明文。
 *
 * @param octopiHome - OCTOPI_HOME 绝对路径
 * @param name - 凭证名（`credentials` 表 name 列，global 域）
 * @returns 密钥明文（已登记进打码注册表）
 * @throws `credential_ref_unresolved: …`——库不可用 / 无档 / 过期 / 材料缺失 / 解密失败
 *   （fail-loud：密钥解析失败绝不静默变空串）
 */
export function resolveCredentialRefSync(octopiHome: string, name: string): string {
  const { dbPath } = resolveCredentialPaths(octopiHome);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    throw new Error(
      `credential_ref_unresolved: \${cred:${name}} — credentials vault unavailable (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  try {
    const row = db
      .prepare(
        `SELECT secret_mode, secret_env, secret_file, secret_cipher, secret_nonce, expires_at
         FROM credentials WHERE name = ? AND scope_level = 'global' AND scope_key = 'global'`,
      )
      .get(name) as VaultRefRow | undefined;
    if (!row) {
      throw new Error(
        `credential_ref_unresolved: \${cred:${name}} — credential "${name}" not found in vault`,
      );
    }
    if (row.expires_at != null && Number(row.expires_at) < Date.now()) {
      // 过期拒绝（对齐 store.resolve）：过期密钥继续服役是静默失效，必须响亮
      throw new Error(
        `credential_ref_unresolved: \${cred:${name}} — credential expired`,
      );
    }
    let plain: string;
    if (row.secret_mode === 'env') {
      const val = row.secret_env ? process.env[row.secret_env] : undefined;
      if (val === undefined) {
        throw new Error(
          `credential_ref_unresolved: \${cred:${name}} — env source variable "${row.secret_env ?? ''}" is not set`,
        );
      }
      plain = val;
    } else if (row.secret_mode === 'file') {
      if (!row.secret_file) {
        throw new Error(
          `credential_ref_unresolved: \${cred:${name}} — secretMode=file but no file recorded`,
        );
      }
      plain = readFileSync(row.secret_file, 'utf8').replace(/\r?\n$/, '');
    } else {
      if (!row.secret_cipher || !row.secret_nonce) {
        throw new Error(
          `credential_ref_unresolved: \${cred:${name}} — no secret material recorded`,
        );
      }
      plain = decryptSecret(
        Buffer.from(row.secret_cipher),
        Buffer.from(row.secret_nonce),
        loadCredentialMasterKey(),
      );
    }
    // 明文进打码注册表：工具结果/事件出口的 scrub 按登记值打码（密钥不漏日志）
    registerSecretValue(plain);
    return plain;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('credential_ref_unresolved')) throw err;
    throw new Error(
      `credential_ref_unresolved: \${cred:${name}} — ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    db.close();
  }
}
