/**
 * runtime.mjs types — 跨进程账号解析（arch/channels-store.md §4）。
 */

/**
 * 读全部 email 账号（channels/ 真源 ∪ octopi.json legacy；密钥展开仅驻内存）。
 *
 * @returns 账号清单与损坏文件路径
 */
export declare function loadEmailAccounts(): {
  accounts: Array<{
    name: string;
    address: string;
    options: Record<string, unknown>;
    apiKey: string;
    imapConnect?: unknown;
    createTransport?: unknown;
  }>;
  badPaths: string[];
};

/**
 * 解析单个账号（fail-loud：未命名且多账号/未知名/损坏文件都如实报）。
 *
 * @param requestedName - 实例名（单账号可省）
 * @returns 账号（含内存态明文 apiKey）
 */
export declare function resolveEmailAccount(requestedName?: string): Record<string, unknown>;

/** OCTOPI_HOME 解析。 */
export declare function octopiHome(): string;

/** 测试缝注入（测试专用；生产绝不调用）。 */
export declare function __setTestSeams(next?: {
  imapConnect?: unknown;
  createTransport?: unknown;
}): void;
