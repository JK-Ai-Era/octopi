/**
 * 审计读回面回归钉（集成页「发送记录」数据源，review del-0421ec40 #6）。
 *
 * 红线：
 * 1) limit 钳位：负数/0 不得绕过上限反取/全取（#2）；
 * 2) detail 白名单：code/codeHash/salt 等未授权键绝不透出，嵌套对象/数组不透（#7）；
 * 3) 坏行跳过：非对象 JSON（null/数字/数组）与缺字段行不炸整条时间线（#8）；
 * 4) 非常规文件（目录/悬空符号链接）拒绝且错误串不含服务器路径（#9/#26）；
 * 5) 缺文件如实空数组（不是错误）。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readNotificationAudit,
  appendNotificationAudit,
} from '@octopi-agent/gateway/gateway/notification-audit.js';

describe('readNotificationAudit（审计只读投影）', () => {
  let home: string;
  let auditPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'octopi-audit-read-'));
    mkdirSync(join(home, 'audit'), { recursive: true });
    auditPath = join(home, 'audit', 'notifications.jsonl');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('缺文件如实返回空数组（不抛错、不装有数据）', () => {
    expect(readNotificationAudit(auditPath)).toEqual([]);
  });

  it('坏行/非对象行跳过不炸整条（null/数字/数组/缺字段）', () => {
    writeFileSync(
      auditPath,
      [
        JSON.stringify({ ts: 1, type: 'pairing_issued', endpointId: 'e1' }),
        'null',
        '123',
        '[1,2]',
        '{"ts":"not-a-number","type":"x"}',
        'not json at all',
        JSON.stringify({ ts: 2, type: 'pairing_verified', endpointId: 'e2' }),
        '',
      ].join('\n'),
      'utf8',
    );
    const rows = readNotificationAudit(auditPath);
    expect(rows.map((r) => r.type)).toEqual(['pairing_issued', 'pairing_verified']);
  });

  it('limit 钳位：负数/0/小数/Infinity 不得绕过上限（#2 红线）', () => {
    for (let i = 0; i < 10; i += 1) {
      appendNotificationAudit(auditPath, { type: 'pairing_issued', endpointId: `e${i}` });
    }
    // 负数与 0 曾把 slice(-limit) 打穿成全量/反取：钳到 1 条（尾部最新）
    expect(readNotificationAudit(auditPath, -1)).toHaveLength(1);
    expect(readNotificationAudit(auditPath, 0)).toHaveLength(1);
    expect(readNotificationAudit(auditPath, -100000)).toHaveLength(1);
    // NaN → 走缺省 200（非"钳到 1"）：与省略参数等价
    expect(readNotificationAudit(auditPath, Number.NaN)).toHaveLength(10);
    expect(readNotificationAudit(auditPath)).toHaveLength(10);
    // 正常值取尾部 N 条
    expect(readNotificationAudit(auditPath, 3)).toHaveLength(3);
    expect(readNotificationAudit(auditPath, 1000)).toHaveLength(10);
  });

  it('detail 白名单：未授权键（code/codeHash/salt）与嵌套对象绝不透出（#7 红线）', () => {
    writeFileSync(
      auditPath,
      `${JSON.stringify({
        ts: 1,
        type: 'pairing_code_mismatch',
        endpointId: 'e1',
        detail: {
          code: 'LEAK',
          codeHash: 'LEAK',
          codeSalt: 'LEAK',
          changed: 'name,target',
          attempts: 3,
          nested: { inner: 'LEAK' },
          arr: ['LEAK'],
        },
      })}\n`,
      'utf8',
    );
    const [row] = readNotificationAudit(auditPath);
    const flat = JSON.stringify(row);
    expect(flat).not.toContain('LEAK');
    expect(row.detail).toEqual({ changed: 'name,target', attempts: 3 });
  });

  it('非常规文件拒绝且错误串不含服务器路径（#9/#26 红线）', () => {
    const dirPath = join(home, 'audit', 'notifications.jsonl');
    mkdirSync(dirPath, { recursive: true });
    expect(() => readNotificationAudit(dirPath)).toThrow(/refusing to read non-regular file/);
    try {
      readNotificationAudit(dirPath);
    } catch (err) {
      expect(String(err)).not.toContain(home);
    }
  });

  it('悬空符号链接拒绝（lstat 识破，不静默当空，#9）', () => {
    const linkPath = join(home, 'audit', 'link.jsonl');
    symlinkSync(join(home, 'audit', 'nowhere.jsonl'), linkPath);
    expect(() => readNotificationAudit(linkPath)).toThrow(/refusing to read non-regular file/);
  });
});
