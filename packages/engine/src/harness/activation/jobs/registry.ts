/**
 * JobRegistry — jobs/ 明目录（一任务一文件）
 *
 * 声明真源：~/.octopi/jobs/job-*.json。人可手改；WebUI 写回走 hash 乐观锁
 * （arch/jobs.md §2.3，并发冲突显式报错，绝不静默覆盖）。
 * 写文件 = 临时文件 + rename 子替换。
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
import { restrictToOwner } from '../../../file-mode.js';
import { resolveContainedFile } from '../../shared/paths/resolve-contained-file.js';
import {
  JobConflictError,
  JobValidationError,
  contentHash,
  validateJobDefinition,
  type JobDefinition,
} from './types.js';

/** 单任务文件记录（声明 + 容 hash） */
export interface JobFileRecord {
  job: JobDefinition;
  /** 文件内容 hash（乐观锁） */
  hash: string;
  path: string;
  /** 解析后保留的原始 JSON 对象（未知键不丢：更新按原对象改） */
  raw: Record<string, unknown>;
}

/** 录扫描结果 */
export interface JobRegistryLoadResult {
  records: JobFileRecord[];
  /** 法/不可读文件（跳过但不静默：fail-loud 上层展示） */
  errors: Array<{ path: string; error: string }>;
}

const JOB_FILE_RE = /^job-.+\.json$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * jobs/ 明目录注册表
 */
