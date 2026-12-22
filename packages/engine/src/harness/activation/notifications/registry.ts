/**
 * EndpointRegistry — notifications/ 明目录（一端点一文件）
 *
 * 声明真源：~/.octopi/notifications/endpoint-*.json。人可手改；WebUI 写回走 hash 乐观锁
 * （arch/notification-endpoints.md §3）。**锁语义与边界（诚实口径）**：检测到的并发写
 * （写入方持有的 hash ≠ 当前文件 hash）显式报 `EndpointConflictError`，绝不静默覆盖；
 * 跨进程检测窗口外仍为 last-writer-wins（与 JobRegistry 同语义——真 CAS 需文件锁，
 * arch give-up）。写文件 = 唯一临时名 + rename 原子替换；目录 0700 / 文件 0600
 * （收件人 PII + 配对码 hash/盐，对齐 credentials 的密级）。
 */

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveContainedFile } from '../../shared/paths/resolve-contained-file.js';
import { restrictToOwner } from '../../../file-mode.js';
import {
  ENDPOINT_ID_RE,
  EndpointConflictError,
  EndpointValidationError,
  contentHash,
  validateEndpointDefinition,
  type EndpointRateLimit,
  type EndpointReplyFrom,
  type EndpointReplyPolicy,
  type EndpointTargetMode,
  type NotificationEndpoint,
} from './types.js';

/** 单端点文件记录（声明 + 容 hash） */
export interface EndpointFileRecord {
  endpoint: NotificationEndpoint;
  /** 文件内容 hash（乐观锁） */
  hash: string;
  path: string;
  /** 解析后保留的原始 JSON 对象（未知键不丢：更新按原对象改） */
  raw: Record<string, unknown>;
}

/** 目录扫描结果 */
export interface EndpointRegistryLoadResult {
  records: EndpointFileRecord[];
  /** 非法/不可读文件（跳过但不静默：fail-loud 上层展示） */
  errors: Array<{ path: string; error: string }>;
}

const ENDPOINT_FILE_RE = /^endpoint-.+\.json$/;
// ENDPOINT_ID_RE 单源在 ./types.ts（jobs 声明面共用同一判定）

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * notifications/ 明目录注册表（一端点一文件）
 */
