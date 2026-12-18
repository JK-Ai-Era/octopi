/**
 * Engine Thread — Knowledge **API** 编排（写路由 + SSE）
 *
 * 唯一写者是 **Writer Worker**（独立线程持 knowledge.db + ingest）。
 * 本线程禁止打开可写 SQLite；残留读路由用只读连接 Local query。
 * 纯读在主线程 Meta/Search Worker（serve.ts），不经过本线程。
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { KnowledgeDatabase } from './db.js';
import { createKnowledgeHttpApp, type KnowledgeServiceToken } from './http-app.js';
import type { DocumentCapabilityConfig } from '../capabilities/document/factory.js';
import type { HttpBridgeRequest, HttpBridgeOutbound } from './http-bridge.js';
import type { KnowledgeWriteService } from './writer-service.js';
import { LocalKnowledgeWriteService } from './writer-service.js';
import type { KnowledgeQueryService } from './query-service.js';
import { LocalKnowledgeQueryService } from './query-service.js';
import { KnowledgeSourceStore } from './source-store.js';
import { KnowledgeIndexStore } from './index-store.js';
import { KnowledgeRetriever, type KnowledgeRuntimeWarn } from './retriever.js';
import type {
  KnowledgeBootEmbed,
  KnowledgeBootIngest,
  KnowledgeBootRetriever,
} from './boot-config.js';

interface EngineBoot {
  dbPath: string;
  tokens: KnowledgeServiceToken[];
  autoRegisterPrincipals?: boolean;
  documentConfig?: DocumentCapabilityConfig | null;
  sqliteVec?: boolean | { extensionPath?: string; require?: boolean };
  /** 文件库生产：纯读在主线程 Meta/Search Worker */
  skipQueryWorker?: boolean;
  models?: import('./boot-config.js').KnowledgeBootModels | null;
  embed?: KnowledgeBootEmbed | null;
  /** Ingest 调参（knowledge.load / index.queue / index.files） */
  ingest?: KnowledgeBootIngest | null;
  /** 检索调参（knowledge.keywordWeight / autoInject / hint / index.hybridKeyword） */
  retriever?: KnowledgeBootRetriever | null;
  /** false = 索引稳定后不自动生成 generatedDescription（knowledge.catalog.autoDescribe） */
  autoDescribe?: boolean;
  /** 跨租户共享闸（B-5）：允许创建 visibility='public' 项目 */
  allowPublic?: boolean;
  testEmbeddingStub?: boolean;
}

type Out = (msg: HttpBridgeOutbound & { id?: number }) => void;

function createMockReq(dto: HttpBridgeRequest, onClose: (fn: () => void) => void): IncomingMessage {
  const closeHandlers: Array<() => void> = [];
  onClose(() => {
    for (const fn of closeHandlers) fn();
  });
  const req = {
    method: dto.method,
    url: dto.url,
    headers: dto.headers,
    on(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'close') closeHandlers.push(fn as () => void);
      return req;
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'close') {
        const i = closeHandlers.indexOf(fn as () => void);
        if (i >= 0) closeHandlers.splice(i, 1);
      }
      return req;
    },
    async *[Symbol.asyncIterator]() {
      if (dto.body) yield Buffer.from(dto.body, 'utf8');
    },
  };
  return req as unknown as IncomingMessage;
}

function createMockRes(out: Out, id: number): ServerResponse & { __sse: boolean } {
  let status = 200;
  let headers: Record<string, string | number | string[]> = {};
  const chunks: string[] = [];
  let sse = false;
  let ended = false;
  let headEmitted = false;

  const emit = (msg: HttpBridgeOutbound) => out({ id, ...msg });

  const ensureHead = () => {
    if (headEmitted) return;
    headEmitted = true;
    emit({ type: 'sse-start', status, headers });
  };

  const res = {
    __sse: false,
    statusCode: status,
    writeHead(code: number, hdrs?: Record<string, string | number | string[]>) {
      status = code;
      if (hdrs) headers = { ...headers, ...hdrs };
      const ct = String(headers['content-type'] ?? '');
      sse = ct.includes('text/event-stream');
      (res as { __sse: boolean }).__sse = sse;
      if (sse) ensureHead();
      return res;
    },
    setHeader(name: string, value: string | number | string[]) {
      headers[name] = value;
      return res;
    },
    getHeader(name: string) {
      return headers[name];
    },
    write(chunk: unknown) {
      const s = typeof chunk === 'string' ? chunk : String(chunk);
      if (sse) {
        ensureHead();
        emit({ type: 'sse-write', chunk: s });
      } else {
        chunks.push(s);
      }
      return true;
    },
    end(chunk?: unknown) {
      if (ended) return res;
      if (chunk != null) res.write(chunk);
      ended = true;
      if (sse) emit({ type: 'sse-end' });
      else
        emit({
          type: 'end',
          status,
          headers: {
            ...headers,
            'content-length': Buffer.byteLength(chunks.join(''), 'utf8'),
          },
          body: chunks.join(''),
        });
      return res;
    },
    on() {
      return res;
    },
  };
  return res as unknown as ServerResponse & { __sse: boolean };
}

