/**
 * InMemorySessionStore — 内存存储
 *
 * 用于测试和临时场景。数据不持久化。
 * 键 = sessionId（Session 一等；同 id 多 agent 共享同一 Session 对象）。
 *
 * @layer harness/session — Session 域纯内存默认实现（非生产落盘后端）。
 */

import type { SessionStore, SessionListFilter, SessionDeleteOptions } from '@octopi-agent/core/interfaces/session-store.js';
import type { SessionMeta, SessionAgentMatchPick, TenantId } from '@octopi-agent/core/types.js';
import { DEFAULT_TENANT_ID } from '@octopi-agent/core/types.js';
import {
  attachSessionMetadataBase,
  mergeSessionMetadataForSave,
  readSessionMetadataBase,
  readTitleState,
  sessionMatchesAgent,
} from '@octopi-agent/core/types/session.js';
import type { SessionData } from './types.js';

function toIndexPick(s: SessionData): SessionAgentMatchPick & { agentId: string } {
  // 投影容缺：meta 是派生投影面，单行残缺（历史夹具/半截数据）不得炸掉整个 list()
  const meta = s.meta ?? ({} as SessionMeta);
  return {
    agentId: s.agentId ?? meta.agentId,
    primaryAgentId: s.primaryAgentId ?? meta.primaryAgentId,
    preferredAgentId: s.preferredAgentId ?? meta.preferredAgentId,
    participantAgentIds:
      meta.participantAgentIds ??
      (s.participants ?? []).map((p) => p.agentId),
  };
}

export class InMemorySessionStore implements SessionStore<SessionData> {
  private sessions = new Map<string, SessionData>();

  async load(sessionId: string): Promise<SessionData | null> {
    const prev = this.sessions.get(sessionId);
    if (!prev) return null;
    // 与 JsonlSessionStore.load 同口径：meta 是投影（标题三键权威在 metadata，
    // updateMetadata 写后 load().meta 立即新鲜，与索引后端行为一致）
    const data: SessionData = {
      ...prev,
      meta: { ...prev.meta, ...readTitleState(prev.metadata) },
    };
    attachSessionMetadataBase(data, data.metadata);
    return data;
  }

  async save(sessionId: string, data: SessionData): Promise<void> {
    const prev = this.sessions.get(sessionId);
    // 与 JsonlSessionStore 对齐：metadata 三方合并（load 基线未改动键不覆盖磁盘现值），
    // 删键走 updateMetadata
    const metadata = mergeSessionMetadataForSave(
      prev?.metadata,
      data.metadata,
      readSessionMetadataBase(data),
    );
    // 与 JsonlSessionStore 对齐：标题三键按 titleUpdatedAt 仲裁，陈旧值不回滚更新写入；
    // incoming 缺时间戳视为陈旧（写端恒打三键），同样归磁盘胜
    const freshTitle = readTitleState(prev?.metadata);
    const incomingTitle = readTitleState(data.metadata);
    if (
      freshTitle.titleUpdatedAt !== undefined &&
      (incomingTitle.titleUpdatedAt === undefined ||
        incomingTitle.titleUpdatedAt < freshTitle.titleUpdatedAt)
    ) {
      metadata.title = freshTitle.title;
      metadata.titleSource = freshTitle.titleSource;
      metadata.titleUpdatedAt = freshTitle.titleUpdatedAt;
    }
    // spawnBy 只增不清（与 JsonlSessionStore.save 同口径）：陈旧整包 save 不得抹掉委派关联（D7）
    this.sessions.set(sessionId, {
      ...data,
      id: sessionId,
      metadata,
      spawnBy: data.spawnBy ?? prev?.spawnBy,
      jobOrigin: data.jobOrigin ?? prev?.jobOrigin,
    });
    attachSessionMetadataBase(data, metadata);
  }

  async updateMetadata(
    sessionId: string,
    mutate: (meta: Record<string, unknown>) => void | Record<string, unknown>,
  ): Promise<void> {
    const prev = this.sessions.get(sessionId);
    if (!prev) return;
    const meta: Record<string, unknown> = { ...prev.metadata };
    const replaced = mutate(meta);
    this.sessions.set(sessionId, {
      ...prev,
      metadata: replaced === undefined ? meta : replaced,
    });
  }

  /**
   * 消息序列对齐。契约见 SessionStore.syncMessages；
   * 内存后端直接替换消息数组（与 JsonlSessionStore 同口径：不存在则跳过）。
   */
  async syncMessages(sessionId: string, messages: readonly unknown[]): Promise<void> {
    const prev = this.sessions.get(sessionId);
    if (!prev) return;
    this.sessions.set(sessionId, {
      ...prev,
      messages: messages.slice() as SessionData['messages'],
    });
  }

  async list(filter?: SessionListFilter): Promise<SessionMeta[]> {
    const values = Array.from(this.sessions.values());
    return values
      .filter((s) => (filter?.agentId ? sessionMatchesAgent(toIndexPick(s), filter.agentId) : true))
      // 历史缺省视作 DEFAULT_TENANT_ID（与 JsonlSessionStore.list 同规则，共享常量保证）
      .filter((s) => (filter?.tenantId ? (s.tenantId ?? DEFAULT_TENANT_ID) === filter.tenantId : true))
      .map((s) => ({
        ...(s.meta ?? {}),
        tenantId: s.tenantId,
        primaryAgentId: s.primaryAgentId ?? s.meta?.primaryAgentId,
        preferredAgentId: s.preferredAgentId ?? s.meta?.preferredAgentId,
        participantAgentIds: toIndexPick(s).participantAgentIds,
        // 与 JsonlSessionStore.buildIndexEntry 同规则：置顶权威在 metadata.pinnedAt
        pinnedAt:
          typeof s.metadata?.pinnedAt === 'number' && Number.isFinite(s.metadata.pinnedAt)
            ? s.metadata.pinnedAt
            : s.meta?.pinnedAt,
        // 与 JsonlSessionStore.buildIndexEntry 同规则：委派来源投影（D7）
        spawnBy: s.spawnBy,
        // 与 JsonlSessionStore.buildIndexEntry 同规则：定时任务会话投影（arch/jobs.md §3.2）
        jobOrigin: s.jobOrigin,
        // 与 JsonlSessionStore.buildIndexEntry 同规则：标题权威在 metadata 三键（无旧数据回退）
        ...readTitleState(s.metadata),
      }));
  }

  async delete(sessionId: string, options?: SessionDeleteOptions): Promise<void> {
    if (options?.relocateTo) {
      // 内存实现无文件可搬迁：静默忽略会打出空封存包丢正文，必须 fail loud
      throw new Error('session_store_relocate_unsupported: InMemorySessionStore cannot relocate session files');
    }
    this.sessions.delete(sessionId);
  }

  async exists(sessionId: string): Promise<boolean> {
    return this.sessions.has(sessionId);
  }

  /** 清空所有数据（测试用） */
  clear(): void {
    this.sessions.clear();
  }
}
