/**
 * LiveRunTracker — 在途 Run 现场快照（盲窗 overlay 数据源）
 *
 * 聚合 WS 扇出口的 run 事件，回答「此刻这个会话的 Run 正在做什么」：
 * 流式中的正文/思考、当前工具批次的执行态。供 messages API 附带 `live` 快照，
 * 让浏览器刷新 / 切换会话后能恢复「最后一条未定形消息」的运行态（已定形消息由
 * 转录增量落盘保证在盘）。
 *
 * 关键时序：工具结果消息在**整批工具全部结束**后才由 Loop 一次性写入转录
 * （agent-loop 按 toolCalls 原序组装后 push 一条 tool 消息），runner 在下一个
 * loop 事件（下一个 step.start / 流式事件）前才把消息同步落盘。因此批内某个
 * 工具 `tool.exec.end` 后到整批完成前，结果只在 live 现场里——overlay 必须
 * 保留「本批次已结束但尚未入转录」的工具，不能像 running 列表那样直接删掉，
 * 否则这期间刷新/切会话会丢已完成工具卡片。
 *
 * 生命周期与 Run 事件绑定：终态事件（engine.end / aborted / engine.error /
 * interrupted）即清除。纯逻辑、无 IO，可单测。
 */

/** 工具在 live 快照中的状态（缺省 running 兼容旧数据） */
export type LiveRunToolStatus = 'running' | 'success' | 'error';

/** 本批次内的工具（start 后进入，end 后保留至批次边界/run 终态） */
export interface LiveRunTool {
  toolCallId: string;
  name: string;
  args?: unknown;
  /** 行动简述（args.purpose） */
  purpose?: string;
  startedAt: number;
  /** 工具状态；running 表示仍在执行，success/error 表示已结束但结果消息可能尚未入转录 */
  status?: LiveRunToolStatus;
  /** 已结束工具的结果（成功/失败内容；展示投影） */
  result?: unknown;
  /** 已结束工具的错误文本（status=error） */
  error?: string;
  /** 结束时刻（tool.exec.end 事件时间戳） */
  endedAt?: number;
}

/** 在途 Run 现场快照（messages API 的 `live` 字段形状） */
export interface LiveRunOverlay {
  /** 'tools' = 有工具在跑；'streaming' = 正在吐 token；'waiting' = Run 活跃但暂无输出 */
  status: 'streaming' | 'tools' | 'waiting';
  /** 当前未定形 assistant 消息的流式正文（定形即入转录，overlay 清零） */
  streamingContent: string;
  streamingReasoning: string;
  /** 仍在执行的工具 */
  runningTools: LiveRunTool[];
  /** 本批次已结束但结果尚未入转录的工具（与 runningTools 同属当前批次） */
  completedTools?: LiveRunTool[];
  /** 快照内最近一次事件的服务端时间（合成条目的显示时间基准） */
  capturedAt?: number;
}

interface LiveRunEntry {
  status: LiveRunOverlay['status'];
  streamingContent: string;
  streamingReasoning: string;
  /** 当前工具批次（按 start 顺序）；已结束的保留到下一个 step 边界 */
  tools: Map<string, LiveRunTool>;
  lastEventAt?: number;
}

function isRunning(tool: LiveRunTool): boolean {
  return (tool.status ?? 'running') === 'running';
}

function toOverlay(entry: LiveRunEntry): LiveRunOverlay {
  const all = [...entry.tools.values()];
  const runningTools = all.filter(isRunning);
  const completedTools = all.filter((t) => !isRunning(t));
  return {
    status: entry.status,
    streamingContent: entry.streamingContent,
    streamingReasoning: entry.streamingReasoning,
    runningTools,
    ...(completedTools.length > 0 ? { completedTools } : {}),
    ...(entry.lastEventAt !== undefined ? { capturedAt: entry.lastEventAt } : {}),
  };
}

export class LiveRunTracker {
  private readonly runs = new Map<string, LiveRunEntry>();

