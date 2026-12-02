/**
 * ClientToolHost — Gateway 侧 Client Tool 运行时
 *
 * - 维护 ClientToolRegistry（会话 → 端 → 能力）
 * - 将动态 tool 装进 Gateway.tools / 已 build 的 Agent
 * - invoke：创建 ClientToolCall pending → 等 UI/设备 → outcome
 *
 * 归属：Gateway（Integration 门面）；契约来自 engine client-tools。
 */

import type {
  ClientToolCall,
  ClientToolCallId,
  ClientToolCallOutcome,
  ClientToolDescriptor,
  ClientToolName,
  ClientToolRegistry,
  ClientToolInvoker,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import {
  createClientTool,
  createSinkStreamTool,
  createSourceStreamTool,
  createStreamStopTool,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import type { ClientStreamTransport } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import type { RegisteredTool } from '@octopi-agent/core/types/tools.js';
import type { ClientToolVisibilitySnapshot } from '@octopi-agent/engine/harness/activation/run-protocol.js';

export interface ClientToolHostDeps {
  registry: ClientToolRegistry;
  /** 注册进 Gateway 全局 tool 面（新 build 的 agent 会带上） */
  registerGlobalTool: (tool: RegisteredTool) => void;
  /** 从全局 tool 面移除 */
  unregisterGlobalTool: (name: string) => void;
  /** 热更新已 build 的 Agent 工具列表 */
  syncAgentTools: (ops: Array<{ op: 'add'; tool: RegisteredTool } | { op: 'remove'; name: string }>) => void;
  /** 广播会话事件（client_tool.*） */
  emitSessionEvent: (sessionId: string, event: {
    type: string;
    sessionId: string;
    timestamp: number;
    data: Record<string, unknown>;
    /** 事件的 agent 维度（WS agent 维度路由用；缺省仅精确订阅可达） */
    agentId?: string;
  }) => void;
  /** 终态 call 持久化到 SessionStore（可选） */
  persistCall?: (call: ClientToolCall) => void | Promise<void>;
  /** html_ui 大正文落 attachment（可选） */
  saveHtmlAsset?: (input: {
    sessionId: string;
    name: string;
    html: string;
  }) => Promise<{ assetId: string; mime: string; sizeBytes: number }>;
  /**
   * send_file：路径策略校验后签发 fileId（正文走内容 API，不进 pending）。
   * 失败应 throw（PATH_FORBIDDEN / SENSITIVE_* / invalid_arguments…）。
   */
  releaseFile?: (input: {
    sessionId: string;
    agentId: string;
    runId?: string;
    toolCallId?: string;
    toolName: string;
    path: string;
    name?: string;
    purpose?: string;
    clientInstanceId?: string;
  }) => Promise<{
    fileId: string;
    name: string;
    mime: string;
    sizeBytes: number;
  }>;
  /** callId 生成（可测） */
  makeCallId?: () => string;
  /** 默认 TTL */
  defaultTimeoutMs?: number;
  /** provider 在线 TTL（超过未心跳视为离线） */
  providerLiveTtlMs?: number;
  /** Host 流通道（§15.1）；client 下线/会话取消时联动 close */
  streamTransport?: ClientStreamTransport;
}

interface PendingCall {
  call: ClientToolCall;
  resolve: (outcome: ClientToolCallOutcome) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abortSignal?: AbortSignal;
  onAbort?: () => void;
}

export class ClientToolHost {
  private readonly deps: ClientToolHostDeps;
  /** 已装进 tool 面的名字 → RegisteredTool */
  private installed = new Map<ClientToolName, RegisteredTool>();
  /**
   * 会话 → 曾 live 过的客户端工具名（方案 A 工具面粘滞的数据源）。
   * 只增不减（网关生命周期内），随 installed 收口防无界增长。
   */
  private readonly everLive = new Map<string, Set<ClientToolName>>();
  private calls = new Map<ClientToolCallId, PendingCall>();
  /** 终态 call 短期保留（内存；权威在 persistCall） */
  private recentTerminal: ClientToolCall[] = [];
  private static readonly RECENT_TERMINAL_MAX = 100;

  /** 可见性周期刷新 timer（M2-5；unref，不赖进程退出） */
  private refreshTimer?: ReturnType<typeof setInterval>;

  constructor(deps: ClientToolHostDeps) {
    this.deps = deps;
  }

  /** 是否为本 Host 管理的 Client Tool（server tool 恒可见） */
  isClientTool(name: string): boolean {
    return this.installed.has(name);
  }

  /** 会话 tool 面过滤：Client Tool 仅在本 session 有 live provider 时可见 */
  createVisibilityFilter(): (sessionId: string, toolName: string) => boolean {
    // 进程内路径（gateway 直接 build agent）与 run 侧快照谓词共用同一粘滞语义：
    // 见过即保留，liveness 抖动不改工具面（见 visibilitySnapshot 注释）。
    return (sessionId, toolName) => {
      if (!this.installed.has(toolName)) return true;
      if (this.deps.registry.hasLiveProvider(sessionId, toolName)) {
        const perSession = this.everLive.get(sessionId) ?? new Set<ClientToolName>();
        perSession.add(toolName);
        this.everLive.set(sessionId, perSession);
        return true;
      }
      return this.everLive.get(sessionId)?.has(toolName) ?? false;
    };
  }

  /**
   * 可见性快照（createVisibilityFilter 谓词的数据化）：随 setClientTools 同步给
   * run 实例，run 侧本地求值。
   *
   * 两套语义分开：`live` 只供**调用期** liveness 校验；`everLive` 供**工具面粘滞**
   * （方案 A）。工具面绝不能随 liveness 抖动而变——`tools` 位于缓存前缀最前。
   *
   * @returns 快照（安装名 + live 对 + 曾 live 对 + 有效期）
   */
  visibilitySnapshot(): ClientToolVisibilitySnapshot {
    const installed = [...this.installed.keys()];
    const installedSet = new Set(installed);
    const live = this.deps.registry.livePairs(installed);
    // 累积「曾 live」：工具面粘滞的唯一依据。按 installed 收口防无界增长
    for (const pair of live) {
      const perSession = this.everLive.get(pair.sessionId) ?? new Set<string>();
      perSession.add(pair.toolName);
      this.everLive.set(pair.sessionId, perSession);
    }
    const everLive: Array<{ sessionId: string; toolName: string }> = [];
    for (const [sessionId, names] of this.everLive) {
      for (const toolName of names) {
        if (installedSet.has(toolName)) everLive.push({ sessionId, toolName });
      }
    }
    return {
      installed,
      live,
      everLive,
      // 有效期 = provider live TTL（刷新间隔的 ~3 倍：容忍两次刷丢才失效）
      expiresAt: Date.now() + (this.deps.providerLiveTtlMs ?? 90_000),
    };
  }

  /**
   * 可见性周期刷新（M2-5）：TTL 过期是「心跳缺失」的缺因态——没有事件可挂，
   * 生产者只能是时间刷，因此**必须无条件续期**。
   *
   * 曾经的「内容未变则不推」守卫会让稳态下 `expiresAt` 永不刷新，90s 后整批
   * 客户端工具被判不可见（注释与实现相反）。工具面增删本就由 register/unregister/
   * reapStale 即时推送，此处只做纯可见性刷（空 ops）。
   */
  startVisibilityRefresh(): void {
    if (this.refreshTimer) return;
    const ttl = this.deps.providerLiveTtlMs ?? 90_000;
    const interval = Math.max(5_000, Math.floor(ttl / 3));
    this.refreshTimer = setInterval(() => {
      try {
        this.deps.syncAgentTools([]);
      } catch {
        // 刷失败不打断主路径（下一拍再试）
      }
    }, interval);
    // 不赖进程退出（vitest 收尾卫生；生产由 stop 兜底）
    this.refreshTimer.unref?.();
  }

  /** 停止周期刷新（gateway 停机时调用） */
  stopVisibilityRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  /** 心跳续期；可顺带踢掉过期 provider */
  heartbeat(input: {
    sessionId: string;
    clientInstanceId: string;
    now?: number;
  }): { alive: boolean } {
    const now = input.now ?? Date.now();
    this.reapStale(now);
    const alive = this.deps.registry.touchClient(input.sessionId, input.clientInstanceId, now);
    return { alive };
  }

  /** 剔除超时 provider 并广播能力面变化。
   *
   * **不卸载工具面**（方案 A：会话内「见过即保留」）：`tools` schema 位于缓存前缀
   * 最前，一次增删会让整段历史前缀失效（生产实测单次 70k–124k token 全价重算）。
   * provider 失效只影响调用期 liveness 判定，不再影响 LLM 可见的工具面。
   */
  private reapStale(now = Date.now()): void {
    const stale = this.deps.registry.expireStaleProviders(now);
    if (stale.length === 0) return;
    for (const entry of stale) {
      if (entry.removedNames.length > 0) {
        this.deps.emitSessionEvent(entry.sessionId, {
          type: 'client_tools.changed',
          sessionId: entry.sessionId,
          timestamp: now,
          data: {
            reason: 'stale',
            toolNames: this.deps.registry.sessionToolNames(entry.sessionId, now),
            removedNames: entry.removedNames,
          },
        });
      }
    }
    // 刷新可见性快照（空 ops）：让 run 侧尽快看到 liveness 变化，但工具面不动
    this.deps.syncAgentTools([]);
  }

  /**
   * 客户端上报能力。新 tool 名会进入 tool 面。
   */
  registerClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
    platform?: string;
    principalId?: string;
    descriptors: ClientToolDescriptor[];
    now?: number;
  }): { toolNames: string[] } {
    const now = input.now ?? Date.now();
    this.reapStale(now);
    const { addedNames, allNames } = this.deps.registry.registerClientProviders({ ...input, now });

    const ops: Array<{ op: 'add'; tool: RegisteredTool } | { op: 'remove'; name: string }> = [];
    for (const name of addedNames) {
      const descriptor = this.deps.registry.getDescriptor(input.sessionId, name);
      if (!descriptor) continue;
      const tool = this.installTool(descriptor);
      ops.push({ op: 'add', tool });
    }
    if (ops.length > 0) this.deps.syncAgentTools(ops);

    // 仅能力面增减时广播（§15.5）
    if (addedNames.length > 0) {
      this.deps.emitSessionEvent(input.sessionId, {
        type: 'client_tools.changed',
        sessionId: input.sessionId,
        timestamp: Date.now(),
        data: {
          clientInstanceId: input.clientInstanceId,
          toolNames: allNames,
          addedNames,
          removedNames: [],
        },
      });
    }

    return { toolNames: allNames };
  }

  /**
   * 客户端下线。**工具面不卸载**（方案 A）：provider 移除只让该 (session, tool)
   * 失去 liveness，工具仍留在 schema 里，调用期返回 `client_unavailable`。
   */
  unregisterClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
  }): { removedNames: string[] } {
    this.reapStale();
    const { removedNames } = this.deps.registry.unregisterClientProviders(input);
    // 刷新可见性快照（空 ops）：liveness 变化立即同步，工具面保持不变
    if (removedNames.length > 0) this.deps.syncAgentTools([]);

    if (removedNames.length > 0) {
      this.deps.emitSessionEvent(input.sessionId, {
        type: 'client_tools.changed',
        sessionId: input.sessionId,
        timestamp: Date.now(),
        data: {
          clientInstanceId: input.clientInstanceId,
          toolNames: this.deps.registry.sessionToolNames(input.sessionId),
          addedNames: [],
          removedNames,
        },
      });
    }

    // 取消或换端该端未完成 call（§15.3：仅非敏感且未钉端可换端）
    for (const [id, pending] of [...this.calls.entries()]) {
      if (
        pending.call.sessionId !== input.sessionId ||
        pending.call.targetClientInstanceId !== input.clientInstanceId ||
        pending.call.state !== 'pending'
      ) {
        continue;
      }
      const sensitivity = pending.call.sensitivity ?? 'public';
      const pinned = pending.call.pinnedClient === true;
      // 本次调用为 sensitive / 钉端 → 不换端（不看 alt 自报的 descriptor）
      const next = pinned || sensitivity === 'sensitive'
        ? ({ ok: false as const })
        : this.deps.registry.resolveTarget(pending.call.sessionId, pending.call.name);
      const altOk = next.ok && next.clientInstanceId !== input.clientInstanceId;
      if (altOk && next.ok) {
        // 仍拒绝换到另一台敏感设备（多端 descriptor 可不一致）
        const altSensitive = next.descriptor.device?.sensitivity === 'sensitive';
        if (!altSensitive) {
          pending.call.targetClientInstanceId = next.clientInstanceId;
          this.deps.emitSessionEvent(pending.call.sessionId, {
            type: 'client_tool.pending',
            sessionId: pending.call.sessionId,
            timestamp: Date.now(),
            data: { call: publicCall(pending.call), reason: 'failover' },
            agentId: pending.call.agentId,
          });
          continue;
        }
      }
      this.finishCall(id, {
        status: 'error',
        reason: 'client_unavailable',
        hint:
          sensitivity === 'sensitive' || pinned
            ? 'sensitive or pinned client tool target left; not failing over'
            : 'client unregistered while tool was pending',
      });
    }

    this.deps.streamTransport?.closeWhere(
      (c) =>
        c.owner.sessionId === input.sessionId &&
        c.owner.clientInstanceId === input.clientInstanceId,
      'client_unavailable',
    );

    return { removedNames };
  }

  listSessionCalls(sessionId: string): ClientToolCall[] {
    return Array.from(this.calls.values())
      .map((p) => p.call)
      .filter((c) => c.sessionId === sessionId);
  }

  /** 已终态但仍在近期窗口内的 call（UI 对账 / 回放） */
  listRecentTerminalCalls(sessionId: string): ClientToolCall[] {
    return this.recentTerminal
      .filter((c) => c.sessionId === sessionId)
      .map((c) => c);
  }

  getCall(callId: ClientToolCallId): ClientToolCall | undefined {
    return this.calls.get(callId)?.call ?? this.recentTerminal.find((c) => c.id === callId);
  }

  listSessionTools(sessionId: string): Array<{ name: string; description: string; interaction?: string }> {
    const byName = new Map<string, { name: string; description: string; interaction?: string }>();
    for (const p of this.deps.registry.listProviders(sessionId)) {
      for (const d of p.descriptors) {
        if (!byName.has(d.name)) {
          byName.set(d.name, { name: d.name, description: d.description, interaction: d.interaction });
        }
      }
    }
    return Array.from(byName.values());
  }

  /**
   * UI/设备完成 call。仅 pending 可 resolve。
   */
  resolveCall(
    callId: ClientToolCallId,
    outcome: ClientToolCallOutcome,
    completedByPrincipalId?: string,
  ): ClientToolCall | null {
    const pending = this.calls.get(callId);
    if (!pending || pending.call.state !== 'pending') return null;
    if (completedByPrincipalId) {
      pending.call.completedByPrincipalId = completedByPrincipalId;
    }
    this.finishCall(callId, outcome);
    return pending.call;
  }

  /** 会话取消：pending call 一律 cancelled */
  cancelSessionCalls(sessionId: string, reason = 'session cancelled'): void {
    for (const [id, pending] of this.calls) {
      if (pending.call.sessionId !== sessionId || pending.call.state !== 'pending') continue;
      this.finishCall(id, { status: 'error', reason: 'cancelled', hint: reason });
    }
    this.deps.streamTransport?.closeWhere((c) => c.owner.sessionId === sessionId, 'cancelled');
  }

  /**
   * 供 createClientTool 使用的 invoker。
   */
  createInvoker(): ClientToolInvoker {
    return async (request, context) => {
      return this.invoke({
        name: request.name,
        args: request.args,
        sessionId: request.sessionId,
        agentId: request.agentId,
        callId: request.callId,
        ttlAt: request.ttlAt,
        runId: request.runId,
        abortSignal: request.abortSignal ?? context?.abortSignal,
      });
    };
  }

  private async invoke(input: {
    name: ClientToolName;
    args: Record<string, unknown>;
    sessionId: string;
    agentId: string;
    callId: ClientToolCallId;
    ttlAt: number;
    runId?: string;
    abortSignal?: AbortSignal;
  }): Promise<ClientToolCallOutcome> {
    this.reapStale();
    // delivery 型（isDeliveryCall）不依赖客户端回执：路由仅作审计/展示元数据，
    // 无 live provider 也照常投递（见 isDeliveryCall 注释）
    const delivery = isDeliveryCall(input.name, input.args);
    const route = this.deps.registry.resolveTarget(input.sessionId, input.name);
    if (!route.ok && !delivery) {
      return {
        status: 'error',
        reason: route.reason === 'ambiguous' ? 'unsupported' : route.reason,
        hint: route.hint,
      };
    }
    const routed = route.ok ? route : undefined;

    const call: ClientToolCall = {
      id: input.callId,
      name: input.name,
      sessionId: input.sessionId,
      runId: input.runId,
      agentId: input.agentId,
      args: input.args,
      targetClientInstanceId: routed?.clientInstanceId,
      state: 'pending',
      processing: routed?.descriptor.processing ?? 'server',
      sensitivity: routed?.descriptor.device?.sensitivity ?? 'public',
      pinnedClient: Boolean(routed?.descriptor.clientFilter?.instanceId),
      createdAt: Date.now(),
      ttlAt: input.ttlAt,
    };

    // html_ui：大正文落 attachment，call 只带 assetId（I2）
    if (call.name === 'html_ui' && this.deps.saveHtmlAsset) {
      const html = input.args.html;
      if (typeof html === 'string' && html.length > 0) {
        try {
          const asset = await this.deps.saveHtmlAsset({
            sessionId: call.sessionId,
            name: `html_ui_${call.id}.html`,
            html,
          });
          call.assetId = asset.assetId;
        } catch (err) {
          // delivery 型的「已写入会话」承诺依赖资产落盘（args.html 大正文在
          // metadata 落盘会被截断），失败必须 fail-loud，不得返回 delivered:true
          if (delivery) {
            return {
              status: 'error',
              reason: 'internal',
              hint: `html asset save failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          // pending 型（form）：落盘失败不阻塞展示；call 仍带 args.html
        }
      }
    }

    // send_file：Host 签发 fileId（正文经内容 API，不进 call / tool_result）
    if (call.name === 'send_file' && this.deps.releaseFile) {
      const rawPath = input.args.path;
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        return {
          status: 'error',
          reason: 'invalid_arguments',
          hint: 'send_file requires a non-empty path',
        };
      }
      const name = typeof input.args.title === 'string' && input.args.title.trim()
        ? input.args.title.trim()
        : undefined;
      const purpose = typeof input.args.purpose === 'string' ? input.args.purpose : undefined;
      try {
        const fileRef = await this.deps.releaseFile({
          sessionId: call.sessionId,
          agentId: call.agentId,
          runId: call.runId,
          toolCallId: undefined,
          toolName: 'send_file',
          path: rawPath,
          name,
          purpose,
          clientInstanceId: call.targetClientInstanceId,
        });
        call.fileRef = fileRef;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const forbidden =
          message.includes('PATH_FORBIDDEN') ||
          message.includes('SENSITIVE') ||
          message.includes('permission_denied');
        return {
          status: 'error',
          reason: forbidden ? 'permission_denied' : 'invalid_arguments',
          hint: message,
        };
      }
    }

    // delivery 型（send_file / html_ui 非 form）：投递即完成——资产已持久化
    // （file release / html asset），用户回到会话即可见。「是否被看过」不属于
    // 工具结果，也不阻塞 Run 等 UI 挂载回执：不挂 pending、不发
    // client_tool.pending，UI 侧不存在可丢的回执（2026-12-03 语义）。
    if (delivery) {
      const outcome = deliveryOutcome(call);
      this.completeCall(call, outcome);
      return outcome;
    }

    const outcome = await new Promise<ClientToolCallOutcome>((resolve, reject) => {
      if (this.calls.has(call.id)) {
        reject(new Error(`client tool call id collision: ${call.id}`));
        return;
      }
      const timeoutMs = Math.max(0, call.ttlAt - Date.now());
      const timer = setTimeout(() => {
        this.finishCall(call.id, {
          status: 'error',
          reason: 'expired',
          hint: `client tool "${input.name}" timed out`,
        });
      }, timeoutMs);

      const onAbort = () => {
        this.finishCall(call.id, {
          status: 'error',
          reason: 'cancelled',
          hint: 'run aborted while client tool was pending',
        });
      };
      if (input.abortSignal) {
        if (input.abortSignal.aborted) {
          clearTimeout(timer);
          resolve({
            status: 'error',
            reason: 'cancelled',
            hint: 'run aborted before client tool pending',
          });
          return;
        }
        input.abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      this.calls.set(call.id, {
        call,
        resolve,
        reject,
        timer,
        abortSignal: input.abortSignal,
        onAbort,
      });
      this.deps.emitSessionEvent(call.sessionId, {
        type: 'client_tool.pending',
        sessionId: call.sessionId,
        timestamp: call.createdAt,
        data: { call: publicCall(call) },
        agentId: call.agentId,
      });
    });

    return outcome;
  }

  private finishCall(callId: ClientToolCallId, outcome: ClientToolCallOutcome): void {
    const pending = this.calls.get(callId);
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.abortSignal && pending.onAbort) {
      pending.abortSignal.removeEventListener('abort', pending.onAbort);
    }
    this.calls.delete(callId);
    this.completeCall(pending.call, outcome);
    pending.resolve(outcome);
  }

  /** 终态迁移 + 事件 + 持久化（pending 等待与 delivery 即时完成共用唯一路径） */
  private completeCall(call: ClientToolCall, outcome: ClientToolCallOutcome): void {
    call.state = outcome.status === 'ok' ? 'succeeded' : 'failed';
    call.outcome = outcome;
    if (outcome.processing) call.processing = outcome.processing;
    if (outcome.status === 'ok' && call.targetClientInstanceId) {
      this.deps.registry.notePreferred(
        call.sessionId,
        call.name,
        call.targetClientInstanceId,
      );
    }
    this.pushRecentTerminal(call);

    this.deps.emitSessionEvent(call.sessionId, {
      type: 'client_tool.resolved',
      sessionId: call.sessionId,
      timestamp: Date.now(),
      data: { call: publicCall(call) },
      agentId: call.agentId,
    });

    void Promise.resolve(this.deps.persistCall?.(call)).catch(() => {
      // 持久化失败不改变工具结局；权威在内存 call 与 tool_result
    });
  }

  private pushRecentTerminal(call: ClientToolCall): void {
    this.recentTerminal = this.recentTerminal.filter((c) => c.id !== call.id);
    this.recentTerminal.push({ ...call });
    if (this.recentTerminal.length > ClientToolHost.RECENT_TERMINAL_MAX) {
      this.recentTerminal.splice(0, this.recentTerminal.length - ClientToolHost.RECENT_TERMINAL_MAX);
    }
  }

  private installTool(descriptor: ClientToolDescriptor): RegisteredTool {
    const existing = this.installed.get(descriptor.name);
    if (existing) return existing;
    const tool = this.buildTool(descriptor);
    this.installed.set(descriptor.name, tool);
    this.deps.registerGlobalTool(tool);
    return tool;
  }

  private buildTool(descriptor: ClientToolDescriptor): RegisteredTool {
    const stream = descriptor.stream;
    if (!stream) {
      // 不传 timeoutMs：Host.invoke 的 timer 是唯一 TTL
      return createClientTool(descriptor, this.createInvoker(), {
        makeCallId: this.deps.makeCallId,
      });
    }
    const transport = this.deps.streamTransport;
    if (!transport) {
      throw new Error(
        `client tool "${descriptor.name}" declares stream but streamTransport is not configured`,
      );
    }
    const handleKey = stream.handleKey ?? (stream.direction === 'source' ? 'watchId' : 'playId');
    const openChannel = ({
      args,
      context,
    }: {
      args: Record<string, unknown>;
      context: { sessionId?: string };
    }) => {
      const sessionId = context.sessionId ?? (typeof args.sessionId === 'string' ? args.sessionId : '');
      if (!sessionId) {
        throw new Error('sessionId is required to open a client stream');
      }
      const route = this.deps.registry.resolveTarget(sessionId, descriptor.name);
      if (!route.ok) {
        throw new Error(route.hint ?? `cannot route client tool "${descriptor.name}"`);
      }
      return {
        sessionId,
        clientInstanceId: route.clientInstanceId,
        toolCallId: typeof args.toolCallId === 'string' ? args.toolCallId : undefined,
        sampleHint: typeof args.sampleHint === 'string' ? args.sampleHint : undefined,
      };
    };
    if (stream.direction === 'stop') {
      return createStreamStopTool(descriptor, { transport, handleKey });
    }
    if (stream.direction === 'source') {
      return createSourceStreamTool(descriptor, { transport, openChannel, handleKey });
    }
    return createSinkStreamTool(descriptor, { transport, openChannel, handleKey });
  }
}

/**
 * delivery 型调用：投递即完成，不等 UI 挂载回执。
 *
 * 判定按**名字**（产品契约，不随客户端 descriptor 漂移）：send_file 恒为
 * delivery（文件 release 已持久化，用户回到会话即可从 FileCard/历史重建看到）；
 * html_ui 仅 mode='form' 是用户输入型（真等人），其余（display）为 delivery。
 * photo_capture 等 device 型永远等用户。客户端把 send_file/html_ui 注册成
 * device/consent 型不改变其投递语义——这两个名字的语义由 Host 拥有。
 */
function isDeliveryCall(name: ClientToolName, args: Record<string, unknown>): boolean {
  if (name === 'send_file') return true;
  if (name === 'html_ui') return args.mode !== 'form';
  return false;
}

/** delivery 型的完成结果：结果 =「已写入会话」，不含「是否被看过」 */
function deliveryOutcome(call: ClientToolCall): ClientToolCallOutcome {
  const data: Record<string, unknown> = { delivered: true };
  if (call.fileRef) {
    data.fileId = call.fileRef.fileId;
    data.name = call.fileRef.name;
    data.mime = call.fileRef.mime;
    data.sizeBytes = call.fileRef.sizeBytes;
  }
  return { status: 'ok', result: { kind: 'value', data } };
}

function publicCall(call: ClientToolCall): Record<string, unknown> {
  return {
    id: call.id,
    name: call.name,
    sessionId: call.sessionId,
    runId: call.runId,
    agentId: call.agentId,
    args: call.args,
    state: call.state,
    targetClientInstanceId: call.targetClientInstanceId,
    outcome: call.outcome,
    completedByPrincipalId: call.completedByPrincipalId,
    assetId: call.assetId,
    fileRef: call.fileRef,
    processing: call.processing,
    createdAt: call.createdAt,
    ttlAt: call.ttlAt,
  };
}
