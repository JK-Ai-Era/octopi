/**
 * messaging tools — `send_message` agent 工具面（arch/outbound-messaging.md）
 *
 * 分工（对齐 jobs/tools.ts 同构）：
 * - **执行器** {@link executeMessageToolAction}：gateway 侧（sendViaEndpoint 单源发送链
 *   所在进程）执行——端点护栏（enabled/配对/限速）+ 出站记录（messageRef）。
 * - **工具定义** {@link createMessageToolDefinitions}：run 侧 RegisteredTool，handler 经
 *   {@link MessageToolBridge} 跨通道配对（notify `message_tool_call` →
 *   control `messageToolResult`）回到执行器。
 *
 * 安全语义（arch/outbound-messaging.md §7）：工具只能发往**已配对**端点（配对=发送授权）；
 * replyPolicy/acceptReplyFrom 是端点级人配安全姿态，工具参数只能收窄不能放大——
 * awaitReply 等时序参数（批 B）恒只进工具结果槽。
 *
 * 写面工具走既有 `tools.allow/ask/deny` 策略，per-agent 可关。
 */

import type { RegisteredTool, ToolExecutionContext } from '@octopi-agent/core/types.js';
import type { ReplyLogView } from './reply-log.js';

/** 发起来源（与 OutboundLog.kind 对齐；执行器侧落出站记录用） */
export type MessageToolAction = 'send' | 'read_replies';

/**
 * 跨通道配对桥：run 侧工具 handler → gateway 执行器。
 * 实现方走 `notify('message_tool_call')` + `control('messageToolResult')` 配对。
 */
export interface MessageToolBridge {
  call(
    action: MessageToolAction,
    args: Record<string, unknown>,
    context: { sessionId: string; agentId: string; abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

/** 执行器依赖（gateway 注入 sendViaEndpoint 单源发送链） */
export interface MessageToolDeps {
  /**
   * 经端点发送（护栏+出站记录在实现内）。
   *
   * @param endpointId - 端点 id
   * @param content - 发送内容
   * @param opts - 归属（发起会话）
   * @returns 出站记录（`ref` 即 messageRef）
   */
  send(
    endpointId: string,
    content: string,
    opts: { sentBySessionId?: string },
  ): Promise<{ ref: string }>;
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
    actor: { agentId: string; sessionId: string },
  ): Promise<{ replies: MessageToolReplyView[]; errors: string[] }>;
}

/** read_replies 返回面（脱敏后）：正文 + 展示名 + 去向留痕；路由 id 不出。
 *  单源 = `reply-log.toReplyLogView`（工具面与管理面同形状，防两处手抄漂移） */
export type MessageToolReplyView = ReplyLogView;

/**
 * 消息工具执行器（gateway 侧调用）：send / read_replies。
 *
 * @param action - 动作词位（'send' | 'read_replies'）
 * @param args - 工具入参（send: endpoint/content；read_replies: ref/endpointId/includeConsumed/limit）
 * @param actor - 调用者（run 侧 context；sessionId 进 messageRef 归属）
 * @param deps - 发送链/收件箱门面
 * @returns send = `{ messageRef, delivered }`（不回 target 等 PII）；
 *   read_replies = `{ replies, total }`（脱敏回复面）
 * @throws Error 入参非法或执行失败（端点护栏/adapter 错误原样上抛，如实回给模型）
 */
export async function executeMessageToolAction(
  action: MessageToolAction,
  args: Record<string, unknown>,
  actor: { agentId: string; sessionId: string },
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
  if (action !== 'send') {
    throw new Error(`message_tool_invalid_action: "${String(action)}" (only "send" / "read_replies" are supported)`);
  }
  const endpoint = args.endpoint;
  const content = args.content;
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
  const entry = await deps.send(endpoint.trim(), content, {
    sentBySessionId: actor.sessionId,
  });
  return { messageRef: entry.ref, delivered: true };
}

/**
 * 创建消息工具组（写面受 tools.allow/ask/deny 策略约束）。
 *
 * @param bridge - 跨通道配对桥（notify/control）
 * @returns RegisteredTool：send_message / read_replies
 */
export function createMessageToolDefinitions(bridge: MessageToolBridge): RegisteredTool[] {
  const call = (action: MessageToolAction) =>
    async (input: unknown, context?: ToolExecutionContext): Promise<unknown> =>
      bridge.call(action, (input ?? {}) as Record<string, unknown>, {
        sessionId: context?.sessionId ?? '',
        agentId: context?.agentId ?? '',
        ...(context?.abortSignal ? { abortSignal: context.abortSignal } : {}),
      });

  return [
    {
      definition: {
        name: 'send_message',
        description:
          'Send a message to a human through a configured notification endpoint (e.g. "endpoint-daily-report"). Endpoint ids are configured by the human in the Integrations page; only paired endpoints accept sends (pairing = send authorization). Returns immediately with a messageRef. Replies are handled by the endpoint\'s reply policy (inbox by default).',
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
