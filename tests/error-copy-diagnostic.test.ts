/**
 * 诊断 ID 稳定性契约（OP-WEB-6）：
 * - 写入侧已发号（文本内嵌 `诊断 ID：xxx`）→ 提取原 ID（与网关日志对账）
 * - 无内嵌 ID → 按错误文本稳定派生（同一条错误跨渲染恒同 ID，禁随机发号）
 */
import { describe, expect, test } from 'vitest';
import {
  diagnosticIdFor,
  extractDiagnosticId,
  makeDiagnosticId,
} from '@octopi-agent/engine/config-admin/error-copy.js';

describe('diagnosticIdFor', () => {
  test('提取写入侧内嵌 ID（与日志对账同源）', () => {
    const id = makeDiagnosticId();
    const raw = `HTTP 400: group_partial: seal failed 诊断 ID：${id}`;
    expect(diagnosticIdFor(raw)).toBe(id);
    expect(extractDiagnosticId(raw)).toBe(id);
    expect(extractDiagnosticId('no embedded id here')).toBeUndefined();
  });

  test('无内嵌 ID 时稳定派生：同文本恒同 ID，异文本不同', () => {
    const raw = 'HTTP 409: session_running: cannot delete "s1"';
    expect(diagnosticIdFor(raw)).toBe(diagnosticIdFor(raw));
    expect(diagnosticIdFor(raw).startsWith('h-')).toBe(true);
    expect(diagnosticIdFor(raw)).not.toBe(diagnosticIdFor(`${raw} `));
  });
});
