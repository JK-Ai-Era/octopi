/**
 * `${cred:NAME}` 凭证库引用 —— 配置展开测试（渠道 apiKey 密钥走凭证通道的地面）。
 *
 * 覆盖：三态解析（encrypted/env/file）、展开顺序（密码含 `${...}` 不二次展开）、
 * fail-loud（无解析器 / 无档 / 无主钥材料）、env 占位符行为不变。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandEnvPlaceholders, expandEnvValues } from '@octopi-agent/engine/config-admin/env.js';
import { CredentialStore } from '@octopi-agent/engine/harness/governance/credentials/store.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';

const KEY_ENV = 'OCTOPI_CREDENTIALS_KEY';
let home: string;
let savedKey: string | undefined;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'octopi-cred-ref-'));
  savedKey = process.env[KEY_ENV];
  process.env[KEY_ENV] = '0f'.repeat(32); // 64 hex chars → 32 bytes
  const store = await CredentialStore.openDefault(home);
  // 密文里故意放 `${NOT_A_VAR}` 字面量：展开不得二次扫描替换结果
  store.set({ name: 'smtp-work', kind: 'api_key', secretValue: 'p@ss${NOT_A_VAR}-word' });
  store.set({
    name: 'smtp-env',
    kind: 'api_key',
    secretMode: 'env',
    secretEnv: 'OCTOPI_TEST_SMTP_PASS',
    secretValue: undefined,
  });
  const secretFile = join(home, 'smtp.pass');
  writeFileSync(secretFile, 'file-pass\n', 'utf8');
  store.set({
    name: 'smtp-file',
    kind: 'api_key',
    secretMode: 'file',
    secretFile,
    secretValue: undefined,
  });
});

afterEach(() => {
  if (savedKey === undefined) delete process.env[KEY_ENV];
  else process.env[KEY_ENV] = savedKey;
  delete process.env.OCTOPI_TEST_SMTP_PASS;
  rmSync(home, { recursive: true, force: true });
});

const resolver = (name: string): string => resolveCredentialRefSync(home, name);

describe('${cred:NAME} 凭证引用', () => {
  it('三态解析：密文 / env / file', () => {
    expect(resolver('smtp-work')).toBe('p@ss${NOT_A_VAR}-word');
    process.env.OCTOPI_TEST_SMTP_PASS = 'env-pass';
    expect(resolver('smtp-env')).toBe('env-pass');
    expect(resolver('smtp-file')).toBe('file-pass');
  });

  it('展开：嵌套结构全替换；密码内 ${...} 字面量不二次展开；env 行为不变', () => {
    process.env.MY_HOST = 'smtp.example.com';
    const out = expandEnvValues(
      {
        apiKey: '${cred:smtp-work}',
        host: '${MY_HOST}',
        nested: [{ key: '${cred:smtp-work}' }],
        missing: '${NO_SUCH_VAR}',
      },
      { resolveCredentialRef: resolver },
    );
    expect(out.apiKey).toBe('p@ss${NOT_A_VAR}-word');
    expect(out.host).toBe('smtp.example.com');
    expect(out.nested[0].key).toBe('p@ss${NOT_A_VAR}-word');
    expect(out.missing).toBe(''); // 旧语义不变
  });

  it('fail-loud：未接线解析器 / 无档 / 库缺失都抛 credential_ref_unresolved', () => {
    expect(() => expandEnvPlaceholders('${cred:smtp-work}')).toThrow(
      /credential_ref_unresolved.*no credential resolver wired/,
    );
    expect(() => resolver('no-such-cred')).toThrow(/credential_ref_unresolved.*not found/);
    const emptyHome = mkdtempSync(join(tmpdir(), 'octopi-cred-empty-'));
    try {
      expect(() => resolveCredentialRefSync(emptyHome, 'smtp-work')).toThrow(
        /credential_ref_unresolved/,
      );
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('无主钥材料：解密失败同样 fail-loud（不降级明文）', () => {
    delete process.env[KEY_ENV];
    expect(() => resolver('smtp-work')).toThrow(/credential_ref_unresolved/);
    process.env[KEY_ENV] = '0f'.repeat(32);
  });
});
