/**
 * messaging tools — `send_message` / `read_replies` / `list_endpoints` agent 工具面（arch/outbound-messaging.md）
 *
 * 分工（对齐 jobs/tools.ts 同构）：
 * - **执行器** {@link executeMessageToolAction}：gateway 侧（sendViaEndpoint 单源发送链
 *   所在进程）执行——端点护栏（enabled/配对/限速）+ 出站记录（messageRef）。
 * - **工具定义** {@link createMessageToolDefinitions}：run 侧 RegisteredTool，handler 经
 *   {@link MessageToolBridge} 跨通道配对（notify `message_tool_call` →
 *   control `messageToolResult`）回到执行器。
 *
 * 安全语义（arch/outbound-messaging.md §7）：工具只能发往**已授权**端点（授权模型按
 * 目标归属分野，arch/notification-endpoints.md §3.1：self=配对码预授权、peer=创建即授权
 * 且无人值守自动发送须 `allowUnattended` 显式同意——判据单源 `endpointSendAuthorized`）；
 * replyPolicy/acceptReplyFrom 是端点级人配安全姿态，工具参数只能收窄不能放大——
 * awaitReply 等时序参数（批 B）恒只进工具结果槽。`list_endpoints` 是只读发现面：
 * 按调用会话租户收口（tenantGateAllows 同源闸）且**不回 target 等 PII**（send_message
 * 返回面「不回 target」同一口径）。
 *
 * 写面工具走既有 `tools.allow/ask/deny` 策略，per-agent 可关。
 */

import type { RegisteredTool, ToolExecutionContext } from '@octopi-agent/core/types.js';
import type { ReplyLogView } from './reply-log.js';

/** 发起来源（与 OutboundLog.kind 对齐；执行器侧落出站记录用） */
export type MessageToolAction = 'send' | 'read_replies' | 'list_endpoints';

/** awaitReply 缺省超时（arch/outbound-messaging.md §1「缺省跟全局」的操作化单源；毫秒） */
export const DEFAULT_AWAIT_TIMEOUT_MS = 5 * 60_000;
/** await 挂起上限（资源占用收窄面；超限 fail-loud 拒绝，不静默钳制） */
export const MAX_AWAIT_TIMEOUT_MS = 60 * 60_000;
/** send_message 单次最多附件数（资源占用收窄面；超限 fail-loud 拒绝） */
export const MAX_SEND_ATTACHMENTS = 10;
/** send_message 单次最多结构化 @ 数（资源占用收窄面；超限 fail-loud 拒绝） */
export const MAX_SEND_MENTIONS = 20;

/**
 * 显式降级码（review L5：自由字符串拼错无类型拦截——收紧为联合）。
 * `converted_to_inbox` 为规格 §0 拍板词：降级消息的**引用回复**承诺进收件箱
 *（机制兑现：OutboundLogEntry.awaitDegraded → 路由层强制 inbox）。
 */
export type MessageToolDegraded =
  | 'channel_busy:converted_to_inbox'
  | 'single_flight_conflict:converted_to_inbox'
  | 'timeout:no_reply'
  | 'delivered_but_unaccounted'
  | 'released:before_reply';

/**
 * 跨通道配对桥：run 侧工具 handler → gateway 执行器。
 * 实现方走 `notify('message_tool_call')` + `control('messageToolResult')` 配对。
 */
export interface MessageToolBridge {
  call(
    action: MessageToolAction,
    args: Record<string, unknown>,
    context: {
      sessionId: string;
      agentId: string;
      abortSignal?: AbortSignal;
      /** 无人值守（ToolExecutionContext.unattended；判据单源 Runner 按 principal.actorType==='timer'） */
      unattended?: boolean;
    },
  ): Promise<unknown>;
}

/** 调用者身份（run 侧 context；sessionId 进 messageRef 归属、租户收口按发起会话） */
export interface MessageToolActor {
  agentId: string;
  sessionId: string;
  /** 无人值守（ToolExecutionContext.unattended 透传；sendable 与授权闸用） */
  unattended?: boolean;
}

