/**
 * ChannelMessageSource — Integration 适配
 *
 * 将 ChannelMessage 转为 Trigger 并 dispatch。
 * 协议解耦在 Integration；Harness 只见 Trigger（arch/agent-runtime.md）。
 */

import { randomUUID } from 'node:crypto';
import type { ChannelMessage } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import type { AgentRuntime } from '@octopi-agent/engine/harness/activation/runtime.js';
import type { Trigger } from '@octopi-agent/engine/harness/activation/types.js';
import { isThinkingLevel } from '@octopi-agent/core/types/thinking-level.js';

export interface ChannelMessageSourceOptions {
  runtime: AgentRuntime;
  /** ChannelMessage → agentId；必填 */
  resolveAgentId: (msg: ChannelMessage) => string | undefined;
  /** ChannelMessage → sessionId */
  resolveSessionId: (msg: ChannelMessage) => string;
  /** 触发源归属租户（§9.1-6：渠道 bot 归属锚）；随 Trigger 传播进 run principal */
  tenantId?: string;
}

export function channelMessageToTrigger(
  msg: ChannelMessage,
  agentId: string,
  sessionId: string,
  tenantId?: string,
  /** 调用方附加 trigger 元数据——**收窄为 reply 一族**（review L4：Record 散开可覆盖
   *  source/attachments 等核心键；跨层契约不给放大能力） */
  extraMetadata?: Pick<NonNullable<Trigger['metadata']>, 'reply'>,
): Trigger {
  const modelOverride = msg.metadata?.model;
  // 消息级思考档位（UI 临时调档）：客户端可控，白名单校验后透传；非法值显式降级为不管理
  const rawThinkingLevel = msg.metadata?.thinkingLevel;
  let thinkingLevelOverride: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel | undefined;
  if (rawThinkingLevel !== undefined) {
    if (isThinkingLevel(rawThinkingLevel)) {
      thinkingLevelOverride = rawThinkingLevel;
    } else {
      console.warn(`[channel-message-source] ignoring invalid thinkingLevel: ${JSON.stringify(rawThinkingLevel)}`);
    }
  }
  const attachRefs = msg.metadata?.attachments;
  return {
    id: `trg-${randomUUID().slice(0, 12)}`,
    type: 'message',
    agentId,
    sessionId,
    ...(tenantId === undefined ? {} : { tenantId }),
    // E2 准入主体（T4b tenantId 同构传播）：可信身份（宿主入口填充），缺省不设
    ...(msg.userId === undefined ? {} : { userId: msg.userId }),
    timestamp: msg.timestamp,
    payload: {
      kind: 'user_message',
      content: msg.content,
      source: {
        channel: msg.channel,
        senderId: msg.senderId,
        senderName: msg.senderName,
        messageId: msg.id,
        conversationId: msg.conversationId,
      },
    },
    metadata: {
      source: `channel:${msg.channel}`,
      reason: 'channel_message',
      ...(modelOverride
        ? {
            modelOverride: String(modelOverride),
            ...(msg.metadata?.modelProvider
              ? { modelProvider: String(msg.metadata.modelProvider) }
              : {}),
          }
        : {}),
      ...(thinkingLevelOverride === undefined ? {} : { thinkingLevelOverride }),
      ...(Array.isArray(attachRefs) && attachRefs.length > 0
        ? { attachments: attachRefs as import('@octopi-agent/engine/harness/activation/types.js').TriggerAttachmentRef[] }
        : {}),
      ...(extraMetadata ?? {}),
    },
  };
}

/**
 * dispatch 一条通道消息（模型 A：await 至 Run 结束）。
 * onEvent 用于 Gateway 流式广播 / 捕获最终回复。
 */
export async function dispatchChannelMessage(
  options: ChannelMessageSourceOptions & {
    msg: ChannelMessage;
    /** 附加 trigger 元数据（回复关联 metadata.reply 等；批 B-2；收窄 reply 一族） */
    triggerMetadata?: Pick<NonNullable<import('@octopi-agent/engine/harness/activation/types.js').Trigger['metadata']>, 'reply'>;
    onEvent?: Parameters<AgentRuntime['dispatch']>[1] extends infer O
      ? O extends { onEvent?: infer F }
        ? F
        : never
      : never;
  },
): Promise<ReturnType<AgentRuntime['dispatch']>> {
  const { runtime, msg, resolveAgentId, resolveSessionId, onEvent, tenantId, triggerMetadata } = options;
  const agentId = resolveAgentId(msg);
  if (!agentId) {
    // 回执契约 = 恒发一次（liveness）；no_agent 的实际结果由上层 error/静默路径处理
    msg.delivery = 'run';
    msg.onDelivery?.('run');
    return { status: 'skipped', reason: 'no_agent' as const };
  }
  const sessionId = resolveSessionId(msg);
  const trigger = channelMessageToTrigger(msg, agentId, sessionId, tenantId, triggerMetadata);
  // 单一入口：dispatch 内部 offer；活跃 Run 接收即回执（早于 Run 结束）。
  // 拒绝/早退路径（runtime_stopped 等）也要回执一次（liveness），错误走 error 通道。
  let delivered = false;
  const result = await runtime.dispatch(trigger, {
    ...(onEvent ? { onEvent } : {}),
    onDelivery: (delivery) => {
      delivered = true;
      msg.delivery = delivery;
      msg.onDelivery?.(delivery);
    },
  });
  if (!delivered) {
    msg.delivery = 'run';
    msg.onDelivery?.('run');
  }
  return result;
}
