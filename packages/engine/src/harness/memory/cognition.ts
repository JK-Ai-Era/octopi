/**
 * InMemoryConceptGraph — 内存认知图谱（测试/轻量）
 *
 * 实现与 SqliteConceptGraph 同一 `ConceptGraphStore` 契约：
 * 结构同一性合并、持证边、衰减、扩散激活。无正则 extractFromText。
 *
 * @module harness/memory/cognition
 */

import { randomUUID } from 'node:crypto';
import type {
  ActivatedGraph,
  AdmitConceptInput,
  AdmitConceptResult,
  AdmitEdgeInput,
  AdmitEdgeResult,
  BirthCandidate,
  ConceptEdge,
  ConceptGraph,
  ConceptGraphStats,
  ConceptGraphStore,
  ConceptKind,
  ConceptNode,
  ConceptRelationType,
  ConceptStatus,
  DecayResult,
  EdgeAux,
  EdgeBasis,
  MergeCandidate,
  SpreadingActivateOptions,
} from './cognition-types.js';
import {
  counterEvidenceWeaken,
  DEFAULT_EDGE_DECAY_FLOOR,
  DEFAULT_RETRIEVE_STATUSES,
  hebbianStrengthen,
  nextEdgeStrength,
} from './cognition-decay.js';
import {
  BIRTH_CANDIDATE_TTL_MS,
  DESCRIPTION_HISTORY_CAP,
  evaluateConceptGate,
  licenseEdge,
  mdlMinFor,
} from './cognition-gates.js';
import { createSeedMatcher, normName } from './cognition-seeds.js';

function daysBetween(a: number, b: number): number {
  return Math.max(0, (b - a) / 86_400_000);
}

export class InMemoryConceptGraph implements ConceptGraphStore {
  private nodes = new Map<string, ConceptNode>();
  private edges = new Map<string, ConceptEdge>();
  private mergeCandidates = new Map<string, MergeCandidate>();
  private birthCandidates = new Map<string, BirthCandidate>();
  private causalCandidates: Array<{
    id: string;
    sourceId: string;
    targetId: string;
    memoryIds: string[];
    cue: string;
    description?: string;
    note?: string;
    createdAt: number;
  }> = [];

  private get capacityStop(): boolean {
    return this.nodes.size >= 10_000 || this.edges.size >= 40_000;
  }

  /** OP-9 warn 档：增长逼近上限时收紧出生准入（MDL 门槛抬到 3 票） */
  private get capacityWarn(): boolean {
    return this.nodes.size >= 5_000 || this.edges.size >= 20_000;
  }