/** 执行器依赖（gateway 注入 sendViaEndpoint 单源发送链） */
export interface MessageToolDeps {
  /**
   * 经端点发送（护栏+出站记录在实现内）。
   *
   * @param endpointId - 端点 id
   * @param content - 发送内容
   * @param opts - 归属（发起会话）+ await 时序（B-3）+ 无人值守标记（peer 端点
   *   `allowUnattended` 授权闸用，arch/notification-endpoints.md §3.1）
   * @returns messageRef + await 语义面：`reply`=答案（only await answered）；
   *   `reply: null`=超时显式「未回复」标注（绝不假完成）；`degraded`=显式降级
   *   （channel_busy / single_flight_conflict → converted_to_inbox）
   */
  send(
    endpointId: string,
    content: string,
    opts: {
      /** 调用方 agent（附件路径策略按该 agent 工作区解析；缺省不查工作区根） */
      agentId?: string;
      sentBySessionId?: string;
      awaitReply?: boolean;
      timeoutMs?: number;
      /** 无人值守发送（ToolExecutionContext.unattended 透传；判定见 endpointSendAuthorized） */
      unattended?: boolean;
      /**
       * 待发附件路径（原始入参；由执行器按发送会话的允许根做路径策略校验、
       * 解析为绝对路径后再交由 adapter 发送）。空数组/缺省 = 无附件。
       */
      attachments?: string[];
      /**
       * 结构化 @ 的 provider 原生用户 id（能力闸与 provider 映射在网关/适配器侧；
       * 绝不接受手写 `@username` 文本）。
       */
      mentions?: string[];
    },
  ): Promise<{
    ref: string;
    reply?: { content: string; via: 'reply-anchor' | 'auto-attributed' } | null;
    degraded?: MessageToolDegraded;
  }>;
  /**
   * 读回复收件箱（arch/outbound-messaging.md §5：agent 显式拉取面）。
   *
   * @param filter - 过滤（ref/endpointId/includeConsumed/limit）
   * @returns 回复记录（已脱敏：不含 senderId/conversationId 路由 id）
   */
  readReplies(
    filter: {
      ref?: string;
      endpointId?: string;
      includeConsumed?: boolean;
      limit?: number;
    },
    actor: MessageToolActor,
  ): Promise<{ replies: MessageToolReplyView[]; errors: string[] }>;
  /**
   * 列出可用通知端点（发现面，arch/outbound-messaging.md §1）。
   *
   * @param actor - 调用者（租户收口按发起会话归属；unattended 参与 sendable 判定）
   * @returns 端点视图（**不回 target 等 PII**）+ 损坏文件错误（fail-loud 上浮）
   */
  listEndpoints(actor: MessageToolActor): Promise<{ endpoints: MessageToolEndpointView[]; errors: string[] }>;
}

/** read_replies 返回面（脱敏后）：正文 + 展示名 + 去向留痕；路由 id 不出。
 *  单源 = `reply-log.toReplyLogView`（工具面与管理面同形状，防两处手抄漂移） */
export type MessageToolReplyView = ReplyLogView;

/**
 * list_endpoints 返回面（脱敏后）：端点辨识 + 可发状态；**target 等 PII 不出**
 *（send_message 返回面「不回 target」同一口径）。
 *
 * `sendable` 判定 = 端点护栏的静态资格面（enabled + 发送授权：self=已配对；
 * peer=创建即授权，无人值守调用还看 `allowUnattended`）；限速是发送时的
 * 动态拒绝，不在发现面预判。
 */
