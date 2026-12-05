/**
 * 密文登记与按值打码（SEC-17 方向 2′）— 结果出口密文脱敏的单一真源。
 *
 * 契约：密文只应存在于两处——短命内存与发往目标服务器的请求。凡进入「会被
 * 记住的东西」（模型上下文 / 会话存储 / 工具事件 / llm-request dump）的密文
 * 一律打码。
 *
 * 机制（登记制，非启发式）：
 * - 登记：密文物化点（`CredentialStore` 明文解析 `revealSecret`，以及 resolve
 *   组装出的请求头值）把明文登记进本注册表；
 * - 打码：工具结果出口（agent-loop 注入的 `scrubToolResult`）对字符串按值字面
 *   替换为 `[redacted]`。判据是「该值经手过凭证解析」这一事实，不是「该字符串
 *   长得像密钥」的猜测——不做形状启发式，hash / UUID 等未登记的合法值不动；
 *   但**已登记**的低熵值（如单词口令）会把恰好含同子串的普通文本一并打码
 *   （过度打码方向安全，代价是可能污染内容）。
 *
 * 已知边界（勿把口径外推；对外可见陷阱见 docs/KNOWN-ISSUES.md，开放项见
 * arch/security-open-issues.md）：
 * - 变形回显（截断、自定义编码、跨 chunk 切开）匹配不到完整值，不打码；
 * - 短值（< MIN_SECRET_LENGTH 字符）不做子串替换（满屏误伤的害处大于收益）；
 * - 登记值为 `[redacted]` 子串时放弃替换（防占位符被二次改形）；
 * - 非普通对象（Map/Set/class 实例/二进制）不遍历，其中的字符串不打码；
 * - 用户粘贴的密文不在登记面（不经凭证解析）；操作员放置的材料本身（env 变量、
 *   `secretMode='file'` 的文件）的物理驻留是部署形态，不由本表管理生命周期——
 *   env 源值已由凭证库启动/登记时预防性登记（store.registerEnvSourcedSecrets）；
 *   内置 shell 工具的子进程环境已裁剪（仅 PATH，builtin.ts），此为已核实面，
 *   勿外推为「进程环境不经任何通道外泄」（插件工具与进程内代码仍可见 env）；
 * - 登记表按进程/线程隔离：Worker 线程内解析的明文（如知识摄取）不进主线程名单；
 * - hook 观察面（onToolCallComplete / after_tool_call 参数）拿到打码前结果——
 *   观察参数的脱敏归 OP-PLUGIN「审计参数脱敏」延期项，本表只管转录/事件出口。
 *
 * 生命周期：进程内存态（进程生命周期内持续打码），绝不落盘。
 */

/** 打码占位符（与 browser/playwright B2′ 形态一致：命中即整段脱敏标记） */
export const REDACTED = '[redacted]';

/**
 * 短值阈值：低于该长度的明文不做子串替换。短口令（如 "1234"）做子串替换会
 * 满屏打码、毁掉合法内容；这类值的回显防护靠其他通道（绑定/门禁），此处显式
 * 收口而不是假装全覆盖。
 */
const MIN_SECRET_LENGTH = 8;

/**
 * 登记表（无 TTL，进程生命周期）：密文值「进程活着就永远打码」才是安全语义——
 * 轮换掉的旧值、长跑 gateway 里的 env 源值都必须持续打码，TTL 的唯一效果是让
 * 泄漏在到期后悄然恢复。增长只来自轮换（每次轮换新增 1-2 条，Set 去重重复值），
 * 无显式上界；匹配成本与登记值数量线性相关（排序结果缓存，仅登记时重建）。
 */
const registry = new Set<string>();

/** 排序缓存（长值优先 + 排除占位符子串）；登记变更时失效重建 */
let sortedSecrets: string[] | null = null;

/**
 * 登记一个密文值（明文物化点调用）。
 *
 * @param value - 密文明文；短于 MIN_SECRET_LENGTH 的值不进子串替换通道
 */
export function registerSecretValue(value: string): void {
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return;
  if (registry.has(value)) return;
  registry.add(value);
  sortedSecrets = null;
}

/**
 * 按值打码：深拷贝式递归替换（字符串叶子按字面子串替换，含 URL 编码变体）。
 * 幂等纯函数；非字符串/数组/普通对象原样返回（二进制、Date 等不重建）。
 *
 * @param value - 任意工具结果结构
 * @returns 打码后的结构（原结构不被改写）
 */
export function redactSecretValues<T>(value: T): T {
  return scrub(value) as T;
}

/** 测试隔离用：清空登记表。生产运行时调用即抛错（防深层导入后全局关闭打码）。 */
export function clearSecretRegistry(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('clearSecretRegistry is test-only and must not run in production');
  }
  registry.clear();
  sortedSecrets = null;
}

function scrub(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (registry.size === 0) return value;
  if (typeof value === 'string') return redactText(value);
  if (value && typeof value === 'object') {
    // 环守卫：循环引用不重扫、更不无限递归（出口打码不得把整轮 run 打崩）
    if (seen.has(value)) return value;
    seen.add(value);
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, seen));
  // 只重建普通对象：Buffer/Uint8Array/Date/Map/Set/class 实例等不遍历不重建
  //（二进制与特殊容器的边界见文件头注释）
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // 键同样打码；defineProperty 处理 __proto__ 键（直接赋值会改原型丢字段）
      Object.defineProperty(out, redactText(k), {
        value: scrub(v, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function redactText(text: string): string {
  let out = text;
  // 长值优先（缓存于登记变更时构建）：登记值互为前后缀时先替换长值，
  // 短值不得把长值残部留在明文里
  if (sortedSecrets === null) {
    sortedSecrets = [...registry]
      .filter((secret) => {
        // 占位符的子串（如口令恰为 "redacted"）无法安全替换：二次应用会把占位符
        // 本身改形（[[redacted]]），显式放弃该值（已知边界，见文件头注释）
        return !REDACTED.includes(secret);
      })
      .sort((a, b) => b.length - a.length);
  }
  for (const secret of sortedSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    // 常见编码变体：echo 以 URL 编码形态回显时同样命中
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && out.includes(encoded)) out = out.split(encoded).join(REDACTED);
  }
  return out;
}
