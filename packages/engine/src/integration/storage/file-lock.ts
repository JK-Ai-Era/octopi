/**
 * 跨进程 advisory 文件锁 — sessions.json 元索引 RMW 的进程间互斥（arch/multi-tenancy.md §9.1-14）
 *
 * 背景：`withMetaLock` 的进程内串行队列挡不住 gateway 与 run-serve 子进程同写一份
 * `sessions.json`——read-modify-write 跨进程读旧写旧丢条目（数据文件不丢，元索引丢）。
 * 本模块在 RMW 整段外加一把**跨进程**互斥锁：同一时刻只有一个进程执行
 * read → mutate → write。
 *
 * 实现（Node 24 无原生 flock）：
 * - **占有**：内容先落按写唯一的 tmp，`link(tmp, lock)` 原子挂名（EEXIST = 他人持有）。
 *   锁文件一出现即带完整归属内容，不存在「已创建未写完」的半截态。
 * - **释放**：归属校验（锁内容 pid = 本进程）后 unlink；活持有者的锁不会被任何回收
 *   路径换手，校验与删除之间无竞态。
 * - **回收**（持有者崩溃）：mtime 超龄且持有 pid 死 → 在 `${lockPath}.reclaim` O_EXCL
 *   守卫内**二次校验**后 unlink。守卫串行化回收者，二次校验把「判定陈旧」与「删除」
 *   绑成一步——两个进程同时回收同一把死锁时，删除的不可能是对方刚占有的新锁
 *   （评审 A-1 的 unlink ABA 竞态）。
 *
 * 前提声明（与 atomic-tmp 同域）：正确性成立域是**单机**——pid 存活性判定只在同机
 * 可信；多机共享同一 OCTOPI_HOME（P2 拓扑）时本原语不够，届时随 P2-1 session-serve
 * 换真锁服务。已知残余（显式声明，勿当已闭）：
 * (a) 死进程 pid 被新进程复用时陈旧锁暂不可回收，占有方在 `ACQUIRE_TIMEOUT_MS` 后
 *     fail-loud 报错（人工删锁文件），不静默绕锁写坏数据；
 * (b) reclaim 守卫自身的回收（守卫持有者恰好在守卫窗口内崩溃后被并发回收）仍是
 *     check-then-act，理论上存在与 (a) 同量级的三重交错窗口——守卫只在回收路径的
 *     毫秒级窗口内出现，触发需「守卫持有者崩溃 + 超龄 + 两回收者同窗」叠加。
 *
 * @module integration/storage/file-lock
 */

import { open, readFile, unlink, stat, link, writeFile } from 'node:fs/promises';
import { atomicTmpPath } from './atomic-tmp.js';

/** 锁文件陈旧阈值（持有方崩溃后最长阻塞上界；正常 RMW 持锁为毫秒级） */
const LOCK_STALE_MS = 10_000;

/** 占有等待上限：超时 fail-loud（拒绝带病写；锁文件残留时人工处置） */
const ACQUIRE_TIMEOUT_MS = 10_000;

/** 占有重试间隔（含 ±50% 抖动防多等待方同拍重试） */
const RETRY_INTERVAL_MS = 20;

interface LockOwner {
  pid: number;
  at: number;
}

/**
 * pid 存活性：EPERM = 进程存在但不属当前用户，视为存活。
 *
 * @param pid - 持锁方 pid
 * @returns true = 存活（或不可判但存在）
 */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 尝试占有一次（link 原子挂名：锁一出现即带完整归属内容）。
 *
 * @param lockPath - 锁文件路径
 * @returns true = 占有成功；false = 他人持有
 * @throws 非 EEXIST 的文件系统错误（不残留锁文件；tmp 残留无害、不挡他人）
 */
