/**
 * Query Worker — Knowledge 只读查询线程
 *
 * 独立 DatabaseSync 连接 + WAL：Engine 写事务阻塞时本线程仍可应答 search/list/stats。
 * 无任何写路径。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { KnowledgeDatabase } from './db.js';
import { KnowledgeSourceStore } from './source-store.js';
import { KnowledgeIndexStore } from './index-store.js';
import { KnowledgeRetriever, type KnowledgeRuntimeWarn } from './retriever.js';
import type { KnowledgeBootEmbed, KnowledgeBootRetriever } from './boot-config.js';
import {
  LocalKnowledgeQueryService,
  type SearchQuery,
  type AutoGroundQuery,
  type ListSourcesQuery,
  type QueryIdentity,
  type ListJobsQuery,
  type QueryWorkerRole,
} from './query-service.js';

interface QueryBoot {
  dbPath: string;
  sqliteVec?: boolean | { extensionPath?: string; require?: boolean };
  role?: QueryWorkerRole;
  models?: import('./boot-config.js').KnowledgeBootModels | null;
  /** 检索调参（knowledge.keywordWeight / autoInject / hint / index.hybridKeyword） */
  retriever?: KnowledgeBootRetriever | null;
  /** 向量化开关（embed.enabled=false 时不建 embedding provider，不外发 query embed） */
  embed?: KnowledgeBootEmbed | null;
}

/** meta：列表/控制面（UI 轮询必须稳）；search：检索/catalog（可慢） */
const META_METHODS = new Set([
  'listProjects',
  'getProject',
  'listSources',
  'getSource',
  'getSourceDetail',
  'getPrincipal',
  'isPrincipalForeign',
  'isSourceOwner',
  'ready',
  'listJobs',
  'jobControlState',
  'visibility',
  'sessionVisibility',
  'dbStats',
  'promotionCandidates',
]);

const SEARCH_METHODS = new Set([
  'search',
  'autoGround',
  'catalog',
  'listChunks',
  'read',
  'listFiles',
  'listFilesPaged',
  'principalStats',
  // boot 握手探活（WorkerQueryService.start）
  'dbStats',
]);

type QueryCall =
  | { id: number; method: 'search'; query: SearchQuery }
  | { id: number; method: 'autoGround'; query: AutoGroundQuery }
  | { id: number; method: 'listSources'; query: ListSourcesQuery }
  | { id: number; method: 'listProjects'; identity?: QueryIdentity }
  | { id: number; method: 'getProject'; identity: QueryIdentity; projectKey: string }
  | { id: number; method: 'getSource'; sourceId: string; identity?: QueryIdentity }
  | { id: number; method: 'listFiles'; sourceId: string; identity?: QueryIdentity }
  | {
      id: number;
      method: 'listFilesPaged';
      sourceId: string;
      opts?: {
        status?: 'indexed' | 'skipped' | 'error' | 'all';
        ext?: string;
        q?: string;
        page?: number;
        pageSize?: number;
      };
      identity?: QueryIdentity;
    }
  | { id: number; method: 'principalStats'; agentId: string; identity?: QueryIdentity }
  | { id: number; method: 'catalog'; agentId: string; identity?: QueryIdentity }
  | {
      id: number;
      method: 'listChunks';
      agentId: string;
      sourceId: string;
      path: string;
      identity?: QueryIdentity;
      sessionId?: string;
    }
  | {
      id: number;
      method: 'read';
      agentId: string;
      body: { chunkId?: string; sourceId?: string; path?: string };
      identity?: QueryIdentity;
      sessionId?: string;
    }
  | { id: number; method: 'visibility'; agentId: string; identity?: QueryIdentity }
  | {
      id: number;
      method: 'sessionVisibility';
      agentId: string;
      sessionId: string;
      identity?: QueryIdentity;
    }
  | { id: number; method: 'dbStats' }
  | { id: number; method: 'getSourceDetail'; sourceId: string; identity?: QueryIdentity }
  | { id: number; method: 'getPrincipal'; identity: QueryIdentity; agentId: string }
  | { id: number; method: 'isPrincipalForeign'; identity: QueryIdentity; agentId: string }
  | { id: number; method: 'isSourceOwner'; sourceId: string; gatewayId: string }
  | { id: number; method: 'ready' }
  | { id: number; method: 'listJobs'; query: ListJobsQuery }
  | { id: number; method: 'promotionCandidates'; opts?: { minSessions?: number; minHits?: number } }
  | { id: number; method: 'shutdown' };

