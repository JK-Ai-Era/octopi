/**
 * SessionAttachmentService — 会话附件权威登记 + 落盘
 *
 * 规格：arch/knowledge-session-attachments.md
 * 数据面：OCTOPI_HOME/sessions/&lt;sid&gt;/attachments/
 * 原则：原件 + .manifest.json 为权威；抽取/索引可重建。
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveSessionAttachmentsPaths } from './paths.js';
import { toSessionFileName } from '@octopi-agent/core/session-filename.js';
import { attachmentExtension, isPathInside, sanitizeAttachmentName } from './sanitize.js';
import {
  classifyAttachmentKind,
  extractCompanionName,
  extractText,
  isPlainReadable,
} from './extract.js';
import {
  DEFAULT_ATTACHMENT_LIMITS,
  type AttachmentLimits,
  type AttachmentManifest,
  type AttachmentUploadInput,
  type SessionAttachment,
} from './types.js';
import type { DocumentPort } from '../../capabilities/document/types.js';
import { isDocumentExtractError } from '../../capabilities/document/errors.js';
import { SessionAttachmentRecallIndex, attachmentExtractHash } from './recall-index.js';

/** 同一进程内跨 Service 实例的 Session 写临界区，避免多文件上传末写覆盖。 */
const sessionWriteTails = new Map<string, Promise<void>>();

function serializeSessionWrite<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previous = sessionWriteTails.get(sessionId) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  const tail = current.then(() => undefined, () => undefined);
  sessionWriteTails.set(sessionId, tail);
  void tail.finally(() => {
    if (sessionWriteTails.get(sessionId) === tail) sessionWriteTails.delete(sessionId);
  });
  return current;
}

export interface SessionAttachmentServiceOptions {
  /** 通常 `OCTOPI_HOME/sessions` */
  sessionsDir: string;
  limits?: Partial<AttachmentLimits>;
  /** DocumentPort：PDF/Office 抽取伴生 `.extracted.md`；缺省不抽 */
  documentPort?: DocumentPort | null;
}

export class SessionAttachmentService {
  private readonly sessionsDir: string;
  private readonly limits: AttachmentLimits;
  private readonly documentPort: DocumentPort | null;

  /**
   * @param options - sessionsDir + 可选限额覆盖 + documentPort
   */
  constructor(options: SessionAttachmentServiceOptions) {
    this.sessionsDir = options.sessionsDir;
    this.documentPort = options.documentPort ?? null;
    // 只合并已定义字段：`{ ...defaults, allowedExtensions: undefined }` 会把默认值抹掉
    const o = options.limits ?? {};
    this.limits = {
      maxFiles: o.maxFiles ?? DEFAULT_ATTACHMENT_LIMITS.maxFiles,
      maxFileBytes: o.maxFileBytes ?? DEFAULT_ATTACHMENT_LIMITS.maxFileBytes,
      maxTotalBytes: o.maxTotalBytes ?? DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes,
      allowedExtensions:
        o.allowedExtensions && o.allowedExtensions.length > 0
          ? o.allowedExtensions
          : DEFAULT_ATTACHMENT_LIMITS.allowedExtensions,
    };
  }

  get limitsConfig(): AttachmentLimits {
    return { ...this.limits };
  }

  /**
   * 某会话附件根（只读工具面也可用）
   *
   * @param sessionId - 会话 id
   */
  attachmentRoot(sessionId: string): string {
    return resolveSessionAttachmentsPaths(this.sessionsDir, sessionId).root;
  }

  /**
   * 列出附件（不含 promoted）
   *
   * @param sessionId - 会话 id
   */
  list(sessionId: string): SessionAttachment[] {
    return this.readManifest(sessionId).items.filter((i) => i.status !== 'promoted');
  }

  /**
   * 列出全部（含 promoted，审计用）
   *
   * @param sessionId - 会话 id
   */
  listAll(sessionId: string): SessionAttachment[] {
    return this.readManifest(sessionId).items;
  }

