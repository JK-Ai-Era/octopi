/**
 * 会话实例分配 —— 「对话键」≠「会话实例 id」
 *
 * 渠道键控（buildSessionKey）产出的是*逻辑对话身份*（peer/chat 的确定性键），
 * 而 sessionId 是*物理实例*身份：删除封存后 id 永不复用（归档注册表以 sessionId
 * 为主键，`entry_exists` 拒绝覆盖）。若把键直接当实例 id，删除后同键新消息会
 * 复活同 id 会话，与回收站封存行撞车——热库活会话 + 在册同 id 行 = 删除/归档/
 * 恢复三向死锁（2026-12-17 实测事故）。
 *
 * 分配规则（单源在此，禁止调用方各自拼号）：
 * - 同键有存活实例 → 续聊编号最大的活实例（时间线上的现行会话；封存后恢复的
 *   旧副本视为历史快照，不接管对话）
 * - 无活实例且键本身未封存/未被占用 → 用键原名（首个实例保持可读 id）
 * - 键已封存（或正在删除）→ 递增改号 `键#2`、`键#3`…取最小可用号
 */

/** 实例占用查询（网关注入 store/注册表/deleting 集合；测试注入假件） */
export interface SessionInstanceLookup {
  /** 热库存在该 id 的会话 */
  isLive(sessionId: string): Promise<boolean>;
  /** 归档注册表存在该 id 的封存行（archived/trashed，任意 phase） */
  isSealed(sessionId: string): Promise<boolean>;
  /** 正在删除/封存中（admission 期间不允许再落此 id，OP-WEB-3 互斥） */
  isDeleting(sessionId: string): boolean;
}

/** 递增改号扫描上限（超出即 fail-loud，不静默返回错误 id） */
const MAX_INSTANCE_NUMBER = 500;

/**
 * 派生实例后缀形态（`键#2`、`键#3`…）。该命名空间为分配器保留：
 * 显式 id（createSession / 客户端点名）不允许此形态，防止与派生实例撞号
 * （否则显式 `X#2` 会被当键 X 的 #2 实例续聊/占用）。
 *
 * @param sessionId - 待检 id
 * @returns 是否形如派生实例后缀
 */
export function isDerivedInstanceId(sessionId: string): boolean {
  return /#\d+$/.test(sessionId);
}

/**
 * 派生键的实例分配。
 *
 * @param desiredKey - 键控产出的确定性对话键（不含 `#N` 改号后缀）
 * @param lookup - 占用查询
 * @returns 可安全实例化的会话 id（活实例续聊 or 新号）
 * @throws 扫描超上限（病态数据）——宁可报错也不返回可能撞车的 id
 */
export async function allocateDerivedSessionId(
  desiredKey: string,
  lookup: SessionInstanceLookup,
): Promise<string> {
  // 续聊优先：同键活实例取编号最大者（base 记 #1）；正在删除的实例不续
  let latestLive: string | undefined;
  for (let n = 1; n <= MAX_INSTANCE_NUMBER; n += 1) {
    const candidate = candidateId(desiredKey, n);
    if (!lookup.isDeleting(candidate) && (await lookup.isLive(candidate))) {
      latestLive = candidate;
    }
  }
  if (latestLive) return latestLive;

  // 新实例：base 未封存/未占用则保持可读原名；已封存（或删除中）则递增改号
  for (let n = 1; n <= MAX_INSTANCE_NUMBER; n += 1) {
    const candidate = candidateId(desiredKey, n);
    if (lookup.isDeleting(candidate)) continue;
    if (await lookup.isSealed(candidate)) continue;
    if (await lookup.isLive(candidate)) continue;
    return candidate;
  }
  throw new Error(
    `session_instance_exhausted: no free instance id for key "${desiredKey}" within #${MAX_INSTANCE_NUMBER}`,
  );
}

/**
 * 显式 id（客户端点名会话）的准入裁决：不改号、不猜——
 * 已删除/删除中一律拒绝（fail-loud），新建只认从未用过的 id。
 *
 * @param sessionId - 客户端点名的会话 id
 * @param lookup - 占用查询
 * @returns ok = 续聊/新建可用；deleted = 已封存（应拒收并提示开新会话）；deleting = 删除中
 */
export async function resolveExplicitSessionId(
  sessionId: string,
  lookup: SessionInstanceLookup,
): Promise<'ok' | 'deleted' | 'deleting'> {
  if (lookup.isDeleting(sessionId)) return 'deleting';
  if (await lookup.isSealed(sessionId)) return 'deleted';
  return 'ok';
}

/** 第 n 个实例 id：#1 = 键原名（保持首实例可读性），#N = `键#N` */
function candidateId(key: string, n: number): string {
  return n === 1 ? key : `${key}#${n}`;
}