export interface MessageToolEndpointView {
  id: string;
  name: string;
  channel: string;
  enabled: boolean;
  /** 目标归属（self=配对授权；peer=创建即授权，arch/notification-endpoints.md §3.1） */
  targetMode: 'self' | 'peer';
  /** 无人值守自动发送同意（仅 peer 有意义；self 恒 false） */
  allowUnattended: boolean;
  /** 配对态（仅 self 承载；peer 恒 unpaired） */
  pairing: { state: 'unpaired' | 'pending' | 'paired' };
  /** 回复路由策略（端点级人配安全姿态） */
  replyPolicy: 'inbox' | 'trigger' | 'resume-origin';
  /** 回复者身份口径 */
  acceptReplyFrom: 'target-only' | 'anyone';
  /** 可发资格（enabled && 发送授权 && 发送租户闸谓词匹配）；false 时 `reason` 说明缺什么 */
  sendable: boolean;
  reason?:
    | 'endpoint_disabled'
    | 'endpoint_not_paired'
    | 'endpoint_unattended_denied'
    | 'tenant_mismatch';
}

/**
 * 消息工具执行器（gateway 侧调用）：send / read_replies / list_endpoints。
 *
 * @param action - 动作词位（'send' | 'read_replies' | 'list_endpoints'）
 * @param args - 工具入参（send: endpoint/content；read_replies: ref/endpointId/includeConsumed/limit；list_endpoints: 无）
 * @param actor - 调用者（run 侧 context；sessionId 进 messageRef 归属、租户收口按发起会话）
 * @param deps - 发送链/收件箱/端点发现门面
 * @returns send = `{ messageRef, delivered }`（不回 target 等 PII）；
 *   read_replies = `{ replies, total }`（脱敏回复面）；
 *   list_endpoints = `{ endpoints, total, errors }`（脱敏端点面，不回 target）
 * @throws Error 入参非法或执行失败（端点护栏/adapter 错误原样上抛，如实回给模型）
 */
