/**
 * KnowledgeIngest — 解析/切块/索引队列（P2 Phase A）
 *
 * 原则：ingest 与对话并发，不作 turn 同步前置；队列背压不丢任务；source 级锁。
 */

import { randomUUID, createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { createReadStream, statSync, realpathSync } from 'node:fs';
import { watch, type FSWatcher } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  FormatAdapterRegistry,
  htmlAdapter,
  looksLikeAxureExportJs,
  markdownAdapter,
  textAdapter,
  type KnowledgeChunkDraft,
} from './adapters.js';
import {
  KNOWLEDGE_SOURCE_KINDS,
  isKnowledgeLocationAllowed,
  isLocalPathKind,
  resolveCanonicalLocation,
} from './location.js';
import { looksLikeHtml } from './html.js';
import { hashContent, KnowledgeIndexStore } from './index-store.js';
import {
  identifyLocalFile,
  urlIdentityKey,
  normalizePathLexical,
} from './file-identity.js';
import { KnowledgeJobControl } from './job-control.js';
import { KnowledgeSourceStore } from './source-store.js';
import {
  LocalFsFetcher,
  UrlFetcher,
  type DiscoverResult,
  type SourceFetcher,
  type VirtualDocument,
} from './fetchers.js';
import { ConnectorRegistry } from './connectors.js';
import { ConnectorFetcher } from './connector-fetcher.js';
import type { CredentialStore } from '../governance/credentials/store.js';
import type { ResolvedCredential } from '../governance/credentials/types.js';
import type { EmbeddingProvider } from '../memory/sqlite/embedding.js';
import type { KnowledgeSource, KnowledgeChunkId } from './types.js';
import type { DocumentPort } from '../capabilities/document/types.js';
import { isDocumentPath } from '../capabilities/document/format.js';
import { isDocumentExtractError } from '../capabilities/document/errors.js';
import {
  classifyFileKind,
  decideBySize,
  isRetryableSkipReason,
  parseTimeoutForSize,
  resolveKnowledgeFileLimits,
  type KnowledgeFileLimits,
  type KnowledgeFileLimitsInput,
} from './file-limits.js';
import { EmbedRunner, type EmbedSecretPolicy } from './embed-runner.js';

/**
 * 流式 SHA-256（可中止）：禁止在 Engine 事件循环 `readFile` 整文件再 hash。
 *
 * @param filePath - 本地文件
 * @param signal - 中止信号
 * @returns hex digest
 */
export async function hashFileStreaming(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const stream = createReadStream(filePath);
    const onAbort = () => {
      stream.destroy();
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    stream.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
  });
  return hash.digest('hex');
}
import { JobQueue, type IngestJobKind as JobKind, type JobRow } from './job-queue.js';
import { readJobControlState, type KnowledgeJobControlState } from './job-control-state.js';

export type { EmbedSecretPolicy };
export type IngestJobKind = JobKind;
export type { KnowledgeJobControlState };

export interface IngestProgressEvent {
  type: 'job' | 'source' | 'error' | 'embed';
  sourceId: string;
  path?: string;
  status: string;
  detail?: string;
  /** SSE 过滤用：源归属（Writer 在 emit 时补齐，API 不得再 RPC 查） */
  tenantId?: string;
  registeredBy?: string;
  visibility?: string;
}

export interface KnowledgeIngestOptions {
  sourceStore: KnowledgeSourceStore;
  indexStore?: KnowledgeIndexStore;
  adapterRegistry?: FormatAdapterRegistry;
  /** parse 并发（默认 8） */
  parseConcurrency?: number;
  /** 文档（PDF/Office）抽取并发（默认 2；大文件抢占 CPU/内存） */
  documentParseConcurrency?: number;
  /** 队列深度上限（超出只报警，不丢任务） */
  maxQueueDepth?: number;
  /** fs watch debounce ms（默认 800） */
  debounceMs?: number;
  /** 单文件大小兜底上限（可选；格式分级见 fileLimits） */
  maxFileBytes?: number;
  /**
   * 按格式分级的文件限额 + 部分抽取策略。
   * 机器资源不足时下调 maxBytes / hardMaxFileBytes。
   */
  fileLimits?: KnowledgeFileLimitsInput;
  /** 单文件 parse 超时 ms（默认 45000） */
  parseTimeoutMs?: number;
  /** Phase B embedding（未配则纯关键词） */
  embeddingProvider?: EmbeddingProvider | null;
  /** embed 批大小（默认 32） */
  embedBatch?: number;
  /** embed 最小间隔 ms（限速，默认 0） */
  embedMinIntervalMs?: number;
  /** embed 并发（默认 4；与 parse 分槽） */
  embedConcurrency?: number;
  /** 磁盘水位告警（默认 false；仅告警不丢任务） */
  diskWatermarkAlert?: boolean;
  /** 凭证库（source.authRef 解析；可选） */
  credentials?: CredentialStore | null;
  /** 自定义 fetcher 覆盖（测试/扩展） */
  fetchers?: Partial<Record<'local' | 'url' | 'connector', SourceFetcher>>;
  /** connector 注册表（默认含 rest） */
  connectors?: ConnectorRegistry;
  /** poll 调度 tick ms（默认 60s） */
  pollTickMs?: number;
  /** 单源最小 poll 间隔 ms（默认 15min） */
  pollMinIntervalMs?: number;
  /** 每轮 poll 最多处理源数（成本上限，默认 8） */
  maxPollPerTick?: number;
  /**
   * DocumentPort：启用后 PDF/Office 等走抽取 → Markdown 切块
   * （缺省 null = 维持 BINARY skip 语义）
   */
  documentPort?: DocumentPort | null;
  /**
   * documents.* 配置 — 与 Gateway 同源；worker 抽取与 legacy/soffice 共用
   */
  documentConfig?: import('../capabilities/document/factory.js').DocumentCapabilityConfig | null;
  /**
   * embedding 外发前敏感形态策略（默认 redact）
   * - allow：原文外发（内网/本地模型）
   * - redact：命中替换为 [REDACTED:rule] 再 embed
   * - skip：命中则不写向量（关键词仍可搜）
   */
  embedSecretPolicy?: EmbedSecretPolicy;
}

export class KnowledgeIngest extends EventEmitter {
  private readonly sources: KnowledgeSourceStore;
  private readonly index: KnowledgeIndexStore;
  private readonly adapters: FormatAdapterRegistry;
  private readonly parseConcurrency: number;
  private readonly documentParseConcurrency: number;
  private readonly maxQueueDepth: number;
  private readonly debounceMs: number;
  private readonly maxFileBytes: number;
  private readonly fileLimits: KnowledgeFileLimits;
  /** 单文件 parse/fetch 超时（默认 45s；大 Office 同步抽取会堵事件循环） */
  private readonly parseTimeoutMs: number;
  private readonly embedding: EmbeddingProvider | null;
  private readonly embedBatch: number;
  private readonly embedMinIntervalMs: number;
  private readonly embedConcurrency: number;
  private readonly diskWatermarkAlert: boolean;
  private readonly credentials: CredentialStore | null;
  private readonly localFetcher: SourceFetcher;
  private readonly urlFetcher: SourceFetcher;
  private readonly connectorFetcher: SourceFetcher;
  private readonly pollTickMs: number;
  private readonly pollMinIntervalMs: number;
  private readonly maxPollPerTick: number;
  private readonly documentPort: DocumentPort | null;
  private readonly documentConfig: import('../capabilities/document/factory.js').DocumentCapabilityConfig | null;
  private readonly embedSecretPolicy: EmbedSecretPolicy;
  private readonly embedRunner: EmbedRunner;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  /** 源级中止：DB 权威 + 本进程 AbortSignal（跨重启） */
  private readonly jobControl: KnowledgeJobControl;
  private readonly jobQueue: JobQueue;
  /** 源任务稳定（无 queued/running）时回调 — 用于 auto-describe 等收尾 */
  onSourceSettled?: (sourceId: string) => void;
  /** 上次 parse 缺口扫描时间 */
  private lastParseGapScanAt = new Map<string, number>();
  /** watch 突发后要求尽快缺口补扫（覆盖 60s 节流） */
  private gapScanUrgent = new Set<string>();
  private gapScanTimer: NodeJS.Timeout | null = null;

  private runningParse = 0;
  private runningDocParse = 0;
  private runningEmbed = 0;
  private draining = false;
  private kickAgain = false;
  /** source 级锁：同一 source 不并行 walk/parse 冲突写 */
  private sourceLocks = new Set<string>();
  /** walk 发现的文件数（Phase A coverage 分母） */
  private discoveredFiles = new Map<string, number>();
  private watchers = new Map<string, FSWatcher>();
  /** 源级 watch debounce（startWatch 时解析；避免每个 fs 事件查源行） */
  private watchDebounceMs = new Map<string, number>();
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  /** watch 变更遇到同文件 parse 在途（入队去重会丢弃）时记下，待任务终态补跑 */
  private pendingReparse = new Set<string>();
  private disposed = false;

