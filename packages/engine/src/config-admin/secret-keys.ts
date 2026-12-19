/**
 * 配置敏感叶子判据与脱敏（arch/settings-face.md §4）—— **零依赖纯模块**。
 *
 * 叶子模块纪律：webui 经 vite src alias 直引 engine 源码进浏览器 bundle，任何被
 * webui 运行时 import 的 engine 模块都不得 transitively 拉入 node 内建（node:os /
 * node:path 等）。判据/脱敏是纯字符串逻辑，独立于重的 config-schema 链
 * （engineConfigSchema → shared → paths → node:os）才有浏览器安全边界。
 * `section-registry.ts` 从这里 re-export 保持公共 API 单一入口（实现单源在本文件）。
 */

/**
 * 敏感叶子键名判据：以 key/secret/password/token/credential/authorization/passphrase
 * 等结尾（大小写不敏感，可带复数 s，camelCase 尾词同样命中）。**宁多勿漏**：误命中
 * 只是多脱敏一个字段，漏命中是明文下发（评审 H2 修正：补 privatekey/signingkey/
 * authorization；maxTokens 等数字值不受影响——数字不脱敏）。
 */
const SECRET_KEY_RE = /(apikeys?|secrets?|passwords?|tokens?|accesskeys?|privatekeys?|signingkeys?|credentials?|authorization|passphrases?|(^|[._-])key)$/i;

/** ${VAR} / ${cred:name} 引用形态（src/config.ts / 凭证通道展开语义） */
const REF_WITH_DEFAULT_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([\s\S]*)\}$/;

/**
 * 值是否引用形态（可安全下发变量名）。
 *
 * **注意边界**：`${VAR:-default}` 带明文默认值——展开后是真值，**不算**引用形态
 * （评审 H2：明文默认值下发 = 泄密）。
 *
 * @param value - 叶子值
 * @returns 纯变量/凭证引用（无明文默认值）为 true
 */
export function isConfigPlaceholder(value: string): boolean {
  const t = value.trim();
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(t)) return true;
  if (/^\$\{cred:[^}]+\}$/.test(t)) return true;
  return false;
}

/**
 * 叶子是否应脱敏：键名命中 + 字符串值 + 非纯引用形态（`${VAR:-default}` 的明文
 * 默认值同样脱敏）。
 *
 * @param key - 叶子键名
 * @param value - 叶子值
 * @returns 应脱敏为 `[redacted]`
 */
export function isSecretConfigKey(key: string, value?: unknown): boolean {
  if (!SECRET_KEY_RE.test(key)) return false;
  if (value !== undefined && typeof value !== 'string') return false;
  if (typeof value === 'string' && isConfigPlaceholder(value)) return false;
  return true;
}

/** 脱敏占位（与 webui SchemaForm REDACTED 约定同一字符串） */
export const SECTION_REDACTED = '[redacted]';

/**
 * 段值脱敏（GET 下发前）：命中敏感键的叶子打码为 `[redacted]`；**敏感键的对象/
 * 数组值整体打码**（内部键名不命中也不留明文，评审 H2）；`${VAR}` 引用原样、
 * `${VAR:-明文默认}` 打码。
 *
 * @param value - 段现值
 * @returns 脱敏拷贝（不改输入）
 */
export function redactSectionSecrets(value: unknown, keyHint?: string): unknown {
  if (typeof value === 'string') {
    if (keyHint !== undefined && isSecretConfigKey(keyHint, value)) return SECTION_REDACTED;
    if (REF_WITH_DEFAULT_RE.test(value.trim())) return SECTION_REDACTED;
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => redactSectionSecrets(v, keyHint));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretConfigKey(k)) {
      // 纯引用字符串保持（变量名无泄密）；其余（明文/对象/数组/带默认引用）整子树打码
      out[k] = typeof v === 'string' && isConfigPlaceholder(v) ? v : SECTION_REDACTED;
      continue;
    }
    out[k] = redactSectionSecrets(v, k);
  }
  return out;
}