  /**
   * 单条查询
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   */
  get(sessionId: string, attachmentId: string): SessionAttachment | null {
    return this.readManifest(sessionId).items.find((i) => i.id === attachmentId) ?? null;
  }

  /**
   * 保存上传附件（同步落盘 + 解析可读文本）
   *
   * @param sessionId - 会话 id
   * @param input - 文件名 + 内容
   * @throws 超限 / 类型不允许
   */
  async save(sessionId: string, input: AttachmentUploadInput): Promise<SessionAttachment> {
    return serializeSessionWrite(sessionId, async () => {
    const name = sanitizeAttachmentName(input.name);
    const ext = attachmentExtension(name);
    if (input.allowAnyExtension !== true) {
      if (this.limits.allowedExtensions.length > 0 && ext && !this.limits.allowedExtensions.includes(ext)) {
        throw new Error(`file type not allowed: ${ext}`);
      }
      if (!ext && this.limits.allowedExtensions.length > 0) {
        throw new Error('file type not allowed: missing extension');
      }
    }

    const data = Buffer.isBuffer(input.data)
      ? input.data
      : typeof input.data === 'string'
        ? Buffer.from(input.data, 'utf8')
        : Buffer.from(input.data);
    if (data.byteLength > this.limits.maxFileBytes) {
      throw new Error(`file exceeds maxFileBytes (${this.limits.maxFileBytes})`);
    }

    const manifest = this.readManifest(sessionId);
    const live = manifest.items.filter((i) => i.status !== 'promoted');
    if (live.length >= this.limits.maxFiles) {
      throw new Error(`too many attachments (max ${this.limits.maxFiles})`);
    }
    const total = live.reduce((s, i) => s + i.sizeBytes, 0) + data.byteLength;
    if (total > this.limits.maxTotalBytes) {
      throw new Error(`attachments exceed maxTotalBytes (${this.limits.maxTotalBytes})`);
    }

    const root = this.attachmentRoot(sessionId);
    await mkdir(root, { recursive: true });

    const uniqueName = this.uniqueName(live, name);
    const abs = join(root, uniqueName);
    if (!isPathInside(root, abs)) {
      throw new Error('invalid attachment path');
    }
    await writeFile(abs, data);

    const kind = classifyAttachmentKind(uniqueName);
    const contentHash = createHash('sha256').update(data).digest('hex');
    const item: SessionAttachment = {
      id: `att_${randomUUID().slice(0, 12)}`,
      name: uniqueName,
      mime: input.mime ?? guessMime(uniqueName),
      sizeBytes: data.byteLength,
      contentHash: `sha256:${contentHash}`,
      path: uniqueName,
      status: 'ready',
      kind,
      createdAt: Date.now(),
    };

    if (isPlainReadable(kind, uniqueName)) {
      item.extractPath = uniqueName;
      const extracted = extractText(data, uniqueName, kind);
      if (extracted) {
        item.status = 'parsed';
        item.parse = { ok: true, chars: extracted.chars };
      } else {
        item.status = 'parse_failed';
        item.parse = { ok: false, error: 'binary content in text extension' };
      }
    } else if (kind === 'document' && this.documentPort) {
      const companion = extractCompanionName(uniqueName);
      item.extractPath = companion;
      try {
        const result = await this.documentPort.extract({
          data: new Uint8Array(data),
          name: uniqueName,
        });
        const absExtract = join(root, companion);
        if (!isPathInside(root, absExtract)) {
          throw new Error('invalid extract path');
        }
        await writeFile(absExtract, result.markdown);
        item.status = 'parsed';
        item.parse = { ok: true, chars: result.markdown.length };
      } catch (err) {
        item.status = 'parse_failed';
        if (isDocumentExtractError(err)) {
          item.parse = {
            ok: false,
            error: `${err.code}${err.requires ? ` (requires: ${err.requires.join(',')})` : ''}`,
          };
        } else {
          item.parse = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    } else if (kind === 'image') {
      item.status = 'ready';
    } else if (kind === 'document') {
      item.status = 'ready';
      item.parse = {
        ok: false,
        error: 'document extract disabled (no DocumentPort)',
      };
    } else {
      item.status = 'ready';
      item.parse = { ok: false, error: 'no extractor for this type (see OP adapter)' };
    }

    manifest.items.push(item);
    await this.indexSavedAttachment(sessionId, item);
    await this.writeManifest(sessionId, manifest);
    return item;
    });
  }

  /**
   * 上传解析成功后默认建立 Session 私有关键词投影，不注册 Knowledge source。
   * 索引是可重建降级面：失败不影响原件与抽取文本的保存。
   */
  private async indexSavedAttachment(sessionId: string, item: SessionAttachment): Promise<void> {
    if (!item.extractPath || !item.parse?.ok) return;
    const root = this.attachmentRoot(sessionId);
    const rel = item.extractPath;
    const abs = join(root, rel);
    if (!isPathInside(root, abs)) return;
    try {
      const text = readFileSync(abs, 'utf8');
      await new SessionAttachmentRecallIndex(root).upsert(item, text, item.path);
      const stat = statSync(abs);
      Object.assign(item.parse!, {
        extractHash: attachmentExtractHash(item, text),
        extractBytes: stat.size,
        extractMtimeMs: stat.mtimeMs,
        extractCtimeMs: stat.ctimeMs,
      });
    } catch {
      // 投影失败仅使本轮召回走 structure_tools，不损失附件读取能力。
    }
  }

  /**
   * 查询本轮附件的本地关键词召回；索引不可用由调用方回退 structure_tools。
   *
   * @param sessionId - 会话 id
   * @param query - 局部检索焦点
   * @param attachmentIds - 本轮已授权的附件范围
   * @param limit - 全局 top-k
   */
  async recall(
    sessionId: string,
    query: string,
    attachmentIds: string[],
    limit: number,
  ) {
    const attachments = attachmentIds
      .map((id) => this.get(sessionId, id))
      .filter((a): a is SessionAttachment => a != null && a.status !== 'promoted');
    try {
      return await new SessionAttachmentRecallIndex(this.attachmentRoot(sessionId))
        .search(query, attachments, limit);
    } catch {
      // 缺失/损坏/陈旧索引：与零命中区分，统一由注入层回退 structure_tools。
      return null;
    }
  }

  /**
   * 从 manifest + 完整抽取文本重建本地投影；全部读取成功后才替换旧投影。
   * 普通发送不调用此重路径，索引不可用时仍按 structure_tools 降级。
   *
   * @param sessionId - 会话 id
   */
  async rebuildRecall(sessionId: string): Promise<void> {
    return serializeSessionWrite(sessionId, async () => {
    const manifest = this.readManifest(sessionId);
    const items = manifest.items
      .filter((a) => a.status !== 'promoted' && a.extractPath && a.parse?.ok)
      .map((attachment) => {
        const text = this.readExtractedText(sessionId, attachment.id);
        const stat = statSync(join(this.attachmentRoot(sessionId), attachment.extractPath!));
        return { attachment, text, stat, sourcePath: attachment.path };
      });
    if (items.some((item) => item.text == null)) {
      throw new Error('attachment extract unavailable; recall index was not replaced');
    }
    await new SessionAttachmentRecallIndex(this.attachmentRoot(sessionId)).rebuild(
      items.map((item) => ({ ...item, text: item.text! })),
    );
    for (const { attachment, text, stat } of items) {
      Object.assign(attachment.parse!, {
        extractHash: attachmentExtractHash(attachment, text!),
        extractBytes: stat.size,
        extractMtimeMs: stat.mtimeMs,
        extractCtimeMs: stat.ctimeMs,
      });
    }
    await this.writeManifest(sessionId, manifest);
    });
  }

  /**
   * 删除附件（原件 + 伴生 + manifest 条目）
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   */
  async delete(sessionId: string, attachmentId: string): Promise<boolean> {
    return serializeSessionWrite(sessionId, async () => {
    const manifest = this.readManifest(sessionId);
    const idx = manifest.items.findIndex((i) => i.id === attachmentId);
    if (idx < 0) return false;
    const item = manifest.items[idx];
    if (item.status === 'promoted') {
      throw new Error('attachment already promoted; delete from project source');
    }
    const root = this.attachmentRoot(sessionId);
    const absFile = join(root, item.path);
    if (!isPathInside(root, absFile)) {
      throw new Error('invalid attachment path in manifest');
    }
    await safeUnlink(absFile);
    if (item.extractPath && item.extractPath !== item.path) {
      const absExtract = join(root, item.extractPath);
      if (isPathInside(root, absExtract)) {
        await safeUnlink(absExtract);
      }
    }
    manifest.items.splice(idx, 1);
    try {
      await new SessionAttachmentRecallIndex(root).remove(attachmentId);
    } catch {
      // 索引缺失/损坏时已不可召回；原件与登记删除仍须完成。
    }
    await this.writeManifest(sessionId, manifest);
    return true;
    });
  }

  /**
   * 会话删除 / 归档清理：移除整个附件目录
   *
   * @param sessionId - 会话 id
   */
  async deleteAll(sessionId: string): Promise<void> {
    return serializeSessionWrite(sessionId, async () => {
    const root = this.attachmentRoot(sessionId);
    await rm(root, { recursive: true, force: true });
    });
  }

  /**
   * 标记已绑定可检索 source
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   * @param sourceId - Knowledge source id
   */
  async markSearchable(
    sessionId: string,
    attachmentId: string,
    sourceId: string,
  ): Promise<SessionAttachment> {
    return serializeSessionWrite(sessionId, async () => {
    const manifest = this.readManifest(sessionId);
    const item = manifest.items.find((i) => i.id === attachmentId);
    if (!item) throw new Error(`attachment not found: ${attachmentId}`);
    item.searchableSourceId = sourceId;
    await this.writeManifest(sessionId, manifest);
    return item;
    });
  }

  /**
   * 标记已归入项目（文件移出后调用）
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   * @param info - 项目信息
   */
  async markPromoted(
    sessionId: string,
    attachmentId: string,
    info: { projectKey: string; targetSourceId?: string },
  ): Promise<SessionAttachment> {
    return serializeSessionWrite(sessionId, async () => {
    const manifest = this.readManifest(sessionId);
    const item = manifest.items.find((i) => i.id === attachmentId);
    if (!item) throw new Error(`attachment not found: ${attachmentId}`);
    item.status = 'promoted';
    item.promoted = { ...info, at: Date.now() };
    try {
      await new SessionAttachmentRecallIndex(this.attachmentRoot(sessionId)).remove(attachmentId);
    } catch {
      // 可重建投影清理失败不阻断权威 promote 状态迁移。
    }
    await this.writeManifest(sessionId, manifest);
    return item;
    });
  }

  /**
   * 绝对路径（工具 / promote 用）
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   */
  resolveAbsolutePath(sessionId: string, attachmentId: string): string {
    const item = this.get(sessionId, attachmentId);
    if (!item) throw new Error(`attachment not found: ${attachmentId}`);
    const root = this.attachmentRoot(sessionId);
    const abs = join(root, item.path);
    if (!isPathInside(root, abs)) throw new Error('invalid attachment path');
    return abs;
  }

  /**
   * 读取抽取/原文文本（注入用）
   *
   * @param sessionId - 会话 id
   * @param attachmentId - 附件 id
   * @param maxChars - 截断上限
   */
  readExtractedText(sessionId: string, attachmentId: string, maxChars?: number): string | null {
    const item = this.get(sessionId, attachmentId);
    if (!item) return null;
    const rel = item.extractPath ?? item.path;
    const root = this.attachmentRoot(sessionId);
    const abs = join(root, rel);
    if (!isPathInside(root, abs)) return null;
    try {
      const text = readFileSync(abs, 'utf8');
      return maxChars != null ? text.slice(0, maxChars) : text;
    } catch {
      return null;
    }
  }

  private uniqueName(live: SessionAttachment[], name: string): string {
    const taken = new Set(live.map((i) => i.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    const ext = attachmentExtension(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    for (let n = 2; n < 1000; n++) {
      const candidate = `${stem}_${n}${ext}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${stem}_${randomUUID().slice(0, 6)}${ext}`;
  }

  private readManifest(sessionId: string): AttachmentManifest {
    const { manifestPath } = resolveSessionAttachmentsPaths(this.sessionsDir, sessionId);
    try {
      const raw = readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as AttachmentManifest;
      return { sessionId, version: 1, items: parsed.items ?? [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { sessionId, version: 1, items: [] };
      }
      throw err;
    }
  }

  private async writeManifest(sessionId: string, manifest: AttachmentManifest): Promise<void> {
    const { root, manifestPath } = resolveSessionAttachmentsPaths(this.sessionsDir, sessionId);
    await mkdir(root, { recursive: true });
    const tmp = `${manifestPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(manifest, null, 2));
    await rename(tmp, manifestPath);
  }
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // 删除失败不阻断 manifest 更新；文件系统残留由 session 清理兜底
  }
}

function guessMime(name: string): string {
  const ext = attachmentExtension(name);
  const map: Record<string, string> = {
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.html': 'text/html',
    '.ts': 'text/typescript',
    '.js': 'text/javascript',
    '.py': 'text/x-python',
  };
  return map[ext] ?? 'application/octet-stream';
}

/**
 * 工具侧派生媒体存储（附件路线，arch/file-read-image-view.md §0/§2.1）。
 *
 * **放错层修正（M1-B 评审 B1）**：可再生的读图派生品不进「用户资产 + 硬配额」的
 * session attachments manifest——它会与用户上传争 8 张配额（确定性功能死亡）、
 * 污染附件面板/语义。派生媒体住独立内容寻址区 `sessions/<sid>/derived/`：
 * - **内容寻址**：id = sha256(载荷) + 载荷 MIME 扩展名——同字节天然去重，
 *   重读零成本、无配额计数、无 manifest、跨进程无竞态（幂等写）；
 * - **扩展名按载荷**：file_read「认内容不认扩展名」契约在入库侧保持一致（M5）；
 * - 回收：派生品可再生，随会话目录生命周期（归档/删除策略见 OP-IMG-1）。
 *
 * @param opts - sessionsDir + 会话 id
 * @returns ToolAttachmentStore（core 契约）
 */
export function createToolAttachmentStore(opts: {
  sessionsDir: string;
  sessionId: string;
}): import('@octopi-agent/core/types/tools.js').ToolAttachmentStore {
  const derivedRoot = join(
    opts.sessionsDir,
    toSessionFileName(opts.sessionId),
    'derived',
  );
  return {
    async save(input: { name: string; mimeType: string; data: Uint8Array }): Promise<string> {
      const hash = createHash('sha256').update(input.data).digest('hex');
      const id = `${hash}${extensionForMime(input.mimeType)}`;
      const abs = join(derivedRoot, id);
      await mkdir(derivedRoot, { recursive: true });
      try {
        await writeFile(abs, Buffer.from(input.data), { flag: 'wx' });
      } catch (err) {
        // 内容寻址：EEXIST = 同字节已入库（并发同写/重读），幂等复用；其余 fail-loud
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      return id;
    },
    absolutePath(attachmentId: string): string {
      const abs = join(derivedRoot, attachmentId);
      if (!isPathInside(derivedRoot, abs)) throw new Error('invalid attachment id');
      return abs;
    },
  };
}

/** 载荷 MIME → 扩展名（入库名按载荷格式，不沿用源文件名） */
function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    default:
      return '.bin';
  }
}