export class EndpointRegistry {
  /**
   * @param dir - notifications/ 目录路径（缺省以 0700 创建）
   * @param now - 时钟（测试注；createdAt/updatedAt 推进用）
   */
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    // 端点文件含收件人 PII + 配对码 hash/盐：收紧到仅本人（restrictToOwner 单源出口）。
    // mkdir 的 mode 对已存在目录不生效——升级场景显式收紧 + 存量文件补一刀（同 jobs）。
    mkdirSync(dir, { recursive: true });
    restrictToOwner(dir, 'dir');
    for (const entry of readdirSync(dir)) {
      if (!ENDPOINT_FILE_RE.test(entry)) continue;
      try {
        restrictToOwner(join(dir, entry), 'file');
      } catch (err) {
        // 单个文件收紧失败显式告警不静默；目录已收紧，此后新写入安全
        console.warn(`[notifications] cannot tighten ${entry}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private pathOf(id: string): string {
    // containment 单源护栏：id 可来自 API/手改，不许逃出 notifications/
    return resolveContainedFile(this.dir, `${id}.json`);
  }

  /**
   * 扫描目录装载全部端点
   *
   * @returns 合法记录 + 非法文件错误清单（调用方负责外显）
   */
  load(): EndpointRegistryLoadResult {
    const records: EndpointFileRecord[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const entry of readdirSync(this.dir).sort()) {
      if (!ENDPOINT_FILE_RE.test(entry)) continue;
      const path = join(this.dir, entry);
      try {
        records.push(this.readFile(path));
      } catch (err) {
        errors.push({ path, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { records, errors };
  }

  /**
   * 按 id 读端点
   *
   * @param id - 端点 id（= 文件名去 .json）
   * @returns 记录；不存在返回 null
   */
  read(id: string): EndpointFileRecord | null {
    const path = this.pathOf(id);
    if (!existsSync(path)) return null;
    return this.readFile(path);
  }

  private readFile(path: string): EndpointFileRecord {
    const text = readFileSync(path, 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainObject(raw)) {
      throw new Error('endpoint file must contain a JSON object');
    }
    const id = path
      .split(/[\\/]/)
      .pop()!
      .replace(/\.json$/, '');
    // 读路径不推进 updatedAt（raw 原样回环；缺失才落 now）
    const endpoint = validateEndpointDefinition(raw, id, this.now());
    return { endpoint, hash: contentHash(text), path, raw };
  }

  /**
   * 新建端点文件（配对初始态 unpaired；id 同时写入文件自描述）
   *
   * @param input - 端点声明（不含 id/时间戳/配对态）
   * @returns 写入后的记录
   * @throws {EndpointValidationError} 声明非法或 id 形状非法
   */
  create(input: {
    id: string;
    name: string;
    channel: string;
    target: string;
    /** 目标归属（缺省 self；peer = 创建即授权，arch/notification-endpoints.md §3.1） */
    targetMode?: EndpointTargetMode;
    /** 无人值守自动发送同意（仅 peer；self 传 true 过校验层拒） */
    allowUnattended?: boolean;
    rateLimit?: EndpointRateLimit;
    replyPolicy?: EndpointReplyPolicy;
    acceptReplyFrom?: EndpointReplyFrom;
    enabled?: boolean;
  }): EndpointFileRecord {
    if (!ENDPOINT_ID_RE.test(input.id)) {
      throw new EndpointValidationError(`id must match ${ENDPOINT_ID_RE} (endpoint-* files)`);
    }
    const now = this.now();
    const raw: Record<string, unknown> = {
      id: input.id,
      name: input.name,
      channel: input.channel,
      target: input.target,
      enabled: input.enabled ?? true,
      pairing: { state: 'unpaired' },
      createdAt: now,
      updatedAt: now,
      // 归属字段必须随 raw 进 validate——这里丢字段会让 create 静默回落默认值、
      // 并绕过校验（review H2：字段必须过 validateEndpointDefinition 归一）
      ...(input.targetMode === undefined ? {} : { targetMode: input.targetMode }),
      ...(input.allowUnattended === undefined ? {} : { allowUnattended: input.allowUnattended }),
      ...(input.rateLimit === undefined ? {} : { rateLimit: input.rateLimit }),
      // 回复策略字段必须随 raw 进 validate（同上 review H2）
      ...(input.replyPolicy === undefined ? {} : { replyPolicy: input.replyPolicy }),
      ...(input.acceptReplyFrom === undefined ? {} : { acceptReplyFrom: input.acceptReplyFrom }),
    };
    const endpoint = validateEndpointDefinition(raw, input.id, now);
    const path = this.pathOf(input.id);
    if (existsSync(path)) {
      throw new Error(`endpoint_exists: "${input.id}" already exists`);
    }
    const hash = this.writeAtomic(path, raw);
    return { endpoint, hash, path, raw };
  }

  /**
   * 更新端点文件（按原对象改，未知键不丢）
   *
   * @param id - 端点 id
   * @param mutate - 在原始 JSON 对象上应用修改（返回新对象）
   * @param expectedHash - 乐观锁；传入时与当前文件 hash 不符即抛 EndpointConflictError
   * @returns 更新后的记录
   * @throws {EndpointConflictError} 并发修改（检测到的）
   * @throws {EndpointValidationError} 改后声明非法（文件不落盘）
   */
  update(
    id: string,
    mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
    expectedHash?: string,
  ): EndpointFileRecord {
    const current = this.read(id);
    if (!current) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new EndpointConflictError(id, expectedHash, current.hash);
    }
    const now = this.now();
    const nextRaw = { ...mutate({ ...current.raw }), updatedAt: now };
    // 先校验后落盘：改坏的声明不许进文件
    const endpoint = validateEndpointDefinition(nextRaw, id, now);
    const path = this.pathOf(id);
    const hash = this.writeAtomic(path, nextRaw);
    return { endpoint, hash, path, raw: nextRaw };
  }

  /**
   * 删除端点文件
   *
   * @param id - 端点 id
   * @param expectedHash - 乐观锁（传入时校验）
   * @throws {EndpointConflictError} 并发修改（检测到的）
   */
  delete(id: string, expectedHash?: string): void {
    const current = this.read(id);
    if (!current) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new EndpointConflictError(id, expectedHash, current.hash);
    }
    rmSync(current.path);
  }

  /**
   * 原子写入（唯一临时名防跨写者互踩 + 0600）并对**将写入的字节**取 hash
   *
   * @param path - 目标文件路径（已过 containment 护栏）
   * @param raw - 声明对象
   * @returns 写入内容的 hash
   */
  private writeAtomic(path: string, raw: Record<string, unknown>): string {
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    // 真收紧到仅本人（Windows 上 mode 不生效）；同卷 rename 保留收紧后的 ACL
    restrictToOwner(tmp, 'file');
    renameSync(tmp, path);
    return contentHash(text);
  }
}
