/**
 * 顶层 `effectPolicy.privilegedAck` 读写（elevated 启动声明的配置面）。
 *
 * 单一事实源：init 向导（services 步知情确认）与 serve 启动闸门的交互确认
 * 共用本模块的读写实现——daemon 只认顶层（同 `<top>` 口径），agent 块内的
 * privilegedAck 是该块自己的 jail=none / escalation=full 范围级表态，不经此模块。
 *
 * 写入**委派 FileConfigService**（config 写回单源，不自建第二条写路径）：
 * 写前按 loadConfig 同管线校验（.env 装载 → 展开 → 迁移 → 校验）、乐观锁 hash
 * 比对捕获并发修改、自动备份 + tmp+rename 原子写（保权限 + fsync）。
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { computeConfigHash } from '@octopi-agent/engine/config-admin/patch.js';
import { ConfigConflictError } from '@octopi-agent/engine/config-admin/port.js';
import { loadOctopiEnvFile } from '@octopi-agent/engine/config-admin/env.js';
import { expandEnvPlaceholders } from '../config.js';
import { FileConfigService } from '../config-service.js';
import { getOctopiHome } from '../init.js';

/**
 * 顶层 effectPolicy.privilegedAck 读取（elevated 启动闸门的声明面；daemon 只认顶层，同 `<top>` 口径）。
 * 解析口径与 loadConfig 对齐：raw 解析失败时回退「展开 `${ENV}` 后解析」（只读，无 round-trip 问题）。
 *
 * @param configPath - 配置文件路径
 * @returns 声明字符串；缺失/损坏按「未声明」处理（落盘路径会 fail-loud）
 */
export function readTopLevelPrivilegedAck(configPath: string): string | undefined {
  try {
    let text: string;
    try {
      text = readFileSync(configPath, 'utf8');
    } catch {
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // 未加引号占位符形态：展开后与 loadConfig 同口径认声明（读侧无 round-trip 风险）
      raw = JSON.parse(expandEnvPlaceholders(text));
    }
    const ack = (raw as { effectPolicy?: { privilegedAck?: unknown } }).effectPolicy?.privilegedAck;
    return typeof ack === 'string' && ack.trim() ? ack : undefined;
  } catch {
    // 吞掉读取/解析失败（文件缺失或损坏）——按「未声明」处理；损坏配置会在落盘/启动路径 fail-loud
    return undefined;
  }
}

/**
 * 把 privileged 声明写进顶层 effectPolicy（启动闸门的显式表态；值表达「用户在本机确认」）。
 *
 * 写回走 FileConfigService（与 config-service/WebUI 同一条写路径）：写前按 loadConfig
 * 同管线全量校验（.env 装载 → 展开 → 迁移 → 校验；不写坏文件、不误拒 legacy 配置）、
 * 乐观锁 hash 比对（并发修改显式报错，绝不静默覆盖）、落盘前自动备份 + 原子写。
 * 带引号的 `${ENV}` 占位符与既有键原样保留（只补 privilegedAck 一个键）。
 *
 * @param configPath - 配置文件路径
 * @param ack - 声明值（任意非空字符串）
 * @throws 配置不可解析 / 未加引号占位符无法安全 round-trip / 根节点或 effectPolicy 形态非法 /
 *   校验拒绝 / 并发冲突时抛错，盘上内容不变
 */
export async function writePrivilegedAckDeclaration(configPath: string, ack: string): Promise<void> {
  // .env 先于 ${ENV} 展开装载（同 loadConfig 的时机约束）——否则未 loadConfig 的进程
  // （serve start --port 提前返回 / init 向导）展开为空、校验误拒
  loadOctopiEnvFile(getOctopiHome());

  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`privileged_ack: 配置读取失败（${String(e)}）——未写盘 / config read failed — nothing written`);
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (parseErr) {
    // raw 不可解析：展开后可解析 ⇒ 未加引号的 ${ENV} 占位符——round-trip 会破坏占位符，拒绝自动改写
    let expandable = false;
    try {
      JSON.parse(expandEnvPlaceholders(text));
      expandable = true;
    } catch {
      // 展开后仍不可解析：配置确实损坏，走下方统一报错
    }
    if (expandable) {
      throw new Error(
        'privileged_ack: 配置含未加引号的 ${ENV} 占位符——无法安全自动改写（round-trip 会破坏占位符），未写盘；请手动在顶层 effectPolicy 添加 privilegedAck / ' +
          'config contains unquoted ${ENV} placeholders — cannot auto-rewrite safely (round-trip would break them), nothing written; add top-level effectPolicy.privilegedAck manually',
      );
    }
    throw new Error(
      `privileged_ack: 配置读取/解析失败（${String(parseErr)}）——未写盘 / config parse failed — nothing written`,
    );
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    throw new Error('privileged_ack: 配置不是 JSON 对象——未写盘 / config root is not a JSON object — nothing written');
  }

  const admin = new FileConfigService({ configPath });
  try {
    const result = await admin.write((raw) => {
      const ep = raw.effectPolicy;
      if (ep !== undefined && (typeof ep !== 'object' || ep === null || Array.isArray(ep))) {
        throw new Error(
          'privileged_ack: effectPolicy 不是对象——未写盘 / effectPolicy is not an object — nothing written',
        );
      }
      raw.effectPolicy = { ...((ep as Record<string, unknown>) ?? {}), privilegedAck: ack };
    }, computeConfigHash(text));
    // 未知键告警随写回上抛（同 config-service 口径）：不阻断但绝不静默
    for (const warning of result.warnings) {
      console.warn(`[config] ${warning}`);
    }
  } catch (e) {
    if (e instanceof ConfigConflictError) {
      throw new Error(
        'privileged_ack: 配置文件在确认期间被其他进程修改——未写盘（请重试或手动添加 privilegedAck）/ ' +
          'config was modified by another process during the confirmation — nothing written (retry or add privilegedAck manually)',
      );
    }
    throw e;
  }
}
