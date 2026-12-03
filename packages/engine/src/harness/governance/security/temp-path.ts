/**
 * temp-path — 路径分类单一来源（临时区白名单 + 保护路径清单）
 *
 * @layer harness/governance/security
 *
 * 三处消费方（risk-evaluator / degradation / capability-enforcer）共用同一份
 * 临时目录清单与前缀匹配，防止各处手抄前缀清单再次漂移。
 * 保护路径清单（原 risk-evaluator 内联）也收敛到此，供临时白名单防遮蔽校验
 * 与风险分档共用单源（SEC-14）。
 *
 * 分类语义（纯字符串分类，不做 fs 探测）：
 * - POSIX 共享临时 `/tmp`、`/var/tmp` 及其 macOS 规范（realpath）双形态
 *   `/private/tmp`、`/private/var/tmp`——兼容性不押在 env 透传上（C4 拍板）
 * - `os.tmpdir()` 实际值（反映 TMPDIR/TEMP/TMP 生效值，macOS 为 `/var/folders/…`）
 * - 显式 `TMPDIR`/`TEMP`/`TMP`/`Tmp` 兜底
 * - Windows 静态临时区（`C:\Windows\Temp`、SystemRoot Temp、用户 AppData Temp）
 *
 * env 派生前缀防遮蔽（SEC-14）：`TMP=/etc` 这类污染不得把保护路径/用户 home
 * 降为 safe——env 值若与高价值路径（保护路径/home）任一方向重叠即丢弃；
 * 静态字面量（`/tmp`、`C:\Windows\Temp`）不受此校验。
 */

import { homedir, tmpdir } from 'node:os';

let cachedTempPrefixes: string[] | null = null;
let cachedProtectedPaths: string[] | null = null;

/** 仅测试用：环境变量变更后清空临时目录缓存 */
export function resetTempPathCache(): void {
  cachedTempPrefixes = null;
}

/** 仅测试用：清空保护路径缓存（SystemRoot 等 env 派生项） */
export function resetProtectedPathsCache(): void {
  cachedProtectedPaths = null;
}

/**
 * 硬保护路径（不可逆损坏）—— 含动态 SystemRoot 与 macOS realpath 双形态
 * （`/etc` 是 `/private/etc` 的 symlink，二者是同一文件；H2）。
 * 消费方：classifyPath / isProtectedPath（risk-evaluator）与临时白名单防遮蔽校验。
 */
export function getProtectedPaths(): string[] {
  if (cachedProtectedPaths) return cachedProtectedPaths;
  const paths = [
    '/System/', '/usr/', '/bin/', '/sbin/', '/Library/',
    '/etc/',
    '/dev/',
    // macOS realpath 形态（/etc → /private/etc、/var → /private/var）
    '/private/etc/', '/private/var/',
    'C:\\Windows\\', 'C:\\Program Files\\', 'C:\\Program Files (x86)\\',
  ];
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (systemRoot) {
    const root = ensureTrailingSep(systemRoot);
    if (!paths.some((p) => p.toLowerCase() === root.toLowerCase())) {
      paths.push(root);
    }
  }
  cachedProtectedPaths = paths;
  return [...paths];
}

/**
 * env 派生临时前缀防遮蔽校验（SEC-14，H2/L3 收口）：
 * ① 根/盘符根直接拒（`TMP=/` 会把整个文件系统降为 safe）；
 * ② 与保护路径**任一方向**重叠即拒——前缀遮住保护路径（`TMP=/etc`）
 *    或前缀位于保护路径之下（`TMP=/usr/local`）都会把 protected 降为 safe；
 * ③ 遮住 home/用户目录父级（`TMP=/Users`）即拒；但 home **之下**的候选
 *    （`TMPDIR=$HOME/tmp`）放行——用户自指的临时区是合法配置（L3）。
 *
 * @param candidate - env 派生的临时前缀候选
 * @returns 是否可安全进入临时白名单
 */
function isSafeEnvTempPrefix(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/');
  if (normalized === '/' || /^[A-Za-z]:\/?$/.test(candidate)) return false;
  const shadowsProtected = getProtectedPaths().some(
    (p) => startsWithPathPrefix(p, candidate) || startsWithPathPrefix(candidate, p),
  );
  const shadowsHome = [currentUserHome(), '/Users/', '/home/', 'C:\\Users\\'].some(
    (hv) => startsWithPathPrefix(hv, candidate),
  );
  return !shadowsProtected && !shadowsHome;
}

/** Windows 风格路径：盘符或 UNC */
export function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[A-Za-z]:$/.test(p) || p.includes('\\') || p.startsWith('\\\\');
}