function stubEmbeddingProvider() {
  let n = 0;
  return {
    name: 'test-stub',
    dimensions: 4,
    async embed() {
      n += 1;
      return [n, 0.1, 0.2, 0.3];
    },
    async embedBatch(texts: string[]) {
      return texts.map((_, i) => [i + n, 0.1, 0.2, 0.3]);
    },
  };
}

async function resolveEmbedding(boot: EngineBoot): Promise<unknown> {
  if (boot.testEmbeddingStub) return stubEmbeddingProvider();
  if (boot.models && boot.embed?.enabled !== false) {
    const { resolveEmbeddingRuntime } = await import(
      '../memory/sqlite/embedding-from-models.js'
    );
    const runtime = resolveEmbeddingRuntime(
      boot.models as Parameters<typeof resolveEmbeddingRuntime>[0],
    );
    return runtime?.provider ?? null;
  }
  return null;
}

async function main(): Promise<void> {
  const boot = workerData as EngineBoot;
  const port = parentPort;
  if (!port) throw new Error('knowledge engine thread requires parentPort');

  // 降级/配置错告警经 parentPort 上送宿主主线程（serve.ts → 子进程 IPC → gateway）；
  // best-effort——通道关闭不得崩检索
  const forwardWarn = (warn: KnowledgeRuntimeWarn): void => {
    try {
      port.postMessage({ type: 'warn', warn });
    } catch {
      /* 通道已关：告警是 best-effort 通知 */
    }
  };

  const embeddingProvider = await resolveEmbedding(boot);
  // 精排可选：配置损坏不拖垮知识服务——创建期配置错经 tryCreate 显式告警降级（检索退融合排序），
  // 告警与运行期同走 forwardWarn（评审 M1：子进程 stdio 被丢弃，工厂缺省 console.warn 会静默丢失）；
  // 运行期重排故障在 KnowledgeRetriever 内按批降级（usedRerank=false + warn）
  const { tryCreateRerankProviderFromModels } = await import(
    '../capabilities/model-clients/rerank-from-models.js'
  );
  const rerankProvider = tryCreateRerankProviderFromModels(
    boot.models as Parameters<typeof tryCreateRerankProviderFromModels>[0],
    (msg) => forwardWarn({ scope: 'rerank', message: msg }),
  );
  // RAG 后置判断可选：创建期配置错同判显式降级（检索退 score 分档），告警同走上送；
  // 运行期决策故障在 KnowledgeRetriever 内按批降级（usedJudge 缺省 + warn）
  const { tryCreateRagJudgeFromModels } = await import('./rag-judge.js');
  const ragJudgeProvider = tryCreateRagJudgeFromModels(
    boot.models as Parameters<typeof tryCreateRagJudgeFromModels>[0],
    (msg) => forwardWarn({ scope: 'rag-judge', message: msg }),
  );
  const memoryMode = boot.dbPath === ':memory:';

  let write: KnowledgeWriteService;
  let query: KnowledgeQueryService;
  let writeDb: KnowledgeDatabase | null = null;
  let readDb: KnowledgeDatabase | null = null;

  if (memoryMode) {
    // :memory: 无法跨连接共享 → 写/读同连接
    writeDb = await KnowledgeDatabase.create({
      dbPath: boot.dbPath,
      sqliteVec: boot.sqliteVec ?? true,
    });
    write = new LocalKnowledgeWriteService({
      db: writeDb,
      documentConfig: boot.documentConfig ?? null,
      embeddingProvider: embeddingProvider as never,
      embed: boot.embed ?? null,
      allowPublic: boot.allowPublic ?? false,
      ingest: boot.ingest ?? null,
      autoDescribe: boot.autoDescribe,
    });
    const sources = new KnowledgeSourceStore(writeDb);
    const index = new KnowledgeIndexStore(writeDb, { embeddingProvider: embeddingProvider as never });
    const retriever = new KnowledgeRetriever({
      sourceStore: sources,
      indexStore: index,
      embeddingProvider: embeddingProvider as never,
      rerankProvider,
      ragJudgeProvider,
      ...(boot.retriever ?? {}),
      onWarn: forwardWarn,
    });
    query = new LocalKnowledgeQueryService({
      db: writeDb,
      sources,
      index,
      retriever,
      embeddingEnabled: Boolean(embeddingProvider),
    });
  } else {
    // Writer Worker：唯一写者 + ingest
    const { WorkerWriteService } = await import('./writer-worker-client.js');
    write = await WorkerWriteService.start({
      dbPath: boot.dbPath,
      documentConfig: boot.documentConfig ?? null,
      sqliteVec: boot.sqliteVec,
      allowPublic: boot.allowPublic,
      models: boot.testEmbeddingStub ? null : (boot.models ?? null),
      embed: boot.embed ?? null,
      ingest: boot.ingest ?? null,
      autoDescribe: boot.autoDescribe,
      testEmbeddingStub: boot.testEmbeddingStub ?? false,
    });
    // 残留写路由上的短读：独立只读连接（WAL）
    readDb = await KnowledgeDatabase.create({
      dbPath: boot.dbPath,
      readOnly: true,
      skipMigrate: true,
      sqliteVec: boot.sqliteVec ?? true,
    });
    const sources = new KnowledgeSourceStore(readDb);
    const index = new KnowledgeIndexStore(readDb, { embeddingProvider: embeddingProvider as never });
    const retriever = new KnowledgeRetriever({
      sourceStore: sources,
      indexStore: index,
      embeddingProvider: embeddingProvider as never,
      rerankProvider,
      ragJudgeProvider,
      ...(boot.retriever ?? {}),
      onWarn: forwardWarn,
    });
    query = new LocalKnowledgeQueryService({
      db: readDb,
      sources,
      index,
      retriever,
      embeddingEnabled: Boolean(embeddingProvider),
    });
  }

  const app = createKnowledgeHttpApp({
    write,
    query,
    tokens: boot.tokens,
    autoRegisterPrincipals: boot.autoRegisterPrincipals ?? true,
  });
  await write.startIngestRuntime();

  const out: Out = (msg) => port.postMessage(msg);
  const clientCloseByReq = new Map<number, () => void>();
  const earlyClose = new Set<number>();

  port.on('message', (msg: { type?: string; id?: number; req?: HttpBridgeRequest }) => {
    if (msg?.type === 'http' && msg.id != null && msg.req) {
      const id = msg.id;
      let closeFn: () => void = () => undefined;
      let closeRegistered = false;
      const runClose = () => {
        if (!closeRegistered) {
          earlyClose.add(id);
          return;
        }
        const fn = clientCloseByReq.get(id);
        clientCloseByReq.delete(id);
        fn?.();
      };
      const req = createMockReq(msg.req, (fn) => {
        closeFn = fn;
      });
      const res = createMockRes(out, id);
      void app
        .handle(req, res)
        .then(() => {
          if (!res.__sse) return;
          clientCloseByReq.set(id, () => closeFn());
          closeRegistered = true;
          if (earlyClose.delete(id)) runClose();
        })
        .catch(() => {
          clientCloseByReq.delete(id);
          earlyClose.delete(id);
        });
      return;
    }
    if (msg?.type === 'client-close' && msg.id != null) {
      const fn = clientCloseByReq.get(msg.id);
      if (fn) {
        clientCloseByReq.delete(msg.id);
        fn();
      } else {
        earlyClose.add(msg.id);
      }
      return;
    }
    if (msg?.type === 'shutdown') {
      void (async () => {
        try {
          await app.dispose();
        } catch {
          /* dispose 幂等 */
        }
        try {
          readDb?.close();
        } catch {
          /* already closed */
        }
        try {
          writeDb?.close();
        } catch {
          /* already closed */
        }
        port.postMessage({ type: 'shutdown-ack' });
      })();
      return;
    }
  });

  port.postMessage({ type: 'ready' });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  parentPort?.postMessage({ type: 'error', message });
});
