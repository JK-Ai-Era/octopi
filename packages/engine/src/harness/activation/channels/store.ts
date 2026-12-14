/**
 * ChannelStore — channels/ 明目录（一渠道实例一文件）
 *
 * 声明真源：~/.octopi/channels/<name>.json（arch/channels-store.md）。人可手改；管理面写回
 * 走 hash 乐观锁（并发冲突显式报错，绝不静默覆盖）。写文件 = 唯一临时名 + restrictToOwner
 * 收紧 + rename 子替换（对齐 jobs/registry 与 notifications sink 口径：先收紧后写）。
 */

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { restrictToOwner } from '../../../file-mode.js';
import { resolveContainedFile } from '../../shared/paths/resolve-contained-file.js';
import {
  ChannelConflictError,
  ChannelValidationError,
  contentHash,
  isBuiltinChannel,
  validateChannelDefinition,
  type ChannelDefinition,
} from './types.js';

/** 单渠道文件记录（声明 + 容 hash） */
export interface ChannelFileRecord {
  channel: ChannelDefinition;
  /** 文件内容 hash（乐观锁） */
  hash: string;
  path: string;
  /** 解析后保留的原始 JSON 对象（未知键不丢：更新按原对象改） */
  raw: Record<string, unknown>;
}

/** 目录扫描结果 */
export interface ChannelStoreLoadResult {
  records: ChannelFileRecord[];
  /** 非法/不可读文件（跳过但不静默：fail-loud 上层展示） */
  errors: Array<{ path: string; error: string }>;
}

const CHANNEL_FILE_RE = /^[A-Za-z0-9._-]+\.json$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * channels/ 明目录注册表
 */