/** 去掉末尾分隔符（保留根 `/` 或 `C:\`） */
export function stripTrailingSep(p: string): string {
  if (p.length > 1 && (p.endsWith('/') || p.endsWith('\\'))) {
    // `C:\` 保留
    if (/^[A-Za-z]:[\\/]$/.test(p)) return p;
    return p.slice(0, -1);
  }
  return p;
}

/** 绝对路径（POSIX + Windows 盘符/UNC），跨平台评估时用 */
export function isAbsolutePath(p: string): boolean {
  return (
    p.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(p) ||
    /^[A-Za-z]:$/.test(p) ||
    p.startsWith('\\\\')
  );
}

/** 补尾部分隔符（按路径自身风格选 `/` 或 `\`） */
export function ensureTrailingSep(p: string): string {
  if (!p) return p;
  const sepChar = isWindowsStylePath(p) ? '\\' : '/';
  return p.endsWith('/') || p.endsWith('\\') ? p : p + sepChar;
}

/**
 * 路径前缀匹配（路径段边界，拒绝 project 前缀绕过 project-evil）
 *
 * 要求 path === base 或 path 以 base + 分隔符 开头。
 * Windows 风格路径大小写不敏感、分隔符归一为 `\`。
 */
export function startsWithPathPrefix(path: string, prefix: string): boolean {
  const isWin = isWindowsStylePath(path) || isWindowsStylePath(prefix);
  if (isWin) {
    const p = stripTrailingSep(path.replace(/\//g, '\\')).toLowerCase();
    const b = stripTrailingSep(prefix.replace(/\//g, '\\')).toLowerCase();
    if (p === b) return true;
    return p.startsWith(b + '\\');
  }
  const p = stripTrailingSep(path);
  const b = stripTrailingSep(prefix);
  if (p === b) return true;
  return p.startsWith(b + '/');
}

/**
 * 当前用户 home（用户目录推导的单一来源）
 *
 * 实现与测试共用，防两侧推导漂移：env 被清洗（HOME 缺失）时实现落 `homedir()`、
 * 测试若走 `?? ''` 就会分叉（曾在 darwin 上把测试打挂）。
 *
 * @returns 用户 home 目录（原始分隔符风格）
 */
export function currentUserHome(): string {
  // `||` 而非 `??`：HOME 为空串时视为未设置，回落 homedir()（旧实现同语义）
  return process.env.USERPROFILE || process.env.HOME || homedir();
}

/**
 * 临时目录前缀清单
 *
 * 必须在 PROTECTED 之前匹配：`C:\Windows\Temp` 虽在 `C:\Windows\` 下，
 * 但是可清空的临时区，应归 safe 而非 protected。
 */
export function getTempPrefixes(): string[] {
  if (cachedTempPrefixes) return cachedTempPrefixes;
  const prefixes = [
    // POSIX 共享临时：词法 + macOS 规范（realpath）双形态
    '/tmp/',
    '/private/tmp/',
    '/var/tmp/',
    '/private/var/tmp/',
  ];
  // os.tmpdir() 反映 TMPDIR/TEMP/TMP 生效值（macOS 为 /var/folders/…）
  // env 派生值须过防遮蔽校验（SEC-14）：污染值不得把保护路径/home 降为 safe
  const addEnvPrefix = (v: string): void => {
    if (!isSafeEnvTempPrefix(v)) return;
    prefixes.push(ensureTrailingSep(v));
    // macOS realpath 双形态（/var/… → /private/var/…），与静态清单同则
    if ((v.startsWith('/var/') || v.startsWith('/tmp/')) && !v.startsWith('/private/')) {
      prefixes.push(ensureTrailingSep(`/private${v}`));
    }
  };
  const osTemp = tmpdir();
  if (osTemp) addEnvPrefix(osTemp);
  // 显式环境变量兜底（os.tmpdir() 之外的显式设定）
  for (const key of ['TEMP', 'TMP', 'Tmp', 'TMPDIR'] as const) {
    const v = process.env[key];
    if (v) addEnvPrefix(v);
  }
  // Windows 静态临时区
  prefixes.push('C:\\Windows\\Temp\\');
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (systemRoot) {
    prefixes.push(ensureTrailingSep(systemRoot) + 'Temp\\');
  }
  // 用户 AppData Temp（无 TEMP 环境变量时的静态路径）
  const home = currentUserHome().replace(/\//g, '\\');
  if (home) {
    const base = home.endsWith('\\') ? home : home + '\\';
    prefixes.push(base + 'AppData\\Local\\Temp\\');
    prefixes.push(base + 'AppData\\Local\\Microsoft\\Windows\\Temp\\');
  }
  cachedTempPrefixes = prefixes;
  return prefixes;
}

/** 临时目录判定（路径段边界，防 `/tmpdir` 假命中） */
export function isTempPath(path: string): boolean {
  return getTempPrefixes().some((p) => startsWithPathPrefix(path, p));
}