  /**
   * 消费一个 run 事件，更新会话现场。
   *
   * @param sessionId - 会话 id（event.sessionId 缺失时由调用方回退 sessionKey）
   * @param event - WS 扇出口事件（type + data + timestamp）
   */
  observe(sessionId: string, event: { type: string; data?: Record<string, unknown>; timestamp?: number }): void {
    if (!sessionId) return;
    const existed = this.runs.has(sessionId);
    const entry = this.runs.get(sessionId) ?? {
      status: 'waiting' as const,
      streamingContent: '',
      streamingReasoning: '',
      tools: new Map<string, LiveRunTool>(),
    };
    const touchedAt = typeof event.timestamp === 'number' ? event.timestamp : Date.now();

    switch (event.type) {
      case 'engine.start':
        // 新 run 边界：整现场复位（上一 Run 的终态事件若丢失，不得把旧工具/旧正文
        // 遗留给新 Run——会话内 Run 之间互不继承）
        entry.streamingContent = '';
        entry.streamingReasoning = '';
        entry.tools.clear();
        entry.status = 'waiting';
        entry.lastEventAt = touchedAt;
        break;

      case 'llm_stream_delta': {
        const delta = String(event.data?.delta ?? '');
        if (delta) entry.streamingContent += delta;
        // 新 LLM 输出 = 上一工具批次的消息已在前一循环顶部增量落盘，批次现场收口
        entry.tools.clear();
        entry.status = 'streaming';
        entry.lastEventAt = touchedAt;
        break;
      }

      case 'llm_thinking_delta': {
        const delta = String(event.data?.delta ?? '');
        if (delta) entry.streamingReasoning += delta;
        entry.tools.clear();
        entry.status = 'streaming';
        entry.lastEventAt = touchedAt;
        break;
      }

      case 'model.call.start':
        // 新一轮 LLM：上一条 assistant 已定形入转录，overlay 不得再展示旧正文
        entry.streamingContent = '';
        entry.streamingReasoning = '';
        entry.status = 'waiting';
        entry.lastEventAt = touchedAt;
        break;

      case 'step.start':
        // step_start 由 runner 在本次 loop 事件对应的转录增量落盘之后才 yield：
        // 上一工具批次的 tool 消息此刻已在盘，批次现场可以清掉
        entry.tools.clear();
        entry.streamingContent = '';
        entry.streamingReasoning = '';
        entry.status = 'waiting';
        entry.lastEventAt = touchedAt;
        break;

      case 'tool.exec.start': {
        const toolCallId = String(event.data?.toolCallId ?? '');
        if (toolCallId) {
          const argsObj = event.data?.args as Record<string, unknown> | undefined;
          entry.tools.set(toolCallId, {
            toolCallId,
            name: String(event.data?.toolName ?? 'unknown'),
            args: event.data?.args,
            purpose: argsObj && typeof argsObj.purpose === 'string' ? argsObj.purpose : undefined,
            startedAt: event.timestamp ?? Date.now(),
            status: 'running',
          });
        }
        // assistant 消息（含 tool_calls）已定形入转录：清流式缓冲防重复渲染
        entry.streamingContent = '';
        entry.streamingReasoning = '';
        entry.status = 'tools';
        entry.lastEventAt = touchedAt;
        break;
      }

      case 'tool.exec.end': {
        const toolCallId = String(event.data?.toolCallId ?? '');
        if (toolCallId) {
          const prev = entry.tools.get(toolCallId);
          const isError = Boolean(event.data?.isError ?? event.data?.hasError);
          const purposeFromEnd =
            typeof event.data?.purpose === 'string' ? event.data.purpose : undefined;
          const endedAt = event.timestamp ?? Date.now();
          entry.tools.set(toolCallId, {
            toolCallId,
            name: String(event.data?.toolName ?? prev?.name ?? 'unknown'),
            args: prev?.args ?? event.data?.args,
            purpose: purposeFromEnd ?? prev?.purpose,
            startedAt: prev?.startedAt ?? endedAt,
            status: isError ? 'error' : 'success',
            result: event.data?.result,
            ...(isError ? { error: String(event.data?.result ?? 'Tool failed') } : {}),
            endedAt,
          });
        }
        const runningCount = [...entry.tools.values()].filter(isRunning).length;
        entry.status = runningCount > 0 ? 'tools' : 'waiting';
        entry.lastEventAt = touchedAt;
        break;
      }

      case 'step.end': {
        const phase = event.data?.phase;
        // step.end 之后进入下一个边界（pre_tools 尚无工具；final 之后本批已收口），
        // 清掉残留工具现场，避免下一轮步骤边界前把它们当"未入转录"重复合成
        entry.tools.clear();
        entry.status = phase === 'pre_tools' ? 'tools' : 'waiting';
        // 与 ConversationAdapter.step.end 同语义：assistant 消息已定形入转录，
        // 流式缓冲必须清空——否则 overlay 会把已定形正文再合成一条 streaming 气泡
        // （重复渲染），followUp 续轮还会把两轮正文粘连。
        entry.streamingContent = '';
        entry.streamingReasoning = '';
        entry.lastEventAt = touchedAt;
        break;
      }

      case 'engine.end':
      case 'aborted':
      case 'engine.error':
      case 'interrupted':
        // Run 终态：现场作废（后续可见性由落盘转录接管）。
        // model.call.error 不在此列：provider 级错误可被 fallback/retry 恢复，
        // Run 仍在途，清现场会让 overlay 永久消失。
        this.runs.delete(sessionId);
        return;

      default:
        // 无关事件不动现场；也不得为非活跃会话建条目（防系统级广播等垃圾累积）
        if (!existed) return;
        entry.lastEventAt = touchedAt;
        break;
    }

    this.runs.set(sessionId, entry);
  }

  /** 取在途 Run 现场；Run 不活跃（或从未开始）返回 undefined */
  get(sessionId: string): LiveRunOverlay | undefined {
    const entry = this.runs.get(sessionId);
    return entry ? toOverlay(entry) : undefined;
  }

  /** 清除会话现场（会话删除 / 会话切换收尾用） */
  clear(sessionId: string): void {
    this.runs.delete(sessionId);
  }
}
