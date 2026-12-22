/**
 * 控制台准入密钥（http 渠道 `apiKeyRef`）读取原语 —— CLI 与 Web 向导共用。
 *
 * 背景：`initOctopi` 脚手架会生成随机 apiKey（B-1 拍板 secure-by-default），渠道文件
 * 只留引用形态（`${cred:…}` / `${VAR}`；init 走 `OCTOPI_HTTP_ACCESS_KEY` 落 `.env`）。
 * 用户无从知晓该钥，很多人也不知道该去哪里找——向导收尾必须把它亮出来。
 *
 * **两种 apiKey 不可混淆**（这是本模块存在的唯一理由）：
 * - http 渠道 `apiKeyRef` = **控制台准入密钥**，本模块读取、可以回显给用户。
 * - `choices.apiKey` / `models.providers[].apiKey` = **LLM provider 密钥**，绝不回显。
 * 两者的删除/回显口径完全不同，混用会把上游模型密钥泄漏到浏览器。
 *
 * 来源 = `~/.octopi/channels/` 真源（arch/channels-store.md）：`octopi.json channels[]`
 * 已退役（残留只告警、不读取），本模块绝不回读退役键——那会亮出一把**不再被强制**
 * 的假钥。生效值按 daemon 装配同口径展开（`readHttpChannelEntry` 单源）。
 *
 * @module
 */

import { readHttpChannelEntry } from './channel-http.js';

/**
 * 控制台准入密钥的判定结果。
 *
 * - `key`：已拿到可直接粘贴进登录页的生效值
 * - `env-ref`：配置是引用形态（`${VAR}` / `${cred:NAME}`）且当前环境解析不出——只能告知引用名
 * - `none`：未设 apiKey（无鉴权模式）
 * - `unreadable`：渠道文件损坏/不可读，无从判定（≠ none：坏文件不谎报「无密钥」）
 */
export type ConsoleAccessKey =
  | { kind: 'key'; value: string; source: string }
  | { kind: 'env-ref'; ref: string }
  | { kind: 'none' }
  | { kind: 'unreadable' };

/**
 * 读取控制台的准入密钥（http 渠道 apiKeyRef），按 daemon 口径展开引用。
 *
 * 只读、不写、不缓存——向导收尾时调用一次即可。渠道文件损坏不抛错：返回
 * `unreadable` 让调用方明说「读不到」，而不是谎报一个不存在的密钥。
 *
 * @param octopiHome - OCTOPI_HOME（channels/ 与凭证库所在）
 * @returns 判定结果（四态；调用方按 kind 分支文案，不假设一定有钥）
 */
export function readConsoleAccessKey(octopiHome: string): ConsoleAccessKey {
  const { entry, loadErrors } = readHttpChannelEntry(octopiHome);
  if (!entry) {
    // 无 http 条目：有渠道文件损坏时无从判定（坏文件 ≠ 无密钥），否则即无鉴权模式
    return loadErrors.length > 0 ? { kind: 'unreadable' } : { kind: 'none' };
  }
  const rawKey = entry.apiKeyRef;
  if (!rawKey) return { kind: 'none' };
  const value = entry.apiKey ?? '';
  // 展开后仍含 `${` = 引用解析不出（变量未设 / 凭证库缺该名 / 形态异常）——
  // 返回引用名而不是假钥；真正兜底的是空值判断，保留占位符判断以覆盖 `${}` 嵌套等异常形态
  if (!value || value.includes('${')) return { kind: 'env-ref', ref: rawKey };
  return { kind: 'key', value, source: rawKey };
}