export async function executeMessageToolAction(
  action: MessageToolAction,
  args: Record<string, unknown>,
  actor: MessageToolActor,
  deps: MessageToolDeps,
): Promise<unknown> {
  if (action === 'read_replies') {
    const ref = args.ref;
    const endpointId = args.endpointId;
    const limit = args.limit;
    const includeConsumed = args.includeConsumed;
    if (ref !== undefined && (typeof ref !== 'string' || ref.trim() === '')) {
      throw new Error('read_replies: ref must be a non-empty string when provided');
    }
    if (endpointId !== undefined && (typeof endpointId !== 'string' || endpointId.trim() === '')) {
      throw new Error('read_replies: endpointId must be a non-empty string when provided');
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)) {
      throw new Error('read_replies: limit must be a positive integer when provided');
    }
    // 严格闸（review L3）："true"/1 不静默当 false——布尔语义只认布尔
    if (includeConsumed !== undefined && typeof includeConsumed !== 'boolean') {
      throw new Error('read_replies: includeConsumed must be a boolean when provided');
    }
    const { replies, errors } = await deps.readReplies(
      {
        ...(typeof ref === 'string' ? { ref: ref.trim() } : {}),
        ...(typeof endpointId === 'string' ? { endpointId: endpointId.trim() } : {}),
        ...(includeConsumed === true ? { includeConsumed: true } : {}),
        ...(typeof limit === 'number' ? { limit } : {}),
      },
      actor,
    );
    return { replies, total: replies.length, errors };
  }
  if (action === 'list_endpoints') {
    // 零参发现面：入参拒收（显式传了东西=模型误解工具形状，fail-loud 帮它纠正）。
    // 严格对象校验（review L1）：null/数组/原始值不是合法零参——Object.keys(42) 会
    // 静默返回 [] 被当成合法零参放行，这里显式拒
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('list_endpoints: no arguments accepted (got a non-object value)');
    }
    const keys = Object.keys(args);
    if (keys.length > 0) {
      throw new Error(`list_endpoints: no arguments accepted (got: ${keys.join(', ')})`);
    }
    const { endpoints, errors } = await deps.listEndpoints(actor);
    return { endpoints, total: endpoints.length, errors };
  }
  if (action !== 'send') {
    throw new Error(
      `message_tool_invalid_action: "${String(action)}" (only "send" / "read_replies" / "list_endpoints" are supported)`,
    );
  }
  const endpoint = args.endpoint;
  const content = args.content;
  const awaitReply = args.awaitReply;
  const timeout = args.timeout;
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw new Error('send_message: endpoint is required (non-empty string)');
  }
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('send_message: content is required (non-empty string)');
  }
  if (actor.sessionId === '') {
    // 归属是 messageRef 契约字段（§1）：无归属宁可不发，不静默丢锚点（review L4）
    throw new Error('send_message: missing sessionId (messageRef attribution requires it)');
  }
  // await 时序参数严格闸（B-3）：布尔只认布尔、超时只认正有限数（毫秒）；
  // 超限 fail-loud 拒绝（上限 = 资源占用收窄面，不静默钳制）
  if (awaitReply !== undefined && typeof awaitReply !== 'boolean') {
    throw new Error('send_message: awaitReply must be a boolean when provided');
  }
  if (timeout !== undefined) {
    // review L5：timeout 不随 awaitReply 静默作废——组合无意义即显式拒绝
    if (awaitReply !== true) {
      throw new Error('send_message: timeout requires awaitReply=true');
    }
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw new Error('send_message: timeout must be a positive number of milliseconds when provided');
    }
    if (timeout > MAX_AWAIT_TIMEOUT_MS) {
      throw new Error(`send_message: timeout must be <= ${MAX_AWAIT_TIMEOUT_MS}ms (1h)`);
    }
  }
  // 附件入参闸：只收非空空路径字符串数组（路径策略校验在执行器/网关侧）
  let attachments: string[] | undefined;
  const rawAttachments = args.attachments;
  if (rawAttachments !== undefined) {
    if (!Array.isArray(rawAttachments)) {
      throw new Error('send_message: attachments must be an array of file path strings when provided');
    }
    if (rawAttachments.length === 0) {
      throw new Error('send_message: attachments must not be empty when provided');
    }
    if (rawAttachments.length > MAX_SEND_ATTACHMENTS) {
      throw new Error(`send_message: attachments supports at most ${MAX_SEND_ATTACHMENTS} files`);
    }
    attachments = rawAttachments.map((path, i) => {
      if (typeof path !== 'string' || path.trim() === '') {
        throw new Error(`send_message: attachments[${i}] must be a non-empty path string`);
      }
      return path.trim();
    });
  }
  // 结构化 @ 入参闸：非空字符串数组（provider id；能力闸/映射在网关/适配器侧）
  let mentions: string[] | undefined;
  const rawMentions = args.mentions;
  if (rawMentions !== undefined) {
    if (!Array.isArray(rawMentions)) {
      throw new Error('send_message: mentions must be an array of provider user id strings when provided');
    }
    if (rawMentions.length === 0) {
      throw new Error('send_message: mentions must not be empty when provided');
    }
    if (rawMentions.length > MAX_SEND_MENTIONS) {
      throw new Error(`send_message: mentions supports at most ${MAX_SEND_MENTIONS} ids`);
    }
    mentions = rawMentions.map((id, i) => {
      if (typeof id !== 'string' || id.trim() === '') {
        throw new Error(`send_message: mentions[${i}] must be a non-empty string`);
      }
      return id.trim();
    });
  }
  const result = await deps.send(endpoint.trim(), content, {
    ...(actor.agentId ? { agentId: actor.agentId } : {}),
    sentBySessionId: actor.sessionId,
    ...(actor.unattended === true ? { unattended: true } : {}),
    ...(awaitReply === true ? { awaitReply: true } : {}),
    ...(typeof timeout === 'number' ? { timeoutMs: Math.ceil(timeout) } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(mentions !== undefined ? { mentions } : {}),
  });
  return {
    messageRef: result.ref,
    delivered: true,
    ...(result.reply !== undefined ? { reply: result.reply } : {}),
    ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
    ...(attachments !== undefined ? { attachments: attachments.length } : {}),
    ...(mentions !== undefined ? { mentions: mentions.length } : {}),
  };
}

/**
 * 创建消息工具组（写面受 tools.allow/ask/deny 策略约束）。
 *
 * @param bridge - 跨通道配对桥（notify/control）
 * @returns RegisteredTool：list_endpoints / send_message / read_replies
 */