export class JobRegistry {
  /**
   * @param dir - jobs/ 目录路径（缺省创建）
   */
  constructor(private readonly dir: string) {
    // jobs/ 存任务 prompt（用户内容）：收紧到仅本人。restrictToOwner 是权限收紧单源出口
    // （POSIX chmod / Windows icacls 真收紧——裸 mode 在 Windows 不生效）。mkdir 的 mode
    // 对已存在目录不生效：升级场景必须显式收紧，并对存量任务文件补一刀（review #4）。
    mkdirSync(dir, { recursive: true });
    restrictToOwner(dir, 'dir');
    for (const entry of readdirSync(dir)) {
      if (!JOB_FILE_RE.test(entry)) continue;
      try {
        restrictToOwner(join(dir, entry), 'file');
      } catch (err) {
        // 单个文件收紧失败（如 root 遗留）显式告警不静默；目录已收紧，此后新写入安全
        console.warn(`[jobs] cannot tighten ${entry}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private pathOf(id: string): string {
    // containment 单源护栏：id 可来自 API/手改，不许逃出 jobs/
    return resolveContainedFile(this.dir, `${id}.json`);
  }

  /**
   * 描目录装载全部任务
   *
   * @returns 合法记录 + 非法文件错误清单（调用方负责外显）
   */
  load(): JobRegistryLoadResult {
    const records: JobFileRecord[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const entry of readdirSync(this.dir).sort()) {
      if (!JOB_FILE_RE.test(entry)) continue;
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
   *  id 读任务
   *
   * @param id - 任务 id（= 文件名去 .json）
   */
  read(id: string): JobFileRecord | null {
    const path = this.pathOf(id);
    if (!existsSync(path)) return null;
    return this.readFile(path);
  }

  private readFile(path: string): JobFileRecord {
    const text = readFileSync(path, 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainObject(raw)) {
      throw new Error('job file must contain a JSON object');
    }
    const id = path
      .split(/[\\/]/)
      .pop()!
      .replace(/\.json$/, '');
    const job = validateJobDefinition(raw, { id, now: Date.now() });
    return { job, hash: contentHash(text), path, raw };
  }

  /**
   * 新建任务文件
   *
   * @param input - 任务声明（不含 id/时间戳）
   * @returns 入后的记录
   * @throws {JobValidationError} 明非法
   */
  create(input: {
    id: string;
    name: string;
    agentId: string;
    model?: string;
    schedule: Record<string, unknown>;
    session?: Record<string, unknown>;
    prompt: string;
    /** 前置脚本（script gate，arch/jobs.md 附录 A） */
    script?: Record<string, unknown>;
    /** 脚本作者（确认闸判据）：'agent' = agent 落笔需人工批准；'user' = 用户落笔 */
    scriptAuthor?: 'user' | 'agent';
    /** 初始启停（缺省 true）；agent 创建带 script 的任务由 JobService 传 false（确认闸） */
    enabled?: boolean;
    notify?: Record<string, unknown>;
    catchUp?: string;
    /** 归属双字段（multi-tenancy §3；ownership 单源容缺 default）：显式入参写入 */
    tenantId?: string;
    ownerUserId?: string;
    /** 来源溯源（arch/jobs.md §3.6）：'user' | 'agent:<id>' */
    createdBy?: string;
  }): JobFileRecord {
    const now = Date.now();
    const raw: Record<string, unknown> = {
      name: input.name,
      enabled: input.enabled ?? true,
      agentId: input.agentId,
      model: input.model ?? 'inherit',
      schedule: input.schedule,
      session: input.session ?? { mode: 'ephemeral' },
      prompt: input.prompt,
      ...(input.script !== undefined ? { script: input.script } : {}),
      ...(input.scriptAuthor !== undefined ? { scriptAuthor: input.scriptAuthor } : {}),
      notify: input.notify ?? { template: 'brief' },
      catchUp: input.catchUp ?? 'skip',
      onOverlap: 'skip',
      createdAt: now,
      updatedAt: now,
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    };
    const job = validateJobDefinition(raw, { id: input.id, now });
    const path = this.pathOf(input.id);
    if (existsSync(path)) {
      throw new Error(`job_exists: "${input.id}" already exists`);
    }
    this.writeAtomic(path, raw);
    return { job, hash: contentHash(readFileSync(path, 'utf8')), path, raw };
  }

  /**
   * 更新任务文件（按原对象改，未知键不丢）
   *
   * @param id - 任务 id
   * @param mutate - 在原始 JSON 对象上应用修改（返回新对象）
   * @param expectedHash - 乐观锁；传入时与当前文件 hash 不符即抛 JobConflictError
   * @returns 更新后的记录
   * @throws {JobConflictError} 发修改
   * @throws {JobValidationError} 改后声明非法（文件不落盘）
   */
  update(
    id: string,
    mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
    expectedHash?: string,
  ): JobFileRecord {
    const current = this.read(id);
    if (!current) {
      throw new Error(`Job not found: ${id}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new JobConflictError(id, expectedHash, current.hash);
    }
    const now = Date.now();
    const nextRaw = { ...mutate({ ...current.raw }), updatedAt: now };
    // 先校验后落盘：改坏的声明不许进文件
    const job = validateJobDefinition(nextRaw, { id, now });
    this.writeAtomic(this.pathOf(id), nextRaw);
    return { job, hash: contentHash(readFileSync(this.pathOf(id), 'utf8')), path: this.pathOf(id), raw: nextRaw };
  }

  /**
   * 删除任务文件
   *
   * @param id - 任务 id
   * @param expectedHash - 乐观锁（传入时校验）
   * @throws {JobConflictError} 发修改
   */
  delete(id: string, expectedHash?: string): void {
    const current = this.read(id);
    if (!current) {
      throw new Error(`Job not found: ${id}`);
    }
    if (expectedHash !== undefined && expectedHash !== current.hash) {
      throw new JobConflictError(id, expectedHash, current.hash);
    }
    rmSync(current.path);
  }

  private writeAtomic(path: string, raw: Record<string, unknown>): void {
    // 唯一临时名防跨写者互踩（file-mode 的 writeSecretFileSync 用固定 .staging 名，故自组）
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // 真收紧到仅本人（Windows 上 mode 不生效）；同卷 rename 保留收紧后的 ACL
    restrictToOwner(tmp, 'file');
    renameSync(tmp, path);
  }
}