async function main(): Promise<void> {
  const boot = workerData as QueryBoot;
  const port = parentPort;
  if (!port) throw new Error('knowledge query worker requires parentPort');
  const role: QueryWorkerRole = boot.role ?? 'all';
  const allowed =
    role === 'meta'
      ? META_METHODS
      : role === 'search'
        ? SEARCH_METHODS
        : new Set([...META_METHODS, ...SEARCH_METHODS]);

  // 只读连接：跳过 DDL，不与 Writer 争写锁；唯一写者是 Writer Worker
  const db = await KnowledgeDatabase.create({
    dbPath: boot.dbPath,
    readOnly: true,
    skipMigrate: true,
    sqliteVec: boot.sqliteVec ?? true,
  });

  let embeddingProvider: unknown = null;
  // embed.enabled=false：纯关键词索引——检索侧不建 provider，query 不外发 embed（与写侧 resolveEmbedding 同判）
  if (boot.models && boot.embed?.enabled !== false) {
    const { resolveEmbeddingRuntime } = await import(
      '../memory/sqlite/embedding-from-models.js'
    );
    const runtime = resolveEmbeddingRuntime(
      boot.models as Parameters<typeof resolveEmbeddingRuntime>[0],
    );
    embeddingProvider = runtime?.provider ?? null;
  }

  // 告警上送宿主（Worker 内无 process.send）：创建期配置错与运行期降级同走一条 best-effort 通道
  const forwardWarn = (warn: KnowledgeRuntimeWarn): void => {
    try {
      port.postMessage({ type: 'warn', warn });
    } catch {
      /* 通道已关：告警是 best-effort 通知 */
    }
  };
  // 精排可选：配置损坏经 tryCreate 显式告警降级，检索退融合排序（与 engine-thread 同判；
  // 告警经 forwardWarn 上送——评审 M1：子进程 stdio 被丢弃，工厂缺省 console.warn 会静默丢失）
  const { tryCreateRerankProviderFromModels } = await import(
    '../capabilities/model-clients/rerank-from-models.js'
  );
  const rerankProvider = tryCreateRerankProviderFromModels(
    boot.models as Parameters<typeof tryCreateRerankProviderFromModels>[0],
    (msg) => forwardWarn({ scope: 'rerank', message: msg }),
  );
  // RAG 后置判断可选：创建期配置错同判降级（检索退 score 分档；与 engine-thread 同判），告警同走上送
  const { tryCreateRagJudgeFromModels } = await import('./rag-judge.js');
  const ragJudgeProvider = tryCreateRagJudgeFromModels(
    boot.models as Parameters<typeof tryCreateRagJudgeFromModels>[0],
    (msg) => forwardWarn({ scope: 'rag-judge', message: msg }),
  );

  const sources = new KnowledgeSourceStore(db);
  const index = new KnowledgeIndexStore(db, { embeddingProvider: embeddingProvider as never });
  const retriever = new KnowledgeRetriever({
    sourceStore: sources,
    indexStore: index,
    embeddingProvider: embeddingProvider as never,
    rerankProvider,
    ragJudgeProvider,
    ...(boot.retriever ?? {}),
    // 运行期降级经 parentPort 上送宿主；best-effort，不崩检索
    onWarn: forwardWarn,
  });
  const svc = new LocalKnowledgeQueryService({
    db,
    sources,
    index,
    retriever,
    embeddingEnabled: Boolean(embeddingProvider),
  });

  port.on('message', (msg: QueryCall) => {
    void (async () => {
      const id = msg?.id;
      if (id == null) return;
      try {
        let data: unknown;
        if (msg.method === 'shutdown') {
          try {
            db.close();
          } catch {
            /* already closed */
          }
          port.postMessage({ id, ok: true, data: null });
          port.close();
          return;
        }
        if (!allowed.has(msg.method)) {
          throw new Error(`query_method_not_in_role:${msg.method}:${role}`);
        }
        switch (msg.method) {
          case 'search':
            data = await svc.search(msg.query);
            break;
          case 'autoGround':
            data = await svc.autoGround(msg.query);
            break;
          case 'listSources':
            data = await svc.listSources(msg.query);
            break;
          case 'listProjects':
            data = await svc.listProjects(msg.identity);
            break;
          case 'getProject':
            data = await svc.getProject(msg.identity, msg.projectKey);
            break;
          case 'getSource':
            data = await svc.getSource(msg.sourceId, msg.identity);
            break;
          case 'listFiles':
            data = await svc.listFiles(msg.sourceId, msg.identity);
            break;
          case 'listFilesPaged':
            data = await svc.listFilesPaged(msg.sourceId, msg.opts, msg.identity);
            break;
          case 'principalStats':
            data = await svc.principalStats(msg.agentId, msg.identity);
            break;
          case 'catalog':
            data = await svc.catalog(msg.agentId, msg.identity);
            break;
          case 'listChunks':
            data = await svc.listChunks(msg.agentId, msg.sourceId, msg.path, msg.identity, msg.sessionId);
            break;
          case 'read':
            data = await svc.read(msg.agentId, msg.body, msg.identity, msg.sessionId);
            break;
          case 'visibility':
            data = await svc.visibility(msg.agentId, msg.identity);
            break;
          case 'sessionVisibility':
            data = await svc.sessionVisibility(msg.agentId, msg.sessionId, msg.identity);
            break;
          case 'dbStats':
            data = await svc.dbStats();
            break;
          case 'getSourceDetail':
            data = await svc.getSourceDetail(msg.sourceId, msg.identity);
            break;
          case 'getPrincipal':
            data = await svc.getPrincipal(msg.identity, msg.agentId);
            break;
          case 'isPrincipalForeign':
            data = await svc.isPrincipalForeign(msg.identity, msg.agentId);
            break;
          case 'isSourceOwner':
            data = await svc.isSourceOwner(msg.sourceId, msg.gatewayId);
            break;
          case 'ready':
            data = await svc.ready();
            break;
          case 'listJobs':
            data = await svc.listJobs(msg.query);
            break;
          case 'promotionCandidates':
            data = await svc.promotionCandidates(msg.opts);
            break;
          default:
            throw new Error(`unknown_query_method`);
        }
        port.postMessage({ id, ok: true, data });
      } catch (err) {
        port.postMessage({
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });

  port.postMessage({ id: 0, ok: true, data: { type: 'ready' } });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  parentPort?.postMessage({ id: 0, ok: false, error: message });
});