  constructor(options: KnowledgeIngestOptions) {
    super();
    this.sources = options.sourceStore;
    this.maxQueueDepth = options.maxQueueDepth ?? 10_000;
    this.jobControl = new KnowledgeJobControl(options.sourceStore.database);
    this.jobQueue = new JobQueue({
      db: options.sourceStore.database,
      maxQueueDepth: this.maxQueueDepth,
      isAborted: (id) => this.isAborted(id),
      onBackpressure: (sourceId, queued) => {
        this.emitProgress({
          type: 'error',
          sourceId,
          status: 'queue_backpressure',
          detail: `queued=${queued} (delay only, jobs kept)`,
        });
      },
    });
    this.index =
      options.indexStore ??
      new KnowledgeIndexStore(options.sourceStore.database, {
        embeddingProvider: options.embeddingProvider ?? null,
      });
    this.adapters = options.adapterRegistry ?? new FormatAdapterRegistry();
    this.parseConcurrency = options.parseConcurrency ?? 8;
    this.documentParseConcurrency = options.documentParseConcurrency ?? 2;
    // watch 批量落盘时缩短静默窗，新增文件更快入队
    this.debounceMs = options.debounceMs ?? 800;
    this.fileLimits = resolveKnowledgeFileLimits({
      ...options.fileLimits,
      maxFileBytes: options.fileLimits?.maxFileBytes ?? options.maxFileBytes,
      parseTimeoutMs: options.fileLimits?.parseTimeoutMs ?? options.parseTimeoutMs,
    });
    this.maxFileBytes = this.fileLimits.maxFileBytes;
    this.parseTimeoutMs = this.fileLimits.parseTimeoutMs;
    this.embedding = options.embeddingProvider ?? null;
    this.embedBatch = options.embedBatch ?? 32;
    this.embedMinIntervalMs = options.embedMinIntervalMs ?? 0;
    // embed 与 parse 分槽；缺省 4 路并行打 embedding API
    this.embedConcurrency = options.embedConcurrency ?? 4;
    this.diskWatermarkAlert = options.diskWatermarkAlert ?? false;
    this.credentials = options.credentials ?? null;
    this.documentPort = options.documentPort ?? null;
    this.documentConfig = options.documentConfig ?? null;
    this.embedSecretPolicy = options.embedSecretPolicy ?? 'redact';
    this.embedRunner = new EmbedRunner({
      index: this.index,
      embedding: this.embedding,
      embedBatch: this.embedBatch,
      embedConcurrency: this.embedConcurrency,
      embedMinIntervalMs: this.embedMinIntervalMs,
      embedSecretPolicy: this.embedSecretPolicy,
      isAborted: (id) => this.disposed || this.isAborted(id),
      heartbeatJob: (id) => this.heartbeatJob(id),
      refreshCoverage: (id) => this.refreshCoverage(id),
      emitProgress: (evt) => this.emitProgress(evt),
      recordSecretHit: (input) => this.recordEmbedSecretHit(input),
    });
    // embedding 外发审计（合规可查；非权威计量）
    this.sources.database.raw.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_embed_secret_log (
        id         TEXT PRIMARY KEY,
        source_id  TEXT NOT NULL,
        chunk_id   TEXT NOT NULL,
        action     TEXT NOT NULL,
        hits_json  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.localFetcher =
      options.fetchers?.local ?? new LocalFsFetcher((p) => this.shouldSkipFile(p));
    this.urlFetcher = options.fetchers?.url ?? new UrlFetcher();
    this.connectorFetcher =
      options.fetchers?.connector ??
      new ConnectorFetcher(options.connectors ?? new ConnectorRegistry());
    this.pollTickMs = options.pollTickMs ?? 60_000;
    this.pollMinIntervalMs = options.pollMinIntervalMs ?? 15 * 60_000;
    this.maxPollPerTick = options.maxPollPerTick ?? 8;
    // 崩溃/重启遗留的 running 会堵住 enqueue 去重并永久显示 indexing
    this.reclaimOrphanRunningJobs();
    // 历史脏行：目录等非文件曾被标成 no_adapter，启动即清
    this.cleanupNonFileIndexRows();
  }

  private lastCleanupAt = 0;

  /**
   * 清掉「非普通文件」误入 knowledge_files 的行（目录曾被标 no_adapter）。
   *
   * 仅处理 skipped/error 且无 chunk 的行：有 chunk 的仍走 pruneMissing/磁盘对齐。
   * 默认 60s 节流，避免每轮 reconcile 扫全表 stat。
   *
   * @param sourceId - 限定源；省略则全部源
   * @param opts.force - 忽略节流
   * @returns 删除行数
   */
  cleanupNonFileIndexRows(sourceId?: string, opts?: { force?: boolean }): number {
    const now = Date.now();
    if (!opts?.force && sourceId == null && now - this.lastCleanupAt < 60_000) {
      return 0;
    }
    this.lastCleanupAt = now;
    const ids = sourceId
      ? [sourceId]
      : this.sources.list().map((s) => s.id);
    let removed = 0;
    for (const id of ids) {
      const rows = this.sources.database.raw
        .prepare(
          `SELECT m.logical_path AS path
           FROM knowledge_memberships m
           JOIN knowledge_files f ON f.id = m.file_id
           WHERE m.source_id = ? AND f.status IN ('skipped', 'error') AND f.chunk_count = 0`,
        )
        .all(id) as Array<{ path: string }>;
      for (const r of rows) {
        try {
          const st = statSync(r.path);
          if (!st.isFile()) {
            this.index.removeFile(id, r.path);
            removed += 1;
          }
        } catch {
          // 路径不存在：留给 pruneMissing（磁盘对齐），避免误删有效但暂时不可见的文件
        }
      }
    }
    return removed;
  }

  /**
   * 无跨进程 Lease：本进程启动时把历史 running 收回 queued。
   * 仅构造时调用——运行中同进程的 running 是合法的。
   */
  private reclaimOrphanRunningJobs(): void {
    this.jobQueue.reclaimOrphanRunning();
  }

  get indexStore(): KnowledgeIndexStore {
    return this.index;
  }

  /**
   * 过滤：文档扩展名交给 worker 抽取，不被 BINARY 短路。
   *
   * @param p - 文件路径
   * @returns 是否跳过
   */
  private shouldSkipFile(p: string): boolean {
    if (isDocumentPath(p)) return false;
    return this.adapters.shouldSkipPath(p);
  }

  /** 读文件头做内容嗅探；失败返回 null（不挡后续 parse） */
  private async readFileHead(filePath: string, bytes = 256): Promise<string | null> {
    try {
      const fh = await open(filePath, 'r');
      try {
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }

  /** 尽量拿真实 identity；失败返回 undefined（退回 path: 降级键） */
  private async identityKeyFor(filePath: string): Promise<string | undefined> {
    try {
      return (await identifyLocalFile(filePath)).key;
    } catch {
      return undefined;
    }
  }

  /**
   * 路径归属：`parse_file` / 本地读文件只允许读源 root 内的路径。
   * 并做 **realpath** 比较，防符号链接逃出 root。
   *
   * @param source - 知识源
   * @param path - 请求路径（本地绝对路径，或外源逻辑键）
   */
  /**
   * 源级 error 幂等落库（评审 MINOR-9 形态）：同文案去重、不覆盖用户手动停用（disabled）
   * 状态、仅首见时发 progress。location_drift / location_forbidden 两个稳定态共用。
   */
  private markSourceError(
    sourceId: string,
    source: KnowledgeSource,
    message: string,
    emitStatus: string,
  ): void {
    const prev = source.errors ?? [];
    const dup = prev.some((e) => e.message === message);
    this.sources.update(sourceId, {
      ...(source.status === 'disabled' ? {} : { status: 'error' }),
      errors: dup ? prev : [...prev, { message, at: Date.now() }].slice(-5),
    });
    if (!dup) {
      this.emitProgress({ type: 'error', sourceId, status: emitStatus, detail: message });
    }
  }

  private sourceOwnsPath(source: KnowledgeSource, path: string): boolean {
    if (source.kind === 'url' || source.kind === 'connector') {
      return Boolean(this.index.getFile(source.id, path));
    }
    // 漂移闸下沉到每个读取点（评审 MAJOR-4）：queued parse/reprocess 不得读进换向后的
    // root——登记形态不自洽（含 root 被改名 + 软链顶替）即拒，所有读取路径（runJob 归属
    // 闸 / parseOne 防御 / reprocessFiles）共用此闸
    const rootNow = resolveCanonicalLocation(source.location);
    if (rootNow !== source.location) {
      throw new Error(
        `location_drift: registered path no longer resolves to itself (${source.location} -> ${rootNow}); refusing to read`,
      );
    }
    // MAJOR-3a 读取复判（行上豁免标记放行内部态：宿主管线/运维源；其余内部态拒读）
    const allowed = isKnowledgeLocationAllowed(
      {
        tenantId: source.tenantId ?? 'default',
        fenceExempt: source.fenceExempt === true,
      },
      source.kind,
      source.location,
    );
    if (!allowed.allowed) {
      throw new Error(`location_forbidden: ${allowed.reason}; refusing to read`);
    }
    const root = resolve(source.location);
    const target = resolve(path);
    const eq = (a: string, b: string) =>
      process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    // realpath 比较优先（R5 canonical root 与原始写法是同一处的 alias，如 /var vs
    // /private/var）；软链逃逸仍在此阶段被拒（target 解析出 root 即越界）
    try {
      const rootReal = realpathSync(root);
      const targetReal = realpathSync(target);
      if (eq(rootReal, targetReal)) return true;
      const rel = relative(rootReal, targetReal);
      return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
    } catch {
      // 两侧 realpath 失败（不存在）回词法比较，拒绝明显越界
      if (!eq(root, target)) {
        const relLex = relative(root, target);
        if (!relLex || relLex.startsWith('..') || isAbsolute(relLex)) return false;
      }
      return true;
    }
  }

  /**
   * 全量/增量索引某源（Phase A）
   *
   * @param opts.full - 显式重建（supersede 未完成任务）；poll/增量默认不打断在跑
   * @param opts.incremental - 增量同步（poll）：有 active 任务则跳过本轮
   */
  async ingestSource(
    sourceId: string,
    opts?: { full?: boolean; incremental?: boolean; fromQueue?: boolean },
  ): Promise<void> {
    // fromQueue（walk_source）：不 supersede、不跳过 active；reindex 才作废队列
    if (opts?.fromQueue) {
      // fall through to walk
    } else if (opts?.full !== false && !opts?.incremental) {
      this.supersedeSourceWork(sourceId);
    } else if (this.countActiveJobs(sourceId).total > 0) {
      this.emitProgress({
        type: 'source',
        sourceId,
        status: 'poll_skipped',
        detail: 'active jobs in flight',
      });
      return;
    }
    const source = this.sources.get(sourceId);
    if (!source || source.status === 'removed') {
      throw new Error(`knowledge source not found: ${sourceId}`);
    }
    if (!KNOWLEDGE_SOURCE_KINDS.includes(source.kind)) {
      this.sources.update(sourceId, {
        status: 'error',
        errors: [
          {
            message: `kind ${source.kind} not supported`,
            at: Date.now(),
          },
        ],
      });
      return;
    }
    // R5 漂移闸（arch/multi-tenancy.md §9.1-19）：location 登记时已 canonical 化
    // （normalizeSourceLocation 单源漏斗）——ingest 时解析结果必须仍等于登记形态；
    // 路径被替换/软链换向（TOCTOU）→ 源级 error（fail-loud），绝不静默读进换向后的目标。
    // 存量非规范行升级后首检即报，`octopi doctor --fix data` 归一（KN016）。
    if (isLocalPathKind(source.kind)) {
      const resolved = resolveCanonicalLocation(source.location);
      if (resolved !== source.location) {
        // 文案两句（评审 MINOR-9）：用户可执行动作 + 运维 hint
        this.markSourceError(
          sourceId,
          source,
          `location_drift: registered path no longer resolves to itself (${source.location} -> ${resolved}). Delete the source or restore the original path; ops: run octopi doctor --fix data to canonicalize legacy rows`,
          'location_drift',
        );
        return;
      }
      // MAJOR-3a 读取复判（2026-11-28 拍板 (a)，零信任兜底）：围栏强度不再等于「所有写面
      // 都接对」——读取时刻按**行上豁免标记**复判内部态（标记由 writer-service
      // deriveFenceExempt 派生）。兜住：存量内部态行、未来漏接的写面、附件管线（显式带标）。
      const verdict = isKnowledgeLocationAllowed(
        {
          tenantId: source.tenantId ?? 'default',
          fenceExempt: source.fenceExempt === true,
        },
        source.kind,
        source.location,
      );
      if (!verdict.allowed) {
        this.markSourceError(
          sourceId,
          source,
          `location_forbidden: ${verdict.reason}`,
          'location_forbidden',
        );
        return;
      }
    }

    if (this.sourceLocks.has(sourceId)) {
      // 已有同源任务在跑：入队 walk 即可（去重）
      await this.enqueue(sourceId, 'walk_source', null, 1);
      return;
    }
    this.sourceLocks.add(sourceId);
    try {
      // 保留旧 coverage：重建期间索引仍在库中，写 0 会让 UI 误判为清空
      this.sources.update(sourceId, { status: 'discovering' });
      this.emitProgress({ type: 'source', sourceId, status: 'discovering' });

      // full 不再 clearSource：靠本轮 keepPaths 差量 prune，discover 失败不丢库
      if (source.kind === 'url' || source.kind === 'connector') {
        await this.ingestRemoteSource(source);
        return;
      }

      // watch 策略索引同时挂上 fs 监听（幂等；否则后续变更静默丢失）
      this.startWatch(sourceId);

      let localDiscovery: DiscoverResult;
      try {
        localDiscovery = await this.localFetcher.discover(source);
      } catch (err) {
        // 中止与根不可达同时发生时，保留中止语义，不把中止态改写成错误
        if (this.isAborted(sourceId)) return;
        // 本地根路径不可达：与 ingestRemoteSource 的 discover_failed 对称——
        // 写成源级 error 并上报，绝不落成「0 文件 = 成功」。
        const msg = err instanceof Error ? err.message : String(err);
        this.sources.update(sourceId, {
          status: 'error',
          errors: [...(source.errors ?? []), { message: msg, at: Date.now() }].slice(-5),
        });
        this.emitProgress({
          type: 'error',
          sourceId,
          status: 'discover_failed',
          detail: msg,
        });
        return;
      }
      const files = localDiscovery.docs;
      this.discoveredFiles.set(sourceId, files.length);
      // 中止后不 prune、不入队（半截 keep 会误删）
      if (this.isAborted(sourceId)) return;
      // 差量 prune：仅 walk 完整时执行；出错/截断时 keep 不完整会误删
      if (localDiscovery.complete) {
        const localKeep = new Set(files.map((f) => f.path));
        // walk 成功且目录为空时允许清空 Membership（§6.2）
        await this.index.pruneMissingAsync(sourceId, localKeep, { allowEmptyKeep: true });
      }

      // discover 成功 = 上一次失败已解除；残留 errors 会让详情面板永远显示旧错误
      this.sources.update(sourceId, { status: 'partial', coverage: 0, errors: [] });
      this.emitProgress({
        type: 'source',
        sourceId,
        status: 'partial',
        detail: `${files.length} files`,
      });

      for (const file of files) {
        if (this.isAborted(sourceId)) return;
        if (this.isUnchangedIndexed(sourceId, file)) continue;
        await this.enqueue(sourceId, 'parse_file', file.path, 2);
      }
      if (this.embedding && !this.isAborted(sourceId)) {
        await this.enqueue(sourceId, 'embed_source', null, 3);
      }
      this.kick();
    } finally {
      this.sourceLocks.delete(sourceId);
    }
  }

  /**
   * 入队层廉价变更检测：已完整索引且 size/mtime 未变则跳过 parse_file。
   * 仅对 `status='indexed' && chunk_count>0 && content_hash` 生效——
   * indexing/error/半成品必须重做，避免把未完成当成新鲜。
   */
  private isUnchangedIndexed(
    sourceId: string,
    ref: { path: string; size?: number; mtime?: number },
  ): boolean {
    if (ref.size == null || ref.mtime == null) return false;
    const existing = this.index.getFile(sourceId, ref.path);
    if (!existing) return false;
    if (existing.status !== 'indexed') return false;
    if (existing.chunkCount <= 0) return false;
    if (!existing.contentHash) return false;
    return existing.size === ref.size && existing.mtime === ref.mtime;
  }

  /**
   * URL / connector 源：discover + fetch + 索引
   */
  private async ingestRemoteSource(source: KnowledgeSource): Promise<void> {
    let cred: ResolvedCredential | null;
    try {
      cred = await this.resolveCred(source);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // fail-closed：不降级匿名抓取，也不动已有索引
      this.sources.update(source.id, {
        status: 'error',
        errors: [...(source.errors ?? []), { message: msg, at: Date.now() }].slice(-5),
      });
      this.emitProgress({ type: 'error', sourceId: source.id, status: 'credential_failed', detail: msg });
      return;
    }

    const fetcher = source.kind === 'connector' ? this.connectorFetcher : this.urlFetcher;
    let discovered: DiscoverResult;
    try {
      discovered = await fetcher.discover(source, cred);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sources.update(source.id, {
        status: 'error',
        errors: [...(source.errors ?? []), { message: msg, at: Date.now() }].slice(-5),
      });
      this.emitProgress({ type: 'error', sourceId: source.id, status: 'discover_failed', detail: msg });
      return;
    }
    const refs = discovered.docs;
    // 条件 GET：带上已有 etag/Last-Modified，304 则整文档跳过
    const enriched = refs.map((ref) => {
      const existing = this.index.getFile(source.id, ref.path);
      return {
        ...ref,
        etag: ref.etag ?? existing?.etag,
        lastModified: ref.lastModified ?? existing?.lastModified,
      };
    });
    this.discoveredFiles.set(source.id, enriched.length);
    // discover 成功 = 上一次失败已解除（与本地源同口径）
    this.sources.update(source.id, { status: 'partial', coverage: 0, errors: [] });
    this.emitProgress({
      type: 'source',
      sourceId: source.id,
      status: 'partial',
      detail: `${enriched.length} docs`,
    });

    let okCount = 0;
    let unchanged = 0;
    for (const ref of enriched) {
      // 中止后立刻停：不再外发、不再写索引
      if (this.isAborted(source.id)) {
        this.emitProgress({
          type: 'source',
          sourceId: source.id,
          status: 'aborted',
          detail: `stopped after ${okCount + unchanged}/${enriched.length}`,
        });
        return;
      }
      try {
        const doc = await fetcher.fetch(source, ref, cred);
        if (!doc) {
          // 304 / 未变：保持原索引
          unchanged += 1;
          okCount += 1;
          continue;
        }
        if (await this.indexVirtualDoc(source.id, doc, source.authRef)) {
          okCount += 1;
        }
      } catch (err) {
        this.index.markFileError(
          source.id,
          ref.path,
          err instanceof Error ? err.message : String(err),
        );
        this.emitProgress({
          type: 'error',
          sourceId: source.id,
          path: ref.path,
          status: 'fetch_failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 差量 prune：仅当 discover **完整** 时才可删；截断/walk 失败时 keep 不完整，prune 会误删
    // 中止后不做 prune：半截 keep 会误删已入库文档
    if (!this.isAborted(source.id) && discovered.complete) {
      const keep = new Set(enriched.map((r) => r.path));
      const pruned = await this.index.pruneMissingAsync(source.id, keep, { allowEmptyKeep: true });
      if (pruned > 0) {
        this.emitProgress({
          type: 'source',
          sourceId: source.id,
          status: 'pruned',
          detail: `removed=${pruned}`,
        });
      }
    }

    if (this.embedding && !this.isAborted(source.id)) {
      await this.enqueue(source.id, 'embed_source', null, 3);
      this.kick();
    }
    this.refreshCoverage(source.id, { force: true });
    this.emitProgress({
      type: 'source',
      sourceId: source.id,
      status: 'ready',
      detail: `url docs ok=${okCount}/${enriched.length} unchanged=${unchanged}`,
    });
  }

  /**
   * 解析源凭证；配置了 authRef 时 **fail-closed**（解析失败则本轮不抓，不降级匿名）。
   *
   * @returns 凭证或 null（仅当源未配置 authRef）
   * @throws authRef 配置了但无法解析时抛错，由调用方中止本轮
   */
  private async resolveCred(source: KnowledgeSource): Promise<ResolvedCredential | null> {
    if (!source.authRef) return null;
    if (!this.credentials) {
      throw new Error(
        `source ${source.id} has authRef "${source.authRef}" but CredentialStore is not configured`,
      );
    }
    const resolved = await this.credentials.resolve(source.authRef, {
      kind: 'knowledge_source',
      id: source.id,
    });
    if (!resolved) {
      throw new Error(
        `credential "${source.authRef}" unavailable (missing secret, expired, or not found)`,
      );
    }
    return resolved;
  }

  /**
   * 将 VirtualDocument 写入索引（外源 / 规范化后文本）
   *
   * @returns 是否成功写入
   */
  async indexVirtualDoc(
    sourceId: string,
    doc: VirtualDocument,
    authRef?: string | null,
  ): Promise<boolean> {
    if (!doc.content?.trim()) {
      this.index.markFileSkipped(sourceId, doc.path, 'empty_content');
      return false;
    }
    // 逻辑键可能无扩展名（connector id / URL path）：按 MIME → 扩展名 → 内容形态回退
    let adapter = this.adapters.match(doc.path, doc.contentType);
    if (!adapter) {
      if (looksLikeHtml(doc.content, doc.contentType)) adapter = htmlAdapter;
      else if (/^#{1,6}\s|\n\n/.test(doc.content)) adapter = markdownAdapter;
      else adapter = textAdapter;
    }
    const contentHash = hashContent(doc.content);
    if (this.index.isFresh(sourceId, doc.path, contentHash)) {
      return true;
    }
    try {
      const chunks = await this.chunkTextInWorker(doc.content, doc.path, undefined, adapter.id);
      let identityKey: string;
      if (doc.externalUrl) {
        identityKey = urlIdentityKey(doc.externalUrl, authRef);
      } else {
        try {
          identityKey = `path:${normalizePathLexical(doc.path)}`;
        } catch {
          identityKey = `path:${doc.path.replace(/\\/g, '/')}`;
        }
      }
      await this.index.upsertFile({
        sourceId,
        path: doc.path,
        contentHash,
        size: doc.size,
        mtime: Math.floor(Date.now() / 1000),
        adapterId: adapter.id,
        chunks,
        identityKey,
        externalUrl: doc.externalUrl,
        etag: doc.etag,
        lastModified: doc.lastModified,
      });
      return true;
    } catch (err) {
      this.index.markFileError(
        sourceId,
        doc.path,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  /**
   * 单文件急索（P0 快车道；同步完成 parse，不 await 全库）
   */
  async ingestFileNow(sourceId: string, filePath: string): Promise<boolean> {
    const ok = await this.parseOne(sourceId, filePath);
    this.refreshCoverage(sourceId);
    return ok;
  }

  /**
   * 重做指定文件：强制重新 解析 → 分块 → 向量
   *
   * - 路径必须归属本源（防越权读盘）；外源逻辑键走 fetch_doc 重取
   * - 失效 contentHash（忽略 isFresh），旧 chunks 保留到 upsert 成功
   * - **源处于中止态时自动 resume**：显式重做 = 意图要跑活，不允许静默丢弃
   * - 目录等非文件：直接清脏行，不假装入队
   * - 完成后走既有 embed 链路
   *
   * @param sourceId - 源 id
   * @param paths - 文件路径列表
   * @returns queued=新入队；alreadyActive=已在队列/执行；cleanedNonFiles=清掉的目录脏行；rejected=越权/不属本源
   */
  async reprocessFiles(
    sourceId: string,
    paths: string[],
  ): Promise<{
    queued: number;
    alreadyActive: number;
    cleanedNonFiles: number;
    resumed: boolean;
    rejected: number;
  }> {
    if (!paths.length) {
      return { queued: 0, alreadyActive: 0, cleanedNonFiles: 0, resumed: false, rejected: 0 };
    }
    const source = this.sources.get(sourceId);
    if (!source) {
      return { queued: 0, alreadyActive: 0, cleanedNonFiles: 0, resumed: false, rejected: paths.length };
    }
    let resumed = false;
    if (this.isAborted(sourceId)) {
      this.beginAbortEpoch(sourceId);
      resumed = true;
    }
    let queued = 0;
    let alreadyActive = 0;
    let cleanedNonFiles = 0;
    let rejected = 0;
    const isRemote = source.kind === 'url' || source.kind === 'connector';
    for (const p of paths) {
      if (!this.sourceOwnsPath(source, p)) {
        rejected += 1;
        continue;
      }
      if (isRemote) {
        // 外源：path 是逻辑键，重做 = 重新 fetch + 索引（不读本地盘）
        this.index.invalidateFileForReparse(sourceId, p);
        if (await this.enqueue(sourceId, 'fetch_doc', p, 1)) {
          queued += 1;
        } else if (this.hasActiveParseJob(sourceId, p)) {
          alreadyActive += 1;
        }
        continue;
      }
      // 目录/设备节点：清脏行即可，没有「解析」可跑
      try {
        const st = statSync(p);
        if (!st.isFile()) {
          this.index.removeFile(sourceId, p);
          cleanedNonFiles += 1;
          continue;
        }
      } catch {
        // 路径不存在：仍按文件流程，让 parse 自清理
      }
      // 总是失效 hash：即使已在队列，跑起来也不能 isFresh 跳过
      this.index.invalidateFileForReparse(sourceId, p);
      if (await this.enqueue(sourceId, 'parse_file', p, 1)) {
        queued += 1;
      } else if (this.hasActiveParseJob(sourceId, p)) {
        alreadyActive += 1;
      }
    }
    this.kick();
    return { queued, alreadyActive, cleanedNonFiles, resumed, rejected };
  }

  /** 路径上是否已有 queued/running 的 parse/fetch 任务 */
  private hasActiveParseJob(sourceId: string, path: string): boolean {
    return this.jobQueue.hasActivePathJob(sourceId, path);
  }

  /**
   * 路径级任务/文件状态（UI 跟踪重做完成）
   *
   * @param sourceId - 源 id
   * @param paths - 路径列表
   */
  jobStateForPaths(
    sourceId: string,
    paths: string[],
  ): Array<{
    path: string;
    jobsActive: number;
    fileStatus: string | null;
    chunkCount: number;
    error: string | null;
    exists: boolean;
  }> {
    return paths.map((p) => {
      const jobs = this.sources.database.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM knowledge_jobs
           WHERE source_id = ? AND path = ? AND status IN ('queued','running')`,
        )
        .get(sourceId, p) as { n: number };
      const f = this.index.getFile(sourceId, p);
      let exists = false;
      try {
        exists = statSync(p).isFile();
      } catch {
        exists = false;
      }
      return {
        path: p,
        jobsActive: Number(jobs?.n ?? 0),
        fileStatus: f?.status ?? null,
        chunkCount: f?.chunkCount ?? 0,
        error: f?.error ?? null,
        exists,
      };
    });
  }

  /**
   * 按筛选批量重做（当前列表的 status/ext/q 条件）
   *
   * @param sourceId - 源 id
   * @param opts - 与文件列表筛选一致
   * @returns 入队条数
   */
  async reprocessByFilter(
    sourceId: string,
    opts?: { status?: 'indexed' | 'skipped' | 'error' | 'all'; ext?: string; q?: string },
  ): Promise<{
    queued: number;
    alreadyActive: number;
    cleanedNonFiles: number;
    resumed: boolean;
    rejected: number;
  }> {
    const paths = this.index.listFilePathsFiltered(sourceId, opts);
    return this.reprocessFiles(sourceId, paths);
  }

  /**
   * 处理 fs 变更（debounce 后入队）
   */
  handleFsChange(sourceId: string, filePath: string, event: 'change' | 'rename'): void {
    if (this.disposed) return;
    const debounceMs =
      this.watchDebounceMs.get(sourceId) ??
      this.sources.get(sourceId)?.sync.debounceMs ??
      this.debounceMs;
    const key = `${sourceId}:${filePath}`;
    const prev = this.debounceTimers.get(key);
    if (prev) clearTimeout(prev);
    this.debounceTimers.set(
      key,
      setTimeout(() => {
        this.debounceTimers.delete(key);
        // 统一先 stat：目录误报 change 时不得 parse 成 no_adapter
        void stat(filePath)
          .then(async (st) => {
            if (st.isFile()) {
              const inserted = await this.enqueue(sourceId, 'parse_file', filePath, 1);
              // 同文件已有 parse 在途：入队去重会丢弃本次变更，记待终态后补跑
              if (!inserted && this.jobQueue.hasActivePathJob(sourceId, filePath)) {
                this.markReparsePending(sourceId, filePath);
              }
            } else if (event === 'rename' || !st.isDirectory()) {
              await this.enqueue(sourceId, 'drop_file', filePath, 1);
            } else {
              this.index.removeFile(sourceId, filePath);
            }
            this.requestGapScan(sourceId);
            this.kick();
          })
          .catch(() => {
            void this.enqueue(sourceId, 'drop_file', filePath, 1)
              .then(() => {
                this.requestGapScan(sourceId);
                this.kick();
              })
              .catch(() => undefined);
          });
      }, debounceMs),
    );
  }

  private reparseKey(sourceId: string, filePath: string): string {
    return `${sourceId}:${filePath}`;
  }

  private markReparsePending(sourceId: string, filePath: string): void {
    if (this.disposed || this.isAborted(sourceId)) return;
    this.pendingReparse.add(this.reparseKey(sourceId, filePath));
  }

  private clearPendingReparseForSource(sourceId: string): void {
    const prefix = `${sourceId}:`;
    for (const key of this.pendingReparse) {
      if (key.startsWith(prefix)) this.pendingReparse.delete(key);
    }
  }

  /**
   * 当前 parse 任务终态后补跑被去重丢弃的 watch 变更。
   * 必须在 job 标 done/failed 之后调用，否则 enqueue 仍会把它当成 active 自去重。
   */
  private flushPendingReparse(sourceId: string, filePath: string | null): void {
    if (!filePath) return;
    const key = this.reparseKey(sourceId, filePath);
    if (!this.pendingReparse.has(key)) return;
    this.pendingReparse.delete(key);
    if (this.disposed || this.isAborted(sourceId)) return;
    void this.enqueue(sourceId, 'parse_file', filePath, 1)
      .then((ok) => {
        if (!ok && this.jobQueue.hasActivePathJob(sourceId, filePath)) {
          this.pendingReparse.add(key);
        }
        this.kick();
      })
      .catch(() => undefined);
  }

  /**
   * 启动目录 watch（幂等）
   */
  startWatch(sourceId: string): void {
    const source = this.sources.get(sourceId);
    if (!source || source.sync.strategy !== 'watch' || source.sync.enabled === false) return;
    if (this.watchers.has(sourceId)) return;
    if (source.kind !== 'directory' && source.kind !== 'workspace') return;

    try {
      const watcher = watch(source.location, { recursive: true }, (event, filename) => {
        if (!filename) return;
        const abs = join(source.location, filename.toString().split(sep).join(sep));
        if (this.shouldSkipFile(abs)) return;
        this.handleFsChange(sourceId, abs, event === 'rename' ? 'rename' : 'change');
      });
      this.watchers.set(sourceId, watcher);
      this.watchDebounceMs.set(sourceId, source.sync.debounceMs ?? this.debounceMs);
    } catch (err) {
      this.emitProgress({
        type: 'error',
        sourceId,
        status: 'watch_failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  stopWatch(sourceId: string): void {
    const w = this.watchers.get(sourceId);
    if (w) {
      w.close();
      this.watchers.delete(sourceId);
    }
    for (const [key, t] of this.debounceTimers) {
      if (key.startsWith(`${sourceId}:`)) {
        clearTimeout(t);
        this.debounceTimers.delete(key);
      }
    }
    this.clearPendingReparseForSource(sourceId);
    this.watchDebounceMs.delete(sourceId);
  }

  /**
   * 等待队列排空（测试/管理）
   */
  async idle(timeoutMs = 30_000): Promise<void> {
    const start = Date.now();
    while (this.runningParse > 0 || this.runningEmbed > 0 || this.hasQueuedJobs()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('knowledge ingest idle timeout');
      }
      this.kick();
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopPolling();
    this.stopReconciler();
    if (this.gapScanTimer) {
      clearTimeout(this.gapScanTimer);
      this.gapScanTimer = null;
    }
    this.gapScanUrgent.clear();
    this.pendingReparse.clear();
    this.watchDebounceMs.clear();
    // 停机 ≠ 用户中止：只打断本进程信号，绝不落库 aborted（否则重启后所有源永久停摆）。
    // 在跑任务保留 running，下次启动由 reclaimOrphanRunningJobs 回收为 queued 续跑。
    for (const s of this.sources.list()) this.jobControl.abortInMemory(s.id);
    for (const id of this.jobControl.listAbortedSourceIds()) this.jobControl.abortInMemory(id);
    for (const id of this.watchers.keys()) this.stopWatch(id);
  }

  /**
   * 手动中止索引任务（业务完整：停收 + 清队 + 打断在跑）
   *
   * @param opts.sourceId - 仅中止该源；省略则全部源
   * @returns 取消统计
   */
  abortJobs(opts?: { sourceId?: string }): {
    cancelledQueued: number;
    abortedRunning: number;
    runningJobs: number;
  } {
    const sid = opts?.sourceId?.trim();
    const ids = sid
      ? [sid]
      : [
          ...this.jobControl.listAbortedSourceIds(),
          ...this.sources.list().map((s) => s.id),
        ];
    const unique = [...new Set(ids)];
    let cancelledQueued = 0;
    let abortedRunning = 0;

    for (const id of unique) {
      // 1) DB 落中止态（跨重启）+ 打断本进程信号
      this.clearPendingReparseForSource(id);
      const newly = this.jobControl.markAborted(id);
      if (newly) abortedRunning += 1;

      // 2) 清空 queued → cancelled（共享 File 的 parse 不杀：仍被领用则保留）
      const res = this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'cancelled', last_error = 'aborted', updated_at = ?
           WHERE source_id = ? AND status = 'queued'
             AND (
               file_id IS NULL
               OR kind IN ('walk_source', 'embed_source')
               OR NOT EXISTS (
                 SELECT 1 FROM knowledge_memberships m
                 WHERE m.file_id = knowledge_jobs.file_id AND m.source_id != ?
               )
             )`,
        )
        .run(Date.now(), id, id);
      cancelledQueued += Number(res.changes ?? 0);
    }

    // 3) 看门狗不要再把 aborted running 收回 queued（限定本次涉及的源）
    if (sid) {
      this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'cancelled', last_error = 'aborted', updated_at = ?
           WHERE source_id = ? AND status = 'running' AND last_error = 'aborted'`,
        )
        .run(Date.now(), sid);
    } else {
      this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'cancelled', last_error = 'aborted', updated_at = ?
           WHERE status = 'running' AND last_error = 'aborted'`,
        )
        .run(Date.now());
    }

    const runningRow = this.sources.database.raw
      .prepare(
        sid
          ? `SELECT COUNT(*) AS n FROM knowledge_jobs WHERE source_id = ? AND status = 'running'`
          : `SELECT COUNT(*) AS n FROM knowledge_jobs WHERE status = 'running'`,
      )
      .get(...(sid ? [sid] : [])) as { n: number };
    const runningJobs = Number(runningRow?.n ?? 0);

    this.emitProgress({
      type: 'source',
      sourceId: sid ?? '*',
      status: 'aborted',
      detail: `cancelledQueued=${cancelledQueued} runningTail=${runningJobs}`,
    });
    return { cancelledQueued, abortedRunning, runningJobs };
  }

  /**
   * 恢复/继续索引（相对「重建」更轻）
   *
   * - 清除该源中止态
   * - 把 cancelled 任务放回 queued
   * - 若仍缺向量则排队 embed
   * - 不重新 walk 全量；需要全量对齐请 reindex
   *
   * @param opts.sourceId - 仅恢复该源；省略则全部源
   * @returns 恢复统计
   */
  resumeJobs(opts?: { sourceId?: string }): {
    restoredCancelled: number;
    embedQueued: number;
  } {
    const sid = opts?.sourceId?.trim();
    const ids = sid
      ? [sid]
      : [
          ...new Set([
            ...this.jobControl.listAbortedSourceIds(),
            ...this.sources.list().map((s) => s.id),
          ]),
        ];

    let restoredCancelled = 0;
    let embedQueued = 0;
    for (const id of ids) {
      // 1) 清除中止态（DB + 新纪元信号）
      this.beginAbortEpoch(id);

      // 2) cancelled → queued（用户中止时被杀的活）
      const res = this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'queued', last_error = NULL, updated_at = ?
           WHERE source_id = ? AND status = 'cancelled' AND (last_error IS NULL OR last_error = 'aborted')`,
        )
        .run(Date.now(), id);
      restoredCancelled += Number(res.changes ?? 0);

      // 3) 仍缺向量则确保 embed 在队
      if (this.embedding) {
        const missing = this.index.listChunksMissingEmbedding(id, 1).length > 0;
        const active = this.countActiveJobs(id);
        if (missing && active.embed === 0) {
          this.ensureEmbedJob(id);
          embedQueued += 1;
        }
      }
    }

    this.kick();
    this.emitProgress({
      type: 'source',
      sourceId: sid ?? '*',
      status: 'resumed',
      detail: `restoredCancelled=${restoredCancelled} embedQueued=${embedQueued}`,
    });
    return { restoredCancelled, embedQueued };
  }

  /** 开启新的未中止纪元（resume / supersede 后用；清 DB 中止态） */
  private beginAbortEpoch(sourceId: string): void {
    this.jobControl.beginEpoch(sourceId);
  }

  /**
   * 重建前作废本源未完成任务（supersede）
   *
   * - queued → cancelled（superseded_by_reindex）
   * - running 打断（worker/循环退出）
   * - 随后 beginAbortEpoch，本轮重建可继续写
   */
  private supersedeSourceWork(sourceId: string): void {
    this.sources.database.raw
      .prepare(
        `UPDATE knowledge_jobs SET status = 'cancelled', last_error = 'superseded_by_reindex', updated_at = ?
         WHERE source_id = ? AND status = 'queued'`,
      )
      .run(Date.now(), sourceId);

    // 打断在跑 parse/embed；再开新纪元（清中止态），避免 walk 自己被 abort 卡死
    this.jobControl.markAborted(sourceId);
    this.beginAbortEpoch(sourceId);

    this.emitProgress({
      type: 'source',
      sourceId,
      status: 'superseded',
      detail: 'reindex will resync from disk',
    });
  }

  private async ensureParseCoverage(sourceId: string): Promise<number> {
    const source = this.sources.get(sourceId);
    if (!source || source.status === 'removed' || source.status === 'disabled') return 0;
    if (source.kind !== 'directory' && source.kind !== 'workspace') return 0;
    if (this.isAborted(sourceId)) return 0;
    // 仅跳过「全量 walk 在途」：individual parse_file 排队 **不得** 挡住缺口补扫。
    // 否则 watch 漏事件后，当前批次 parse 会一直占着门闩，排空才一次入队数百文件（84 → 726）。
    // 不用 sourceLocks：与 reconcile 同轮 fire-and-forget ingestSource 竞态，会误伤补扫。
    if (this.countQueuedKinds(['walk_source'], sourceId) > 0) return 0;

    let found: DiscoverResult;
    try {
      found = await this.localFetcher.discover(source);
    } catch {
      // 吞掉根不可达（location_unreachable）与其它 discover 失败：本函数只补 parse 缺口，
      // 失败上报是 ingestSource 的职责（源级 error + 进度事件），这里重复报会刷屏。
      return 0;
    }
    const byPath = new Map(
      this.index.listFiles(sourceId).map((f) => [f.path.replace(/\\/g, '/'), f]),
    );
    let added = 0;
    let retriedSkipped = 0;
    let retriedIncomplete = 0;
    let changedFiles = 0;
    for (const f of found.docs) {
      const logical = f.path.replace(/\\/g, '/');
      const existing = byPath.get(logical);
      // 已索引但磁盘 size/mtime 变了：watch 漏事件/事件被去重时的收敛保障
      const changed =
        existing?.status === 'indexed' &&
        f.size != null &&
        f.mtime != null &&
        (existing.size !== f.size || existing.mtime !== f.mtime);
      // 缺文件必补；indexing=半写入/崩溃残留必补；已索引但内容变更必补；
      // skipped 且原因可重试时补
      const need =
        !existing ||
        existing.status === 'indexing' ||
        changed ||
        (existing.status === 'skipped' &&
          isRetryableSkipReason(existing.error ?? null, existing.size, this.fileLimits));
      if (!need) continue;
      if (await this.enqueue(sourceId, 'parse_file', f.path, 2)) {
        added += 1;
        if (!existing) continue;
        if (existing.status === 'indexing') retriedIncomplete += 1;
        else if (changed) changedFiles += 1;
        else retriedSkipped += 1;
      } else if (changed && this.jobQueue.hasActivePathJob(sourceId, f.path)) {
        // 变更被在途 parse 挡下：终态后补跑，避免补扫这一轮白等 60s
        this.markReparsePending(sourceId, f.path);
      }
    }
    if (added > 0) {
      this.emitProgress({
        type: 'source',
        sourceId,
        status: 'parse_gap_found',
        detail: `missing_files=${added - retriedSkipped - retriedIncomplete - changedFiles} retry_skipped=${retriedSkipped} retry_indexing=${retriedIncomplete} changed=${changedFiles}`,
      });
      this.kick();
    }
    return added;
  }

  /** watch 突发/目录事件后：尽快做一次缺口补扫（默认 3s，不等 60s 节流） */
  private requestGapScan(sourceId: string, delayMs = 3_000): void {
    if (this.disposed || this.isAborted(sourceId)) return;
    this.gapScanUrgent.add(sourceId);
    if (this.gapScanTimer) return;
    this.gapScanTimer = setTimeout(() => {
      this.gapScanTimer = null;
      const ids = [...this.gapScanUrgent];
      this.gapScanUrgent.clear();
      for (const id of ids) {
        this.lastParseGapScanAt.set(id, Date.now());
        void this.ensureParseCoverage(id).catch(() => undefined);
      }
    }, delayMs);
    this.gapScanTimer.unref?.();
  }

  /**
   * 磁盘↔索引对齐：删掉已不存在的文件（含 chunks/embeddings）
   *
   * 目录源用一次 discover walk 得 keep 集（快）；失败退回并行 stat。
   * embed 前调用，避免给已移出文件的残 chunks 上向量。
   *
   * @param sourceId - 知识源 id
   * @returns 删除的文件数
   */
  async pruneMissingOnDisk(sourceId: string): Promise<number> {
    const source = this.sources.get(sourceId);
    if (!source || source.kind === 'url' || source.kind === 'connector') return 0;

    let removed = 0;
    if (source.kind === 'directory' || source.kind === 'workspace') {
      try {
        const found = await this.localFetcher.discover(source);
        if (!found.complete) {
          // walk 不完整：退回逐文件 stat，禁止用残缺 keep 清库
          removed = await this.pruneByStatScan(sourceId);
        } else {
          const keep = new Set(found.docs.map((f) => f.path));
          // walk 完整：即使空目录也可清空（与逐文件 stat 语义一致）
          removed = await this.index.pruneMissingAsync(sourceId, keep, { allowEmptyKeep: true });
        }
      } catch (err) {
        // 根不可达 ≠ walk 残缺：逐文件 stat 会把每个已索引文件判成「已删除」并清空整源索引
        // （盘掉线一次 = 白丢索引 + 全量重解析）。保持索引与 error 状态，等根恢复后重新对账。
        if ((err as { code?: string }).code === 'location_unreachable') return 0;
        removed = await this.pruneByStatScan(sourceId);
      }
    } else {
      removed = await this.pruneByStatScan(sourceId);
    }

    if (removed > 0) {
      this.emitProgress({
        type: 'source',
        sourceId,
        status: 'pruned_missing',
        detail: `removed_files=${removed}`,
      });
      this.refreshCoverage(sourceId, { force: true });
    }
    return removed;
  }

  /** 逐文件 stat（file 源 / walk 失败回退）；限流 + 单文件 removeFile（勿对每个 gone 做 removePathTree LIKE） */
  private async pruneByStatScan(sourceId: string, concurrency = 4): Promise<number> {
    const files = this.index.listFiles(sourceId);
    let removed = 0;
    let i = 0;
    const worker = async () => {
      for (;;) {
        if (this.isAborted(sourceId)) return;
        const idx = i++;
        if (idx >= files.length) return;
        const f = files[idx];
        let exists = true;
        try {
          const st = await stat(f.path);
          exists = st.isFile();
        } catch {
          exists = false;
        }
        if (!exists) {
          await this.index.removeFileAsync(sourceId, f.path);
          removed += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, files.length || 1) }, () => worker()));
    return removed;
  }

  private abortSignalFor(sourceId: string): AbortSignal {
    return this.jobControl.signalFor(sourceId);
  }

  private isAborted(sourceId: string): boolean {
    return this.jobControl.isAborted(sourceId);
  }

  /**
   * 中止/继续 控制面读数（互斥按钮用）
   *
   * @param sourceId - 源 id
   * @returns 队列计数 + 是否已中止 + 是否仍缺向量
   */
  jobControlState(sourceId: string): KnowledgeJobControlState {
    return readJobControlState(this.sources.database, this.index, sourceId, {
      embeddingEnabled: Boolean(this.embedding),
    });
  }

  /**
   * 任务对账（看门狗）— 不依赖单次 ensureEmbedJob
   *
   * 解决「续跑被去重吞掉 / 进程中断 / 状态卡 partial」等静默停摆：
   * 1. 回收超时 running（崩溃/挂死孤儿）
   * 2. 有缺向量且无 active embed → 自动排队
   * 3. 无队列、无缺口 → 刷 coverage/status
   */
  startReconciler(intervalMs = 15_000): void {
    if (this.reconcileTimer || this.disposed) return;
    this.reconcileTimer = setInterval(() => {
      void this.reconcileJobs().catch((err) => {
        this.emitProgress({
          type: 'error',
          sourceId: '*',
          status: 'reconcile_failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }, intervalMs);
    this.reconcileTimer.unref?.();
  }

  stopReconciler(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  /** 对账入口（也可手工调用） */
  async reconcileJobs(): Promise<void> {
    if (this.disposed) return;
    // stale 阈值必须 **大于** 硬超时，否则合法的长 parse 会被收回后双跑
    this.reclaimStaleRunningJobs(this.fileLimits.maxParseTimeoutMs + 60_000);
    // path: 与 win:/unix: 身份分裂的零认领残留
    this.index.purgeOrphanPathIdentityFiles();
    // 目录脏行等历史误入项（轻量；非每轮全表）
    this.cleanupNonFileIndexRows();
    // 终态 job 定期清理，防表无限增长
    this.cleanupTerminalJobs();
    // 存量 FTS 后台补齐（分批让出事件循环；构造期禁止同步 rebuild）
    void this.index.ensureFtsBackfill();
    // 存量向量回填：小批量 + 让出事件循环，禁止 2000 条同步写（会堵死 abort）
    await this.index.backfillVecFromEmbeddings(25);
    for (const s of this.sources.list()) {
      if (s.status === 'removed' || s.status === 'disabled') continue;
      if (this.isAborted(s.id)) continue;
      const active = this.countActiveJobs(s.id);
      // discovering 卡死（注册 kick 失败 / file 源 walk 中断）：无任务则 re-kick，不 supersede
      if (
        active.total === 0 &&
        (s.status === 'pending' || s.status === 'discovering') &&
        (s.kind === 'file' || s.kind === 'directory' || s.kind === 'workspace')
      ) {
        await this.ingestSource(s.id, { fromQueue: true }).catch(() => undefined);
      }
      // 稳定态收尾（auto-describe 等）——纯关键词部署同样要触发
      // 先看 active，再 gap；避免刚入队的 gap job 挡住 settled
      if (active.total === 0) {
        this.refreshCoverage(s.id, { force: true });
        try {
          this.onSourceSettled?.(s.id);
        } catch {
          /* ignore settle hook errors */
        }
      } else {
        this.flushCoverageDirty(s.id);
      }
      // watch 漏事件 / skip 可重试时补齐 parse（与是否配置 embedding 无关）
      // urgent（watch 突发）不走 60s 节流；否则批量拷贝后要等一整轮才补
      const lastGap = this.lastParseGapScanAt.get(s.id) ?? 0;
      const gapDue = this.gapScanUrgent.has(s.id) || Date.now() - lastGap > 60_000;
      if (gapDue) {
        this.lastParseGapScanAt.set(s.id, Date.now());
        this.gapScanUrgent.delete(s.id);
        await this.ensureParseCoverage(s.id);
        // drop_file 在途时勿再 prune：双路径会同时删同一棵子树，放大写压力
        const dropsInFlight =
          this.countQueuedKinds(['drop_file'], s.id) > 0 || this.hasRunningKind(s.id, 'drop_file');
        if (!dropsInFlight) {
          await this.pruneMissingOnDisk(s.id);
        }
      }
      const missingEmbed = this.embedding
        ? this.index.hasChunksMissingEmbedding(s.id)
        : false;
      if (this.embedding && missingEmbed && active.embed === 0) {
        this.ensureEmbedJob(s.id);
      }
    }
    this.kick();
  }

  /** 终态 job 清理（done/failed/cancelled 超过保留期） */
  private cleanupTerminalJobs(retainMs = 24 * 60 * 60_000): void {
    this.jobQueue.cleanupTerminal(retainMs);
  }

  /** running 超时（无 heartbeat）→ 收回 queued；多次失败的直接标 failed，防毒文件死循环 */
  private reclaimStaleRunningJobs(staleMs: number): void {
    this.jobQueue.reclaimStaleRunning(staleMs);
  }

  private countActiveJobs(sourceId: string): { total: number; embed: number } {
    return this.jobQueue.countActiveJobs(sourceId);
  }

  private hasRunningKind(sourceId: string, kind: JobKind): boolean {
    const row = this.sources.database.raw
      .prepare(
        `SELECT 1 AS ok FROM knowledge_jobs
         WHERE source_id = ? AND kind = ? AND status = 'running' LIMIT 1`,
      )
      .get(sourceId, kind) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  /**
   * 启动 poll 调度（幂等）；仅处理 sync.strategy=poll 且 enabled 的源
   */
  startPolling(): void {
    if (this.pollTimer || this.disposed) return;
    this.pollTimer = setInterval(() => {
      void this.pollDueSources().catch((err) => {
        this.emitProgress({
          type: 'error',
          sourceId: '*',
          status: 'poll_tick_failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.pollTickMs);
    // 不阻止进程退出
    this.pollTimer.unref?.();
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * 扫描到期 poll 源并入队刷新（内容未变由 content-hash / 304 短路）
   *
   * @returns 本轮实际触发的 sourceId 列表
   */
  async pollDueSources(): Promise<string[]> {
    if (this.disposed) return [];
    const now = Date.now();
    const due = this.sources
      .list()
      .filter((s) => {
        if (s.status === 'removed' || s.status === 'disabled') return false;
        if (s.sync.enabled === false) return false;
        if (s.sync.strategy !== 'poll') return false;
        const interval = s.sync.intervalMs ?? this.pollMinIntervalMs;
        const last = s.lastPolledAt ?? 0;
        return now - last >= Math.max(interval, this.pollMinIntervalMs);
      })
      .slice(0, this.maxPollPerTick);

    const triggered: string[] = [];
    for (const source of due) {
      triggered.push(source.id);
      this.sources.update(source.id, { lastPolledAt: now });
      this.emitProgress({
        type: 'source',
        sourceId: source.id,
        status: 'poll_due',
        detail: source.sync.intervalMs?.toString(),
      });
      // 异步入队，不阻塞 tick；增量：有 active 则跳过，禁止 supersede 打断
      void this.ingestSource(source.id, { incremental: true }).catch((err) => {
        this.emitProgress({
          type: 'error',
          sourceId: source.id,
          status: 'poll_failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return triggered;
  }

  // ── 内部 ──

  private hasQueuedJobs(): boolean {
    return this.jobQueue.hasQueuedJobs();
  }

  /**
   * 入队（同步调度用；失败不抛——DB 已关/中止时静默丢弃）。
   * 需要计数的路径请 `await enqueueStrict`。
   */
  private enqueue(
    sourceId: string,
    kind: IngestJobKind,
    path: string | null,
    priority: number,
    fileIdHint?: string | null,
  ): Promise<boolean> {
    return this.enqueueStrict(sourceId, kind, path, priority, fileIdHint).catch(() => false);
  }

  /** 入队并绑定真实 file_id（JobQueue 去重 / purge 清 job / abort 共享 File 守卫）。
   *
   * 共享 File：同 file_id 已有 parse 在途时只补 Membership，禁止双 parse。
   */
  private async enqueueStrict(
    sourceId: string,
    kind: IngestJobKind,
    path: string | null,
    priority: number,
    fileIdHint?: string | null,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const fileId = fileIdHint ?? (await this.resolveJobFileId(sourceId, kind, path));
    if (fileId && (kind === 'parse_file' || kind === 'fetch_doc')) {
      // 共享 File 已有在途 parse：补认领后跳过，避免双写
      const busy = this.sources.database.raw
        .prepare(
          `SELECT id FROM knowledge_jobs
           WHERE file_id = ? AND kind IN ('parse_file','fetch_doc') AND status IN ('queued','running')
           LIMIT 1`,
        )
        .get(fileId) as { id?: string } | undefined;
      if (busy?.id && path) {
        this.index.attachMembership(sourceId, fileId, path);
        return false;
      }
    }
    const ok = this.jobQueue.enqueue(sourceId, kind, path, priority, fileId);
    if (ok && this.diskWatermarkAlert) {
      void this.warnDiskWatermark(sourceId);
    }
    return ok;
  }

  /** parse/fetch 成功后回填 job.file_id（新建 File 的首条 job 入队时尚无 id） */
  private bindJobFileId(job: JobRow): void {
    if (job.file_id || !job.path) return;
    const rec = this.index.getFile(job.source_id, job.path);
    if (!rec?.id) return;
    this.sources.database.raw
      .prepare(`UPDATE knowledge_jobs SET file_id = ? WHERE id = ? AND file_id IS NULL`)
      .run(rec.id, job.id);
    job.file_id = rec.id;
  }

  /** job 绑定 file_id：membership → identity；本地文件可 identify */
  private async resolveJobFileId(
    sourceId: string,
    kind: IngestJobKind,
    path: string | null,
  ): Promise<string | null> {
    if (!path) return null;
    if (kind !== 'parse_file' && kind !== 'fetch_doc' && kind !== 'drop_file') return null;
    const logical = path.replace(/\\/g, '/');
    const existing = this.index.getFile(sourceId, logical);
    if (existing?.id) return existing.id;
    try {
      const ident = await identifyLocalFile(path);
      return this.index.findFileIdByIdentity(ident.key);
    } catch {
      return null;
    }
  }

  private kick(): void {
    if (this.disposed) return;
    if (this.draining) {
      // 等待中的 drain 会再 kick；标记一次避免丢信号
      this.kickAgain = true;
      return;
    }
    this.draining = true;
    queueMicrotask(() => {
      this.draining = false;
      this.drain();
      if (this.kickAgain) {
        this.kickAgain = false;
        this.kick();
      }
    });
  }

  private drain(): void {
    if (this.disposed) return;
    for (;;) {
      if (this.disposed) return;
      const allowParse = this.runningParse < this.parseConcurrency;
      const allowEmbed = this.runningEmbed < this.embedConcurrency;
      if (!allowParse && !allowEmbed) return;

      const kinds: IngestJobKind[] = [];
      if (allowParse) kinds.push('parse_file', 'drop_file', 'walk_source', 'fetch_doc');
      // parse 优先（priority 2 < 3），但 **不得** 等全部 parse 结束才 embed：
      // 大库 parse 可能跑数小时，否则向量永远 0。embed 与 parse 并行，仅受 embed 槽限制。
      if (allowEmbed) kinds.push('embed_source');
      if (kinds.length === 0) {
        return;
      }

      const job = this.claimJob(kinds, (j) => this.acceptParseSlot(j));
      if (!job) {
        // 队列清空：合并刷新被 parse/drop 标脏的 coverage，避免每文件一次 COUNT
        this.flushCoverageDirty();
        return;
      }

      const isEmbed = job.kind === 'embed_source';
      const isDocParse = this.isDocParseJob(job);
      if (isEmbed) this.runningEmbed += 1;
      else {
        this.runningParse += 1;
        if (isDocParse) this.runningDocParse += 1;
      }

      void this.runJob(job)
        .catch((err) => {
          this.emitProgress({
            type: 'error',
            sourceId: job.source_id,
            path: job.path ?? undefined,
            status: 'job_failed',
            detail: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (isEmbed) this.runningEmbed -= 1;
          else {
            this.runningParse -= 1;
            if (isDocParse) this.runningDocParse -= 1;
          }
          this.kick();
        });
    }
  }

  /** 文档抽取单独限流：多份 PDF/Office 同时抽会打爆内存与 Engine */
  private isDocParseJob(job: JobRow): boolean {
    return job.kind === 'parse_file' && !!job.path && isDocumentPath(job.path);
  }

  private acceptParseSlot(job: JobRow): boolean {
    if (this.isDocParseJob(job)) {
      return this.runningDocParse < this.documentParseConcurrency;
    }
    return true;
  }

  private countQueuedKinds(kinds: IngestJobKind[], sourceId?: string): number {
    if (this.disposed) return 0;
    return this.jobQueue.countQueuedKinds(kinds, sourceId);
  }

  private claimJob(kinds: IngestJobKind[], accept?: (job: JobRow) => boolean): JobRow | null {
    return this.jobQueue.claimJob(kinds, accept);
  }

  private async runJob(job: JobRow): Promise<void> {
    const now = Date.now();
    // 收尾打断：保留 running，下次启动 reclaimOrphanRunningJobs 回收为 queued
    if (this.disposed) return;
    if (this.isAborted(job.source_id)) {
      this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'cancelled', last_error = 'aborted', updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(Date.now(), job.id);
      return;
    }
    try {
      // 归属闸门：任何会碰本地盘 / 外源逻辑键的 path 任务都必须属于本源
      if (job.path && (job.kind === 'parse_file' || job.kind === 'fetch_doc')) {
        const owner = this.sources.get(job.source_id);
        if (owner && !this.sourceOwnsPath(owner, job.path)) {
          throw new Error(`path not owned by source: ${job.path}`);
        }
      }
      if (job.kind === 'parse_file' && job.path) {
        // 单文件解析硬超时：大 xlsx/pdf 同步抽取会堵死事件循环；超时随体积放大
        let parseTimeoutMs = this.parseTimeoutMs;
        try {
          const st = await stat(job.path);
          if (st.isFile()) parseTimeoutMs = parseTimeoutForSize(st.size, this.fileLimits);
        } catch {
          // 路径已删时交给 parseOne 自清理
        }
        this.heartbeatJob(job.id);
        await this.withTimeout(
          (signal) => this.parseOne(job.source_id, job.path!, signal),
          parseTimeoutMs,
          `parse_timeout:${job.path}`,
          this.abortSignalFor(job.source_id),
        );
        this.bindJobFileId(job);
        if (this.isAborted(job.source_id)) {
          throw new Error('aborted');
        }
        this.markCoverageDirty(job.source_id);
        if (this.embedding) {
          await this.enqueue(job.source_id, 'embed_source', null, 3);
          this.kick();
        }
      } else if (job.kind === 'fetch_doc' && job.path) {
        this.heartbeatJob(job.id);
        await this.withTimeout(
          (signal) => this.fetchDocJob(job.source_id, job.path!, signal),
          this.parseTimeoutMs,
          `fetch_timeout:${job.path}`,
          this.abortSignalFor(job.source_id),
        );
        this.bindJobFileId(job);
        if (this.isAborted(job.source_id)) {
          throw new Error('aborted');
        }
        this.markCoverageDirty(job.source_id);
        if (this.embedding) {
          await this.enqueue(job.source_id, 'embed_source', null, 3);
          this.kick();
        }
      } else if (job.kind === 'drop_file' && job.path) {
        // 移出/删除：连同子树异步清（分批让出，禁止同步连环 DELETE 堵死 Engine）
        await this.index.removePathTreeAsync(job.source_id, job.path);
        this.markCoverageDirty(job.source_id);
      } else if (job.kind === 'walk_source') {
        await this.ingestSource(job.source_id, { fromQueue: true });
        if (this.isAborted(job.source_id)) {
          throw new Error('aborted');
        }
        // discover 失败时 ingestSource 已把源置 error 并上报；作业不得冒充 done
        // （源是 error、作业却 done = 两套口径打架）
        const afterWalk = this.sources.get(job.source_id);
        if (afterWalk?.status === 'error') {
          throw new Error(
            afterWalk.errors?.[afterWalk.errors.length - 1]?.message ?? 'discover_failed',
          );
        }
      } else if (job.kind === 'embed_source') {
        if (!this.embedding) {
          const stillMissing = this.index.listChunksMissingEmbedding(job.source_id, 1).length > 0;
          if (stillMissing) {
            // 禁止空跑标 done：迁移后缺向量却显示 queue=0
            throw new Error('embedding_provider_missing');
          }
          return;
        }
        await this.embedPending(job.source_id, 50, job.id);
        if (this.isAborted(job.source_id)) {
          throw new Error('aborted');
        }
      }
      // 收尾打断 ≠ 完成：不标 done，保留 running 待下次启动回收
      if (this.disposed) {
        throw new Error('interrupted_by_shutdown');
      }
      // 统一收尾闸门：任何 kind 中止后都不得标 done
      if (this.isAborted(job.source_id)) {
        throw new Error('aborted');
      }
      this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs SET status = 'done', updated_at = ? WHERE id = ?`,
        )
        .run(now, job.id);
      this.emitProgress({
        type: 'job',
        sourceId: job.source_id,
        path: job.path ?? undefined,
        status: 'done',
      });
      // 标 done 后再续跑：否则 enqueue 去重会把「自己」当成 active 而丢掉下一棒
      if (job.kind === 'parse_file' && job.path) {
        this.flushPendingReparse(job.source_id, job.path);
      }
      if (job.kind === 'embed_source' && !this.isAborted(job.source_id)) {
        this.ensureEmbedJob(job.source_id);
        this.refreshCoverage(job.source_id, { force: true });
      }
    } catch (err) {
      // 进程收尾打断：不写 failed/cancelled，保留 running 让下次启动 reclaim→queued
      if (this.disposed) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const aborted = message === 'aborted' || this.isAborted(job.source_id);
      // 归属拒绝不是「文件解析失败」，不得写入 knowledge_files
      const ownership = message.includes('not owned by source');
      if (job.kind === 'parse_file' && job.path && !aborted && !ownership) {
        this.index.markFileError(job.source_id, job.path, message);
      }
      this.sources.database.raw
        .prepare(
          `UPDATE knowledge_jobs
           SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(aborted ? 'cancelled' : 'failed', aborted ? 'aborted' : message, now, job.id);
      if (job.kind === 'embed_source' && !aborted) {
        this.ensureEmbedJob(job.source_id);
      }
      if (job.kind === 'parse_file' && job.path && !aborted) {
        this.flushPendingReparse(job.source_id, job.path);
      }
      throw err;
    }
  }

  /**
   * 带截止时间的可取消执行：超时会 abort signal，工作侧必须在副作用前检查。
   * 禁止再用 Promise.race 包不可取消的 Promise——那会在超时后留下僵尸写入。
   */
  private async withTimeout<T>(
    work: (signal: AbortSignal) => Promise<T>,
    ms: number,
    label: string,
    parent?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parent?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await work(controller.signal);
    } catch (err) {
      if (controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'aborted' || msg.includes('abort')) throw new Error(label);
        throw new Error(label);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * 外源单文档 job：按逻辑键 fetch + 索引
   */
  private async fetchDocJob(sourceId: string, path: string, signal?: AbortSignal): Promise<void> {
    const source = this.sources.get(sourceId);
    if (!source || source.status === 'removed') return;
    if (signal?.aborted) throw new Error('aborted');
    const cred = await this.resolveCred(source);
    const existing = this.index.getFile(sourceId, path);
    const ref = {
      path,
      externalUrl: existing?.externalUrl ?? source.location,
      etag: existing?.etag,
      lastModified: existing?.lastModified,
    };
    const fetcher =
      source.kind === 'url'
        ? this.urlFetcher
        : source.kind === 'connector'
          ? this.connectorFetcher
          : this.localFetcher;
    const doc = await fetcher.fetch(source, ref, cred);
    if (doc) await this.indexVirtualDoc(sourceId, doc, source.authRef);
  }

  private async parseOne(
    sourceId: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const source = this.sources.get(sourceId);
    // 防御深度：即使队列被污染，也不读源 root 外的本地文件
    if (source && !this.sourceOwnsPath(source, filePath)) {
      throw new Error(`path not owned by source: ${filePath}`);
    }
    if (signal?.aborted) throw new Error('aborted');
    if (this.shouldSkipFile(filePath)) {
      this.index.markFileSkipped(sourceId, filePath, 'ignored_path');
      return false;
    }

    // 先确认是普通文件：目录/设备节点不得进 knowledge_files（历史上曾误标 no_adapter）
    let st;
    try {
      st = await stat(filePath);
    } catch {
      this.index.removeFile(sourceId, filePath);
      return false;
    }
    if (!st.isFile()) {
      this.index.removeFile(sourceId, filePath);
      return false;
    }

    const adapter = this.adapters.match(filePath);
    if (!adapter) {
      // 文档优先 worker 抽取；注意进程内 port 仅作 worker 不可用时的回退
      if (isDocumentPath(filePath)) {
        return this.parseDocumentFile(sourceId, filePath, signal);
      }
      this.index.markFileSkipped(
        sourceId,
        filePath,
        'no_adapter',
        st.size,
        await this.identityKeyFor(filePath),
      );
      return false;
    }

    // Axure 导出 data.js/document.js：内容嗅探后 skip，避免误伤普通 data.js
    if (/\.(js|cjs|mjs)$/i.test(filePath)) {
      const head = await this.readFileHead(filePath, 256);
      if (head && looksLikeAxureExportJs(head)) {
        this.index.markFileSkipped(
          sourceId,
          filePath,
          'axure_export_sidecar',
          st.size,
          await this.identityKeyFor(filePath),
        );
        return false;
      }
    }

    const kind = classifyFileKind(filePath);
    const sizeDecision = decideBySize(st.size, kind, this.fileLimits);
    if (sizeDecision.action === 'skip') {
      this.index.markFileSkipped(
        sourceId,
        filePath,
        sizeDecision.reason,
        st.size,
        await this.identityKeyFor(filePath),
      );
      return false;
    }

    // 读盘 + hash + 切块 + FTS token 全在 worker（Service 事件循环只做写库）
    const maxTextChars = this.fileLimits.partial.maxTextChars;
    if (signal?.aborted) throw new Error('aborted');

    try {
      const { parseTextInWorker } = await import('./parse-text-in-worker.js');
      const parsed = await parseTextInWorker(filePath, {
        sizeDecision: sizeDecision.action === 'partial' ? 'partial' : 'ok',
        maxTextChars,
        timeoutMs: parseTimeoutForSize(st.size, this.fileLimits),
        signal,
      });
      if (this.index.isFresh(sourceId, filePath, parsed.contentHash)) {
        this.index.touchFileStat(sourceId, filePath, st.size, Math.floor(st.mtimeMs));
        return true;
      }
      if (signal?.aborted) throw new Error('aborted');
      const ident = await identifyLocalFile(filePath);
      await this.index.upsertFile(
        {
          sourceId,
          path: filePath,
          contentHash: parsed.contentHash,
          size: st.size,
          mtime: Math.floor(st.mtimeMs),
          adapterId: parsed.adapterId,
          chunks: parsed.chunks,
          identityKey: ident.key,
        },
        { signal },
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'aborted' || msg.startsWith('text_parse_timeout') || signal?.aborted) {
        throw err;
      }
      this.index.markFileError(
        sourceId,
        filePath,
        err instanceof Error ? err.message : String(err),
        st.size,
        await this.identityKeyFor(filePath),
      );
      return false;
    }
  }

  /**
   * PDF/Office：DocumentPort 抽取为 Markdown 后走 markdownAdapter 切块。
   * 新鲜度以原件字节 hash 为准。
   *
   * @param sourceId - 知识源 id
   * @param filePath - 本地文件路径
   * @returns 是否成功入索引
   */
  private async parseDocumentFile(
    sourceId: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw new Error('aborted');

    let st;
    try {
      st = await stat(filePath);
    } catch {
      this.index.removeFile(sourceId, filePath);
      return false;
    }
    if (!st.isFile()) return false;

    const kind = classifyFileKind(filePath);
    const sizeDecision = decideBySize(st.size, kind, this.fileLimits);
    if (sizeDecision.action === 'skip') {
      this.index.markFileSkipped(sourceId, filePath, sizeDecision.reason, st.size);
      return false;
    }

    try {
      // worker 抽取 + 流式 hash + 切块 + ftsToks：xlsx/pdf 不堵 Service 事件循环
      const extracted = await this.extractDocument(filePath, sourceId, st.size, signal);
      const contentHash = extracted.contentHash;
      if (this.index.isFresh(sourceId, filePath, contentHash)) {
        this.index.touchFileStat(sourceId, filePath, st.size, Math.floor(st.mtimeMs));
        return true;
      }
      const markdown = extracted.result.markdown?.trim();
      if (!markdown || extracted.chunks.length === 0) {
        this.index.markFileSkipped(sourceId, filePath, 'empty_content', st.size);
        return false;
      }
      if (signal?.aborted) throw new Error('aborted');
      const ident = await identifyLocalFile(filePath);
      await this.index.upsertFile(
        {
          sourceId,
          path: filePath,
          contentHash,
          size: st.size,
          mtime: Math.floor(st.mtimeMs),
          adapterId: `document:${extracted.result.backend}`,
          chunks: extracted.chunks,
          identityKey: ident.key,
        },
        { signal },
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 中止/超时不是「这个文件解析失败」，必须上抛让 job 标 failed，禁止静默 done
      if (msg === 'aborted' || msg.startsWith('parse_timeout') || signal?.aborted) {
        throw err;
      }
      if (isDocumentExtractError(err)) {
        // 结构化跳过（密码/老格式/超大等），不挡整库
        const identKey = await this.identityKeyFor(filePath);
        this.index.markFileSkipped(
          sourceId,
          filePath,
          err.code.toLowerCase(),
          st.size,
          identKey,
        );
        return false;
      }
      this.index.markFileError(
        sourceId,
        filePath,
        err instanceof Error ? err.message : String(err),
        st.size,
        await this.identityKeyFor(filePath),
      );
      return false;
    }
  }

  /** worker 抽取 + 流式 hash + 切块；注入 port 时（测试）由调用侧流式 hash */
  private async extractDocument(
    filePath: string,
    sourceId: string,
    fileSize = 0,
    extraSignal?: AbortSignal,
  ): Promise<{
    result: import('../capabilities/document/types.js').ExtractResult;
    chunks: KnowledgeChunkDraft[];
    contentHash: string;
  }> {
    const sourceSignal = this.abortSignalFor(sourceId);
    const controller = new AbortController();
    const abort = () => controller.abort();
    sourceSignal.addEventListener('abort', abort, { once: true });
    extraSignal?.addEventListener('abort', abort, { once: true });
    const signal = controller.signal;
    const timeoutMs = parseTimeoutForSize(fileSize, this.fileLimits);
    const extractOpts = {
      timeoutMs,
      // knowledge hardMax：软超限仍可 partial 抽取
      maxFileBytes: this.fileLimits.hardMaxFileBytes,
      maxSheets: this.fileLimits.partial.maxSheets,
      maxRowsPerSheet: this.fileLimits.partial.maxRowsPerSheet,
      maxPages: this.fileLimits.partial.maxPdfPages,
      maxTextChars: this.fileLimits.partial.maxTextChars,
    };
    try {
      // 注入的 documentPort 是调用方选定的抽取实现（测试 stub / 自定义后端）
      if (this.documentPort) {
        const result = await this.documentPort.extract(
          { path: filePath, name: filePath },
          { ...extractOpts, signal },
        );
        const markdown = result.markdown?.trim() ?? '';
        const chunks = markdown
          ? await this.chunkTextInWorker(markdown, filePath, signal)
          : [];
        const contentHash = await hashFileStreaming(filePath, signal);
        return { result, chunks, contentHash };
      }
      const { extractDocumentInWorker } = await import('./extract-document.js');
      return await extractDocumentInWorker(filePath, {
        ...extractOpts,
        documentConfig: this.documentConfig,
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'extract_aborted' || signal.aborted) {
        throw new Error('aborted');
      }
      throw err;
    } finally {
      sourceSignal.removeEventListener('abort', abort);
      extraSignal?.removeEventListener('abort', abort);
    }
  }

  /** 纯文本切块 + ftsToks（虚拟文档 / port 回退共用） */
  private async chunkTextInWorker(
    text: string,
    path: string,
    signal?: AbortSignal,
    adapterId?: string,
  ): Promise<KnowledgeChunkDraft[]> {
    const { chunkTextWithFtsToks } = await import('./parse-text-in-worker.js');
    return chunkTextWithFtsToks(text, path, signal, adapterId);
  }

  /**
   * Phase B：嵌入待处理 chunk
   *
   * 单 job 内按 embedConcurrency **并行**多批调用 API；
   * 失败/超时也 re-enqueue，避免 job 标 done 后 coverage 永久卡住。
   */
  private async embedPending(sourceId: string, maxRounds = 20, jobId?: string): Promise<void> {
    await this.embedRunner.embedPending(sourceId, maxRounds, jobId);
  }

  private recordEmbedSecretHit(input: {
    sourceId: string;
    chunkId: string;
    action: string;
    hits: string[];
  }): void {
    this.sources.database.raw
      .prepare(
        `INSERT INTO knowledge_embed_secret_log (id, source_id, chunk_id, action, hits_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `kes_${randomUUID().slice(0, 12)}`,
        input.sourceId,
        input.chunkId,
        input.action,
        JSON.stringify(input.hits),
        Date.now(),
      );
  }

  /** 仍有缺向量则排队下一个 embed_source（须在当前 job 标 done 之后调用） */
  private ensureEmbedJob(sourceId: string): void {
    if (this.disposed) return;
    if (!this.embedding) return;
    if (this.isAborted(sourceId)) return;
    if (this.index.listChunksMissingEmbedding(sourceId, 1).length === 0) return;
    void this.enqueue(sourceId, 'embed_source', null, 3)
      .then(() => this.kick())
      .catch(() => undefined);
  }

  private heartbeatJob(jobId: string): void {
    this.jobQueue.heartbeat(jobId);
  }

  /** parse 完成不立刻刷 coverage（O(N) 写放大）；标脏，drain/reconcile 时合并刷新 */
  private coverageDirty = new Set<string>();

  private markCoverageDirty(sourceId: string): void {
    this.coverageDirty.add(sourceId);
  }

  private flushCoverageDirty(sourceId?: string): void {
    const ids = sourceId ? [sourceId] : [...this.coverageDirty];
    if (sourceId) this.coverageDirty.delete(sourceId);
    else this.coverageDirty.clear();
    for (const id of ids) this.refreshCoverage(id, { force: true });
  }

  private lastCoverageRefreshAt = new Map<string, number>();

  private refreshCoverage(sourceId: string, opts?: { force?: boolean }): void {
    const now = Date.now();
    const last = this.lastCoverageRefreshAt.get(sourceId) ?? 0;
    // 大库 sourceStats/embeddingCoverage 是多表 COUNT；解析/嵌入高频调用时节流，
    // 避免 Engine 线程被统计查询堵住导致 HTTP list 超时。收尾路径 force。
    if (!opts?.force && now - last < 2_000) return;
    this.lastCoverageRefreshAt.set(sourceId, now);
    const stats = this.index.sourceStats(sourceId);
    const source = this.sources.get(sourceId);
    if (!source) return;
    const discovered = this.discoveredFiles.get(sourceId) ?? 0;
    // Phase A：已落库文件（indexed+skipped+error）/ walk 发现数
    const phaseA =
      discovered > 0
        ? Math.min(1, stats.files / discovered)
        : stats.files > 0
          ? 1
          : 0;
    const embCov = this.embedding ? this.index.embeddingCoverage(sourceId) : 1;
    const blended =
      discovered === 0 && stats.files === 0 && stats.chunks === 0
        ? source.coverage ?? 0
        : this.embedding
          ? phaseA * 0.5 + embCov * 0.5
          : phaseA;
    const stillQueued = this.sources.database.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_jobs WHERE source_id = ? AND status = 'queued'`,
      )
      .get(sourceId) as { n: number };
    const stillRunning = this.sources.database.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_jobs WHERE source_id = ? AND status = 'running'`,
      )
      .get(sourceId) as { n: number };
    const busy = (stillQueued?.n ?? 0) > 0 || (stillRunning?.n ?? 0) > 0;
    // error 是「配置级/环境级」结论（根不可达、凭证失败），只能由下一次 discover 成功清掉。
    // 若按统计口径改写，曾经索引过的源在盘掉线/目录改名后会 15s 内变回 ready，
    // 错误从 UI 消失——正是「静默 0 文件」的另一半。
    const status =
      source.status === 'error'
        ? 'error'
        : busy
          ? 'partial'
          : stats.chunks > 0 || stats.files > 0
            ? 'ready'
            : source.status;
    this.sources.update(sourceId, {
      status: status as KnowledgeSource['status'],
      coverage: blended,
    });
    this.emitProgress({
      type: 'source',
      sourceId,
      status,
      detail: `files=${stats.files} chunks=${stats.chunks} emb=${embCov.toFixed(2)}`,
    });
  }

  private emitProgress(evt: IngestProgressEvent): void {
    let out = evt;
    if (evt.sourceId && evt.registeredBy === undefined) {
      try {
        const row = this.sources.database.raw
          .prepare(
            'SELECT tenant_id, registered_by, visibility FROM knowledge_sources WHERE id = ?',
          )
          .get(evt.sourceId) as
          | { tenant_id?: string; registered_by?: string; visibility?: string }
          | undefined;
        if (row) {
          out = {
            ...evt,
            tenantId: row.tenant_id,
            registeredBy: row.registered_by,
            visibility: row.visibility,
          };
        }
      } catch {
        /* 源已删时保持原事件；SSE 侧按无归属放行到 fallback */
      }
    }
    this.emit('progress', out);
    this.emit('knowledge.index.progress', out);
  }

  /** 磁盘水位告警（仅告警，不丢任务） */
  private async warnDiskWatermark(sourceId: string): Promise<void> {
    try {
      const { statfs } = await import('node:fs/promises');
      const root = process.env.OCTOPI_HOME || process.cwd();
      const st = await statfs(root);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      const freeMb = freeBytes / (1024 * 1024);
      if (freeMb < 100) {
        this.emitProgress({
          type: 'error',
          sourceId,
          status: 'disk_watermark',
          detail: `free?{Math.round(freeMb)}MB (jobs kept)`,
        });
      }
    } catch {
      // statfs 不可用时静默
    }
  }
}