export function createMessageToolDefinitions(bridge: MessageToolBridge): RegisteredTool[] {
  const call = (action: MessageToolAction) =>
    async (input: unknown, context?: ToolExecutionContext): Promise<unknown> =>
      bridge.call(action, (input ?? {}) as Record<string, unknown>, {
        sessionId: context?.sessionId ?? '',
        agentId: context?.agentId ?? '',
        ...(context?.abortSignal ? { abortSignal: context.abortSignal } : {}),
        // 无人值守透传（判据单源 Runner 注入）：peer 端点 allowUnattended 授权闸用
        ...(context?.unattended === true ? { unattended: true } : {}),
      });

  return [
    {
      definition: {
        name: 'list_endpoints',
        description:
          'List the notification endpoints available to you (discovery for send_message): endpoint id, name, channel, and whether each endpoint currently accepts sends (enabled + send authorization). Recipient targets are not included. Use this before send_message when you need to pick an endpoint id.',
        parameters: {},
      },
      handler: call('list_endpoints'),
    },
    {
      definition: {
        name: 'send_message',
        description:
          'Send a message to a human through a configured notification endpoint (e.g. "endpoint-daily-report"). Endpoint ids are configured by the human in the Integrations page; only authorized endpoints accept sends (self-owned targets are authorized by pairing, third-party targets by explicit endpoint creation). Returns immediately with a messageRef unless awaitReply=true, in which case the call waits for the human\'s reply (it lands in the tool result only). Replies are handled by the endpoint\'s reply policy (inbox by default). On await timeout the result says so explicitly (reply: null) — replies arriving later go to the reply inbox.',
        parameters: {
          endpoint: {
            type: 'string',
            description: 'Notification endpoint id (e.g. endpoint-daily-report).',
            required: true,
          },
          content: {
            type: 'string',
            description: 'Message text to deliver.',
            required: true,
          },
          attachments: {
            type: 'array',
            items: { type: 'string', description: 'File path (workspace-relative or absolute within allowed roots)' },
            description:
              'Files to attach to the message (workspace-relative or absolute paths under the session workspace / attachments roots; blocked sensitive paths are rejected). The target channel must support attachments or the send fails explicitly. Up to 10 files.',
            required: false,
          },
          awaitReply: {
            type: 'boolean',
            description:
              'Wait for the human\'s reply and return it in this tool result (default false = send and return immediately). If the channel is busy or another question is already pending on this conversation, the wait is explicitly degraded to the reply inbox instead of blocking.',
            required: false,
          },
          mentions: {
            type: 'array',
            items: { type: 'string', description: 'Provider-native user id (e.g. Feishu open_id)' },
            description:
              'Structured @ mentions by provider-native user id (the channel maps them to its mention API; never write @name text yourself). The target channel must support structured mentions or the send fails explicitly. Up to 20 ids; requires a text body.',
            required: false,
          },
          timeout: {
            type: 'number',
            description:
              'How long to wait for the reply, in milliseconds (default 300000 = 5min, max 3600000 = 1h). Only meaningful with awaitReply=true; on timeout the result reports "no reply" explicitly.',
            required: false,
          },
        },
      },
      handler: call('send'),
    },
    {
      definition: {
        name: 'read_replies',
        description:
          'Read replies from the reply inbox (replies to messages you sent via send_message / job notifications). By default returns only unconsumed inbox replies; set includeConsumed=true to also see replies already claimed by a pending question or dispatched as new runs. Explicitly pull replies to act on them.',
        parameters: {
          ref: {
            type: 'string',
            description: 'Filter by the outbound messageRef (msg-*) the replies are anchored to.',
            required: false,
          },
          endpointId: {
            type: 'string',
            description: 'Filter by notification endpoint id.',
            required: false,
          },
          includeConsumed: {
            type: 'boolean',
            description: 'Include replies already claimed/dispatched (default: false, inbox only).',
            required: false,
          },
          limit: {
            type: 'number',
            description: 'Maximum replies to return (newest first).',
            required: false,
          },
        },
      },
      handler: call('read_replies'),
    },
  ];
}