  async admitConcept(input: AdmitConceptInput): Promise<AdmitConceptResult> {
    const isDefinition = input.birthChannel === 'definition';
    // 同名已出生概念（同 kind）收新票 = 合并支撑，不是延迟出生——候选区只为未出生者
    const nameKey = normName(input.name);
    const sameNameBorn = [...this.nodes.values()].some(
      (n) => normName(n.name) === nameKey && n.kind === input.kind,
    );
    const gate = evaluateConceptGate(input, {
      // 合并不新增节点，不受容量门拦（m-14）
      capacityAdmitStop: this.capacityStop && !sameNameBorn,
      capacityWarn: this.capacityWarn && !sameNameBorn,
      skipMdl: isDefinition || sameNameBorn,
    });
    if (!gate.ok) {
      // 票不够（非定义直生、且无同名已出生概念）→ 出生候选区投票；满 2 票转正（R7′ 复现计票）
      if (gate.reason === 'mdl_insufficient') {
        // warn 档（OP-9）：候选区转正门槛与 gate 的 mdlMin 同源（mdlMinFor），防 2 票绕回出生
        return this.parkOrPromoteBirthCandidate(input, mdlMinFor(this.capacityWarn && !sameNameBorn));
      }
      return { action: 'rejected', reason: gate.reason, message: gate.message };
    }

    const key = normName(input.name);
    const sameNames = [...this.nodes.values()].filter((n) => normName(n.name) === key);

    const conflicts: Array<{ node: ConceptNode; reason: string }> = [];
    for (const sameName of sameNames) {
      const conflict = this.fingerprintConflict(sameName, input);
      if (conflict) {
        conflicts.push({ node: sameName, reason: conflict });
        continue;
      }
      // 指纹兼容 → 合并
      sameName.updatedAt = Date.now();
      for (const mid of input.memoryIds ?? []) {
        if (!sameName.memoryIds.includes(mid)) sameName.memoryIds.push(mid);
      }
      // frequency = 票数派生（与 insertNode 同口径）；无票调用回退计次
      sameName.frequency =
        sameName.memoryIds.length > 0 ? sameName.memoryIds.length : sameName.frequency + 1;
      for (const d of input.domain ?? []) {
        if (!sameName.domain.includes(d)) sameName.domain.push(d);
      }
      for (const a of input.aliases ?? []) {
        if (!sameName.aliases) sameName.aliases = [];
        if (!sameName.aliases.includes(a)) sameName.aliases.push(a);
      }
      if (input.birthChannel === 'definition' && input.description) {
        // 活口径（R7′）：定义新口径胜，旧口径入版本链（最近旧版在前，cap 5）。
        // 同值重申幂等（F3）：口径未变不入链，不挤掉真实旧版
        if (sameName.description && sameName.description !== input.description) {
          sameName.descriptionHistory = [
            { text: sameName.description, memoryId: input.memoryIds?.[0], at: Date.now() },
            ...(sameName.descriptionHistory ?? []),
          ].slice(0, DESCRIPTION_HISTORY_CAP);
        }
        sameName.description = input.description;
      } else if (input.description && sameName.description == null) {
        sameName.description = input.description;
      }
      this.clearBirthCandidate(nameKey, input.kind, sameName.id);
      return { action: 'merged', id: sameName.id, reason: 'ok' };
    }

    if (conflicts.length) {
      const id = this.insertNode(input);
      this.clearBirthCandidate(nameKey, input.kind, id);
      const candidateId = this.pushMergeCandidate(conflicts[0]!.node.id, id, conflicts[0]!.reason);
      return { action: 'merge_candidate', id, candidateId, reason: 'fingerprint_conflict' };
    }

    // 无 embedding 注入的近邻候选不在此实现（有向量的近邻路径在 SqliteConceptGraph）
    const id = this.insertNode(input);
    this.clearBirthCandidate(nameKey, input.kind, id);
    return { action: 'created', id, reason: 'ok' };
  }

  /** 概念出生/合并成功后清同键出生候选（m-6）：候选攒的票与别名并入概念再删（与 Sqlite 同构） */
  private clearBirthCandidate(nameKey: string, kind: string, bornId: string): void {
    const node = this.nodes.get(bornId);
    if (!node) return;
    for (const [cid, c] of this.birthCandidates) {
      if (c.nameKey !== nameKey || c.kind !== kind) continue;
      for (const mid of c.memoryIds) {
        if (!node.memoryIds.includes(mid)) node.memoryIds.push(mid);
      }
      if (!node.aliases) node.aliases = [];
      for (const a of c.aliases) {
        if (!node.aliases.includes(a)) node.aliases.push(a);
      }
      node.frequency = Math.max(1, node.memoryIds.length);
      this.birthCandidates.delete(cid);
    }
  }