export class ChannelStore {
  /**
   * @param dir - channels/ 目录路径（缺省创建）
   */
  constructor(private readonly dir: string) {
    // 渠道文件含密钥引用与账号坐标：收紧到仅本人（口径同 jobs/registry——restrictToOwner
    // 是权限收紧单源出口；mkdir mode 对已存在目录不生效，升级场景显式收紧并补存量）
    mkdirSync(dir, { recursive: true });
    restrictToOwner(dir, 'dir');
    for (const entry of readdirSync(dir)) {
      if (!CHANNEL_FILE_RE.test(entry)) continue;
      try {
        // review L1：symlink 不许 chmod 跟随收紧链接目标（与 readFile 拒 symlink 同口径）
        if (lstatSync(join(dir, entry)).isSymbolicLink()) continue;
        restrictToOwner(join(dir, entry), 'file');
      } catch (err) {
        // 单文件收紧失败显式告警不静默；目录已收紧，此后新写入安全
        console.warn(
          `[channels] cannot tighten ${entry}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private pathOf(name: string): string {
    // containment 单源护栏：name 可来自 API/手改，不许逃出 channels/
    return resolveContainedFile(this.dir, `${name}.json`);
  }

  /**
   * 扫描目录装载全部渠道
   *
   * @returns 合法记录 + 非法文件错误清单（调用方负责外显）
   */
  load(): ChannelStoreLoadResult {
    const records: ChannelFileRecord[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const entry of readdirSync(this.dir).sort()) {
      if (!CHANNEL_FILE_RE.test(entry)) continue;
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
   * 按实例名读渠道
   *
   * @param name - 渠道实例名（= 文件名去 .json）
   * @returns 记录；不存在返回 null
   */
  read(name: string): ChannelFileRecord | null {
    const path = this.pathOf(name);
    if (!existsSync(path)) return null;
    return this.readFile(path);
  }

  private readFile(path: string): ChannelFileRecord {
    // 安全口径同 notifications sink：拒符号链接/非常规文件（声明真源不许经链接折返）
    const lst = lstatSync(path);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error('channel file must be a regular file (symlinks refused)');
    }
    const text = readFileSync(path, 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainObject(raw)) {
      throw new Error('channel file must contain a JSON object');
    }
    const name = path
      .split(/[\\/]/)
      .pop()!
      .replace(/\.json$/, '');
    const channel = validateChannelDefinition(raw, { name, now: Date.now() });
    return { channel, hash: contentHash(text), path, raw };
  }

  /**
   * 新建渠道文件
   *
   * @param input - 渠道声明
   * @returns 写入后的记录
   * @throws {ChannelValidationError} 声明非法
   */
  create(input: {
    name: string;
    type?: string;
    plugin?: string;
    apiKeyRef?: string;
    port?: number;
    host?: string;
    path?: string;
    corsOrigins?: string[];
    options?: Record<string, unknown>;
    tenantId?: string;
    ownerUserId?: string;
  }): ChannelFileRecord {
    const now = Date.now();
    const raw: Record<string, unknown> = {
      name: input.name,
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.plugin !== undefined ? { plugin: input.plugin } : {}),
      ...(input.apiKeyRef !== undefined ? { apiKeyRef: input.apiKeyRef } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(input.corsOrigins !== undefined ? { corsOrigins: input.corsOrigins } : {}),
      options: input.options ?? {},
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const channel = validateChannelDefinition(raw, { name: input.name, now });
    const path = this.pathOf(input.name);
    if (existsSync(path)) {
      throw new Error(`channel_exists: "${input.name}" already exists`);
    }
    this.writeAtomic(path, raw);
    return { channel, hash: contentHash(readFileSync(path, 'utf8')), path, raw };
  }

  /**
   * 更新渠道文件（按原对象改，未知键不丢）
   *
   * @param name - 渠道实例名
   * @param mutate - 在原始 JSON 对象上应用修改（返回新对象）
   * @param expectedHash - 乐观锁；传入时与当前文件 hash 不符即抛 ChannelConflictError
   * @returns 更新后的记录
   * @throws {ChannelConflictError} 并发修改
   * @throws {ChannelValidationError} 改后声明非法（文件不落盘）
   */
  update(
    name: string,
    mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
    expectedHash?: string,
  ): ChannelFileRecord {
    const current = this.read(name);
    if (!current) {
      throw new Error(`Channel not found: ${name}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new ChannelConflictError(name, expectedHash, current.hash);
    }
    const now = Date.now();
    const nextRaw = { ...mutate({ ...current.raw }), updatedAt: now };
    // 先校验后落盘：改坏的声明不许进文件
    const channel = validateChannelDefinition(nextRaw, { name, now });
    const path = this.pathOf(name);
    this.writeAtomic(path, nextRaw);
    return { channel, hash: contentHash(readFileSync(path, 'utf8')), path, raw: nextRaw };
  }

  /**
   * 删除渠道文件
   *
   * @param name - 渠道实例名
   * @param expectedHash - 乐观锁（传入时校验）
   * @throws {ChannelConflictError} 并发修改
   */
  delete(name: string, expectedHash?: string): void {
    const current = this.read(name);
    if (!current) {
      throw new Error(`Channel not found: ${name}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new ChannelConflictError(name, expectedHash, current.hash);
    }
    rmSync(current.path);
  }

  private writeAtomic(path: string, raw: Record<string, unknown>): void {
    // 唯一临时名防跨写者互踩（同 jobs/registry：固定 .staging 名会被并发互覆盖）
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // 真收紧到仅本人（Windows 上 mode 不生效）；同卷 rename 保留收紧后的 ACL
    restrictToOwner(tmp, 'file');
    renameSync(tmp, path);
  }
}

/**
 * 渠道实例分类器工厂（单源组合：store 读取 + isBuiltinChannel 判据）——通知端点
 * 指向护栏用。消费方（gateway 注入 EndpointService、测试）共用本实现，勿各抄闭包。
 * 声明文件损坏/不可读返回 'unresolvable'（由调用方转域错误，勿把 store 异常漏成 500）。
 *
 * @param dir - channels/ 目录路径
 * @returns 实例名 → 分类（builtin=控制台接入面 / plugin=插件外发渠道 / unresolvable=声明不可读）
 */
export function createChannelKindResolver(
  dir: string,
): (channel: string) => 'builtin' | 'plugin' | 'unresolvable' {
  const store = new ChannelStore(dir);
  return (channel: string) => {
    let record: ChannelFileRecord | null;
    try {
      record = store.read(channel);
    } catch {
      return 'unresolvable';
    }
    if (record === null) return 'plugin';
    return isBuiltinChannel(record.channel) ? 'builtin' : 'plugin';
  };
}