async function tryAcquire(lockPath: string): Promise<boolean> {
  const tmpPath = atomicTmpPath(lockPath);
  await writeFile(tmpPath, JSON.stringify({ pid: process.pid, at: Date.now() } satisfies LockOwner));
  try {
    await link(tmpPath, lockPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  // 名字挂好后删 tmp：lockPath 与 tmp 同 inode，删 tmp 只去别名
  await unlink(tmpPath).catch(() => undefined);
  return true;
}

/**
 * 释放自有锁：归属校验（锁内容 pid = 本进程）后 unlink。
 * 活持有者的锁不会被回收路径换手（回收只删确认死亡的锁），校验与删除间无竞态。
 *
 * @param lockPath - 锁文件路径
 */
async function releaseOwned(lockPath: string): Promise<void> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, 'utf-8')) as Partial<LockOwner>;
    if (parsed.pid === process.pid) await unlink(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return; // 已不在（他人代删/从未挂上）：无锁可释
    // 非 ENOENT 不静默（评审 A-4）：锁释不掉会让后续写者超时 fail-loud，必须留痕
    console.warn(
      `[file-lock] release failed for ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 陈旧判定：mtime 超龄且持有方死亡/不可判为已死。
 * 持有方存活（含 EPERM）→ 不陈旧（哪怕超龄——慢盘/冻结进程不得被拆锁）；
 * 锁内容不可解析（外部残留半截文件）→ 仅在 mtime 超龄后按无主。
 *
 * @param lockPath - 锁文件路径
 * @param staleMs - 陈旧阈值 ms
 * @returns true = 可回收
 */
async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  let ageMs: number;
  try {
    ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
  } catch {
    return false; // 已不在：调用方下轮 tryAcquire
  }
  if (ageMs < staleMs) return false;

  let owner: LockOwner | null = null;
  try {
    const parsed = JSON.parse(await readFile(lockPath, 'utf-8')) as Partial<LockOwner>;
    if (typeof parsed.pid === 'number') owner = { pid: parsed.pid, at: Number(parsed.at) };
  } catch {
    owner = null;
  }
  return !(owner && pidAlive(owner.pid));
}

/**
 * 陈旧锁回收：O_EXCL 守卫内二次校验后 unlink。
 *
 * 守卫把并发回收者串行化；二次校验把「判定陈旧」与「删除」绑成一步——守卫内唯一
 * 能换手锁的途径是回收者（被守卫排除）或死者 release（死者不会动锁），所以二次
 * 校验后 unlink 删的必然是那把死锁，不可能是他人刚占有的新锁（评审 A-1）。
 * 守卫残留回收（守卫持有者崩溃）按同规则（超龄 + pid 死）删守卫，残余竞态见模块头。
 *
 * @param lockPath - 锁文件路径
 * @param staleMs - 陈旧阈值 ms
 * @returns 是否执行了回收
 */
async function stealIfStale(lockPath: string, staleMs: number): Promise<boolean> {
  if (!(await isStale(lockPath, staleMs))) return false;

  const guardPath = `${lockPath}.reclaim`;
  // 守卫残留回收（无再上层守卫；残余窗口显式声明于模块头）：超龄 + 持有者死
  if (!(await tryAcquire(guardPath))) {
    if (await isStale(guardPath, staleMs)) {
      await unlink(guardPath).catch(() => undefined);
    }
    return false;
  }
  try {
    // 二次校验（守卫内）：锁仍在、仍陈旧、持有者仍死，才允许删
    if (!(await isStale(lockPath, staleMs))) return false;
    await unlink(lockPath);
    return true;
  } finally {
    await releaseOwned(guardPath);
  }
}

/**
 * 持锁执行临界区。
 *
 * @param lockPath - 锁文件路径（建议 `${target}.lock`）
 * @param fn - 临界区（read-modify-write 整段）
 * @param opts - 时序覆盖（非部署旋钮，协议时序保护；可注入便于测试）
 * @returns fn 的结果
 * @throws 占有超时（fail-loud，拒绝无锁写入）或 fn 抛错（锁仍会释放）
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts?: {
    /** 陈旧锁阈值 ms（默认 10_000） */
    staleMs?: number;
    /** 占有等待上限 ms（默认 10_000） */
    timeoutMs?: number;
    /** 重试间隔 ms（默认 20，实际 ±50% 抖动） */
    retryIntervalMs?: number;
  },
): Promise<T> {
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS;
  const timeoutMs = opts?.timeoutMs ?? ACQUIRE_TIMEOUT_MS;
  const retryIntervalMs = opts?.retryIntervalMs ?? RETRY_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await tryAcquire(lockPath)) break;
    await stealIfStale(lockPath, staleMs);
    if (await tryAcquire(lockPath)) break;
    if (Date.now() >= deadline) {
      throw new Error(
        `file lock acquire timed out after ${timeoutMs}ms: ${lockPath} ` +
          `(holder may have crashed with pid reuse; remove the lock file if no writer is running)`,
      );
    }
    await new Promise((r) =>
      setTimeout(r, retryIntervalMs * (0.75 + Math.random() * 0.5)),
    );
  }
  try {
    return await fn();
  } finally {
    await releaseOwned(lockPath);
  }
}