  private insertNode(input: AdmitConceptInput): string {
    const id = `cpt_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const memIds = [...new Set(input.memoryIds ?? [])];
    this.nodes.set(id, {
      id,
      name: input.name.trim(),
      kind: input.kind,
      description: input.description,
      // 出生即 active（R7′/R5′）；frequency = 票数
      frequency: Math.max(1, memIds.length),
      memoryIds: memIds,
      aliases: input.aliases?.length ? [...new Set(input.aliases)] : undefined,
      domain: [...new Set(input.domain ?? [])],
      status: 'active',
      embedding: null,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  /**
   * 复现计票（R7′）：1 票入出生候选区，满 2 票转正出生（与 SqliteConceptGraph 同构）。
   * 候选按 (nameKey, kind) 分桶；TTL 为固定出生窗口，到期仍 <2 票即遗忘。
   */
  private async parkOrPromoteBirthCandidate(input: AdmitConceptInput, promoteMinVotes = 2): Promise<AdmitConceptResult> {
    const now = Date.now();
    const nameKey = normName(input.name);
    const incoming = new Set(input.memoryIds ?? []);
    if (incoming.size === 0) {
      return { action: 'rejected', reason: 'mdl_insufficient', message: 'no vote (empty memoryIds)' };
    }

    // 过期票作废，新票重新起算窗口
    for (const [id, c] of this.birthCandidates) {
      if (c.nameKey === nameKey && c.kind === input.kind && c.expiresAt <= now) {
        this.birthCandidates.delete(id);
      }
    }

    const existing = [...this.birthCandidates.values()].find(
      (c) => c.nameKey === nameKey && c.kind === input.kind,
    );
    const memIds = new Set([...(existing?.memoryIds ?? []), ...incoming]);
    const domains = new Set([...(existing?.domain ?? []), ...(input.domain ?? [])]);

    // 满票转正：先出生、成功后才删候选（失败票回写候选，不静默丢票——fail loud）
    // 转正门槛与 gate 的 mdlMin 同源（缺省 2 票；warn 档 3 票——见 admitConcept 传导）
    if (memIds.size >= promoteMinVotes) {
      const result = await this.admitConcept({
        ...input,
        description: input.description ?? existing?.description ?? undefined,
        domain: [...domains],
        aliases: [...new Set([...(existing?.aliases ?? []), ...(input.aliases ?? [])])],
        memoryIds: [...memIds],
        supportCount: memIds.size,
      });
      if (result.action === 'rejected') {
        if (existing) {
          existing.memoryIds = [...memIds];
          existing.domain = [...domains];
          if (input.description && !existing.description) existing.description = input.description;
          existing.updatedAt = now;
          return {
            action: 'candidate_parked',
            candidateId: existing.id,
            reason: result.reason,
            message: `birth_deferred: ${result.message ?? ''} votes=${memIds.size}`,
          };
        }
        return result;
      }
      if (existing) this.birthCandidates.delete(existing.id);
      return result;
    }

    if (existing) {
      existing.memoryIds = [...memIds];
      for (const d of domains) {
        if (!existing.domain.includes(d)) existing.domain.push(d);
      }
      for (const a of input.aliases ?? []) {
        if (!existing.aliases.includes(a)) existing.aliases.push(a);
      }
      if (input.description && !existing.description) existing.description = input.description;
      existing.updatedAt = now;
      return { action: 'candidate_parked', candidateId: existing.id, reason: 'ok', message: `votes=${memIds.size}` };
    }

    const id = `cbc_${randomUUID().slice(0, 8)}`;
    this.birthCandidates.set(id, {
      id,
      nameKey,
      name: input.name.trim(),
      kind: input.kind,
      description: input.description,
      domain: [...domains],
      aliases: [...new Set(input.aliases ?? [])],
      memoryIds: [...incoming],
      createdAt: now,
      updatedAt: now,
      expiresAt: now + BIRTH_CANDIDATE_TTL_MS,
    });
    return { action: 'candidate_parked', candidateId: id, reason: 'ok', message: 'votes=1' };
  }

  async listBirthCandidates(limit = 100): Promise<BirthCandidate[]> {
    // 只列未过期（在册 = 未满票、未到期）
    return [...this.birthCandidates.values()]
      .filter((c) => c.expiresAt > Date.now())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((c) => ({ ...c, domain: [...c.domain], aliases: [...c.aliases], memoryIds: [...c.memoryIds] }));
  }

  async expireBirthCandidates(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const [id, c] of this.birthCandidates) {
      if (c.expiresAt <= now) {
        this.birthCandidates.delete(id);
        removed++;
      }
    }
    return removed;
  }

  async attachAlias(
    conceptId: string,
    alias: string,
    _source: 'merge' | 'adjudicated' | 'manual' = 'manual',
  ): Promise<boolean> {
    const node = this.nodes.get(conceptId);
    if (!node) return false;
    const trimmed = alias.trim();
    if (!trimmed) return false;
    const aliases = node.aliases ?? (node.aliases = []);
    if (!aliases.includes(trimmed)) {
      aliases.push(trimmed);
      node.updatedAt = Date.now(); // 契约对齐 SQLite：挂载是变更，动 updatedAt
    }
    return true;
  }

  async findByAliasKey(aliasKey: string): Promise<ConceptNode | null> {
    const key = normName(aliasKey);
    // 多命中取最早创建（契约对齐 SQLite 版 ORDER BY created_at ASC, id ASC）
    const hits = [...this.nodes.values()]
      .filter((n) => (n.aliases ?? []).some((a) => normName(a) === key))
      .sort((a, b) => a.createdAt - b.createdAt);
    return hits[0] ?? null;
  }

  async reembedLegacyConcepts(): Promise<number> {
    // 内存图无 embedding provider——接口承诺的降级语义（无 provider 零操作），非占位假数据
    return 0;
  }

  /** 义项指纹冲突：仅 kind 不同。domain 是多值标签不参与义项判定（同名同 kind 合并且 domain 取并集） */
  private fingerprintConflict(
    existing: ConceptNode,
    input: AdmitConceptInput,
  ): string | null {
    if (existing.kind !== input.kind) return `kind:${existing.kind}≠${input.kind}`;
    return null;
  }

  private pushMergeCandidate(
    existingId: string,
    newId: string,
    reason: string,
  ): string {
    const id = `mrg_${randomUUID().slice(0, 8)}`;
    this.mergeCandidates.set(id, {
      id,
      leftId: existingId,
      rightId: newId,
      reason,
      distance: null,
      fingerprintDiff: [reason],
      status: 'open',
      createdAt: Date.now(),
    });
    return id;
  }

  private collectPairMemoryIds(sourceId: string, targetId: string): string[] {
    const ids = new Set<string>();
    for (const e of this.edges.values()) {
      const pair =
        (e.sourceId === sourceId && e.targetId === targetId) ||
        (e.sourceId === targetId && e.targetId === sourceId);
      if (!pair) continue;
      for (const mid of e.basis.memoryIds) ids.add(mid);
    }
    for (const c of this.causalCandidates) {
      const pair =
        (c.sourceId === sourceId && c.targetId === targetId) ||
        (c.sourceId === targetId && c.targetId === sourceId);
      if (!pair) continue;
      for (const mid of c.memoryIds) ids.add(mid);
    }
    return [...ids];
  }

  async admitEdge(input: AdmitEdgeInput): Promise<AdmitEdgeResult> {
    const priorIds = this.collectPairMemoryIds(input.sourceId, input.targetId);
    const memoryIds = [...new Set([...priorIds, ...(input.basis.memoryIds ?? [])])];

    const license = licenseEdge({
      relationType: input.relationType,
      evidenceClass: input.basis.evidenceClass,
      cue: input.basis.cue,
      evidenceText: input.evidenceText,
      memoryIds,
    });

    if (license.status === 'rejected') {
      return {
        action: 'rejected',
        reason: license.reason,
        message: license.message,
      };
    }
    if (license.status === 'candidate_only') {
      await this.addCausalCandidate({
        sourceId: input.sourceId,
        targetId: input.targetId,
        memoryIds: input.basis.memoryIds,
        cue: input.basis.cue,
        description: input.description,
        note: license.message,
      });
      return {
        action: 'candidate_only',
        reason: license.reason,
        message: license.message,
      };
    }

    const source = this.nodes.get(input.sourceId);
    const target = this.nodes.get(input.targetId);
    if (!source || !target) {
      return { action: 'rejected', reason: 'invalid_relation', message: 'endpoint missing' };
    }

    const relationType = license.relationType;
    const status: ConceptStatus =
      license.status === 'active' ? 'active' : 'shadow';

    const existingKey = [...this.edges.entries()].find(
      ([, e]) =>
        e.sourceId === input.sourceId &&
        e.targetId === input.targetId &&
        e.relationType === relationType,
    );

    const now = Date.now();
    if (existingKey) {
      const [, edge] = existingKey;
      edge.strength = Math.max(edge.strength, input.strength);
      edge.updatedAt = now;
      // 释义补全（M3）：空缺时补入，已有不覆盖（首释义稳定，不因重复观察漂移）
      if (!edge.description && input.description) edge.description = input.description;
      for (const mid of input.basis.memoryIds) {
        if (!edge.basis.memoryIds.includes(mid)) edge.basis.memoryIds.push(mid);
      }
      if (status === 'active' && edge.status === 'shadow') edge.status = 'active';
      return {
        action: license.status === 'demoted' ? 'demoted' : status,
        edgeId: edge.id,
        relationType,
        reason: license.reason,
      };
    }

    const edgeId = `edge_${randomUUID().slice(0, 8)}`;
    const basis: EdgeBasis = {
      memoryIds: [...input.basis.memoryIds],
      cue: input.basis.cue,
      evidenceClass: input.basis.evidenceClass,
      licensedAt: input.basis.licensedAt ?? now,
    };
    this.edges.set(edgeId, {
      id: edgeId,
      sourceId: input.sourceId,
      targetId: input.targetId,
      relationType,
      strength: Math.min(1, Math.max(0, input.strength)),
      description: input.description,
      status,
      basis,
      createdAt: now,
      updatedAt: now,
    });

    return {
      action: license.status === 'demoted' ? 'demoted' : status,
      edgeId,
      relationType,
      reason: license.reason,
    };
  }

  async addCausalCandidate(input: {
    sourceId: string;
    targetId: string;
    memoryIds: string[];
    cue: string;
    description?: string;
    note?: string;
  }): Promise<void> {
    this.causalCandidates.push({
      id: `causal_${randomUUID().slice(0, 8)}`,
      ...input,
      createdAt: Date.now(),
    });
  }

  async listCausalCandidates(limit = 50): Promise<EdgeAux[]> {
    return this.causalCandidates.slice(0, limit).map((c) => ({
      id: c.id,
      edgeKey: `${c.sourceId}->${c.targetId}`,
      kind: 'causal_candidate' as const,
      memoryIds: [...c.memoryIds],
      cue: c.cue,
      description: c.description,
      note: c.note,
      createdAt: c.createdAt,
    }));
  }

  async listMergeCandidates(limit = 50): Promise<MergeCandidate[]> {
    return [...this.mergeCandidates.values()]
      .filter((c) => c.status === 'open')
      .slice(0, limit);
  }

  /** 无向量能力（InMemory 不注 embedding）：语义种子恒空，调用方据 supportsSemanticSeeds 降级纯词面 */
  readonly supportsSemanticSeeds = false;

  /**
   * 与 ConceptGraphStore 契约同签名：query/k 收下但不使用（无向量能力，调用方据 supportsSemanticSeeds 降级）。
   * @returns 恒空数组——InMemory 无向量，语义种子不可用（能力缺失，非数据为空）
   */
  async semanticSeeds(_query: string, _k?: number): Promise<string[]> {
    return [];
  }

  async resolveMerge(
    id: string,
    action: 'merge' | 'keep_split' | 'drop',
    options?: { canonicalKind?: ConceptKind },
  ): Promise<void> {
    const cand = this.mergeCandidates.get(id);
    if (!cand) return;

    if (action !== 'merge') {
      cand.status = action === 'keep_split' ? 'kept_split' : 'dropped';
      cand.resolvedAt = Date.now();
      cand.resolvedAction = action;
      return;
    }

    const left = this.nodes.get(cand.leftId);
    const right = this.nodes.get(cand.rightId);
    if (!left || !right || left.id === right.id) {
      // 与 Sqlite 同构：端点缺失/悬空记 drop_missing_endpoint，不假记 merged
      cand.status = 'dropped';
      cand.resolvedAt = Date.now();
      cand.resolvedAction = 'drop_missing_endpoint';
      return;
    }

    cand.status = 'merged';
    cand.resolvedAt = Date.now();
    cand.resolvedAction = 'merge';

    left.frequency += right.frequency;
    for (const mid of right.memoryIds) {
      if (!left.memoryIds.includes(mid)) left.memoryIds.push(mid);
    }
    for (const d of right.domain) {
      if (!left.domain.includes(d)) left.domain.push(d);
    }
    // 活口径合并（F4，与 SqliteConceptGraph.resolveMerge 同构）：
    // 被替换方（right）的口径与其版本链并入 left 版本链，不静默丢口径
    const mergedHistory =
      right.description && left.description && right.description !== left.description
        ? [
            { text: right.description, memoryId: right.memoryIds[0], at: Date.now() },
            ...(right.descriptionHistory ?? []),
            ...(left.descriptionHistory ?? []),
          ].slice(0, DESCRIPTION_HISTORY_CAP)
        : [...(left.descriptionHistory ?? []), ...(right.descriptionHistory ?? [])].slice(0, DESCRIPTION_HISTORY_CAP);
    if (mergedHistory.length > 0) left.descriptionHistory = mergedHistory;
    // 合并不丢名字：right 的 canonical name 与 aliases 全部并入 left aliases（m-1）
    if (!left.aliases) left.aliases = [];
    for (const a of [...(right.aliases ?? []), right.name]) {
      if (!left.aliases.includes(a) && normName(a) !== normName(left.name)) left.aliases.push(a);
    }
    if (left.description == null && right.description) {
      left.description = right.description;
    }
    if (options?.canonicalKind && left.kind !== options.canonicalKind) {
      left.kind = options.canonicalKind;
    }
    // 迁移边；同 pair 同类型去重，丢自环
    const seen = new Set<string>();
    for (const e of [...this.edges.values()]) {
      if (e.sourceId === right.id) e.sourceId = left.id;
      if (e.targetId === right.id) e.targetId = left.id;
      if (e.sourceId === e.targetId) {
        this.edges.delete(e.id);
        continue;
      }
      const key = `${e.sourceId}|${e.targetId}|${e.relationType}`;
      if (seen.has(key)) {
        this.edges.delete(e.id);
      } else {
        seen.add(key);
      }
    }
    this.nodes.delete(right.id);
  }

  async reinforce(input: {
    nodeIds?: string[];
    edgeIds?: string[];
    evidenceStrength?: number;
  }): Promise<void> {
    const e = Math.min(1, Math.max(0, input.evidenceStrength ?? 0.5));
    for (const id of input.nodeIds ?? []) {
      const n = this.nodes.get(id);
      if (n) {
        n.frequency += 1;
        n.updatedAt = Date.now();
      }
    }
    for (const id of input.edgeIds ?? []) {
      const edge = this.edges.get(id);
      if (edge) {
        edge.strength = hebbianStrengthen(edge.strength, e);
        edge.updatedAt = Date.now();
      }
    }
  }

  async counterEvidence(input: {
    edgeId: string;
    memoryId?: string;
    markOpposes?: boolean;
  }): Promise<void> {
    const edge = this.edges.get(input.edgeId);
    if (!edge) return;
    edge.strength = counterEvidenceWeaken(edge.strength);
    if (input.markOpposes) edge.relationType = 'opposes';
    if (input.memoryId && edge.basis.memoryIds.includes(input.memoryId)) {
      edge.basis.memoryIds = edge.basis.memoryIds.filter((m) => m !== input.memoryId);
    }
    edge.updatedAt = Date.now();
  }

  async promote(ids: string[], to: 'active' | 'strengthened'): Promise<void> {
    for (const id of ids) {
      const n = this.nodes.get(id);
      if (n) {
        n.status = to;
        n.updatedAt = Date.now();
      }
      const e = this.edges.get(id);
      if (e) {
        e.status = to;
        e.updatedAt = Date.now();
      }
    }
  }

  async demote(ids: string[], to: 'shadow'): Promise<void> {
    for (const id of ids) {
      const n = this.nodes.get(id);
      if (n) {
        n.status = to;
        n.updatedAt = Date.now();
      }
      const e = this.edges.get(id);
      if (e) {
        e.status = to;
        e.updatedAt = Date.now();
      }
    }
  }

  async applyDecay(now = Date.now()): Promise<DecayResult> {
    let decayedEdges = 0;
    for (const edge of this.edges.values()) {
      const days = daysBetween(edge.updatedAt, now);
      if (days < 1) continue;
      const next = nextEdgeStrength(edge.strength, edge.relationType, days);
      if (next < edge.strength - 1e-6) {
        edge.strength = next;
        edge.updatedAt = now;
        decayedEdges += 1;
      }
    }

    // GC：无 memory 支撑且无边
    const connected = new Set<string>();
    for (const e of this.edges.values()) {
      if (e.strength > DEFAULT_EDGE_DECAY_FLOOR) {
        connected.add(e.sourceId);
        connected.add(e.targetId);
      }
    }
    let gcNodes = 0;
    for (const n of [...this.nodes.values()]) {
      if (!connected.has(n.id) && n.memoryIds.length === 0) {
        this.nodes.delete(n.id);
        gcNodes += 1;
      }
    }
    let gcEdges = 0;
    for (const e of [...this.edges.values()]) {
      if (!this.nodes.has(e.sourceId) || !this.nodes.has(e.targetId)) {
        this.edges.delete(e.id);
        gcEdges += 1;
      }
    }
    // anchor:missing GC 需要 memories 行存亡视野（跨库判定），InMemory 图无该视野——
    // 显式计 0（能力缺席，非占位假数据）；悬空支撑清理在 SqliteConceptGraph.applyDecay
    return { decayedEdges, gcNodes, gcEdges, anchorMissingGc: 0, danglingSupportsTrimmed: 0 };
  }

  async spreadingActivate(
    seeds: string[],
    options?: SpreadingActivateOptions,
  ): Promise<ActivatedGraph> {
    const depth = options?.depth ?? 2;
    const delta = options?.delta ?? 0.55;
    const tau = options?.tau ?? 0.08;
    const limit = options?.limit ?? 40;
    const statuses = new Set(options?.statuses ?? DEFAULT_RETRIEVE_STATUSES);

    const seedIds: string[] = [];
    const activation = new Map<string, number>();
    const seedMatcher = createSeedMatcher(seeds);

    for (const n of this.nodes.values()) {
      if (!statuses.has(n.status)) continue;
      if (seedMatcher(n.name, n.description, n.aliases)) {
        seedIds.push(n.id);
        activation.set(n.id, 1);
      }
    }

    // 扩散
    const adj = new Map<string, Array<{ to: string; w: number }>>();
    for (const e of this.edges.values()) {
      if (!this.nodes.has(e.sourceId) || !this.nodes.has(e.targetId)) continue;
      const src = this.nodes.get(e.sourceId)!;
      const tgt = this.nodes.get(e.targetId)!;
      if (!statuses.has(src.status) || !statuses.has(tgt.status)) continue;
      if (!adj.has(e.sourceId)) adj.set(e.sourceId, []);
      if (!adj.has(e.targetId)) adj.set(e.targetId, []);
      adj.get(e.sourceId)!.push({ to: e.targetId, w: e.strength });
      adj.get(e.targetId)!.push({ to: e.sourceId, w: e.strength });
    }

    let frontier = [...seedIds];
    for (let d = 1; d <= depth; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        const a = activation.get(id) ?? 0;
        for (const { to, w } of adj.get(id) ?? []) {
          const v = a * w * Math.pow(delta, d);
          const prev = activation.get(to) ?? 0;
          if (v > prev && v >= tau) {
            activation.set(to, Math.max(prev, v));
            next.push(to);
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }

    const kept = [...activation.entries()]
      .filter(([, a]) => a >= tau)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);

    const nodeIds = new Set(kept.map(([id]) => id));
    const nodes = [...nodeIds]
      .map((id) => this.nodes.get(id)!)
      .filter(Boolean);
    const edges = [...this.edges.values()].filter(
      (e) => nodeIds.has(e.sourceId) && nodeIds.has(e.targetId),
    );

    return {
      nodes,
      edges,
      activation: Object.fromEntries(kept),
      seeds: seedIds,
    };
  }

  async getFullGraph(): Promise<ConceptGraph> {
    return {
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
    };
  }

  async stats(): Promise<ConceptGraphStats> {
    const byStatus: Record<ConceptStatus, number> = {
      shadow: 0,
      active: 0,
      strengthened: 0,
    };
    const byKind = {
      entity: 0,
      construct: 0,
      method: 0,
      problem: 0,
      constraint: 0,
    } as Record<ConceptKind, number>;
    for (const n of this.nodes.values()) {
      byStatus[n.status] += 1;
      byKind[n.kind] += 1;
    }
    return {
      nodes: this.nodes.size,
      edges: this.edges.size,
      byStatus,
      byKind,
      openMergeCandidates: [...this.mergeCandidates.values()].filter(
        (c) => c.status === 'open',
      ).length,
      causalCandidates: this.causalCandidates.length,
      birthCandidates: this.birthCandidates.size,
      capacityLevel: this.capacityStop ? 'admit_stop' : this.capacityWarn ? 'warn' : 'ok',
    };
  }
}
