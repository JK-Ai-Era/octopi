import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allKnown,
  contactHistoryPath,
  isKnownContact,
  loadContactHistory,
  recordContact,
  saveContactHistory,
  CONTACT_HISTORY_WINDOW_MS,
} from '../plugins/email/contacts.mjs';
import { appendSendAudit, countRecentSends, resolveSendAuditPath } from '../plugins/email/send-audit.mjs';
import {
  collectRecipients,
  evaluateSendDecision,
  isExecutableAttachment,
  resolveGuardrails,
  resolveSendConfirmMode,
} from '../plugins/email/send-guard.mjs';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

describe('send-guard · resolveSendConfirmMode', () => {
  it('账号级 > 全局 > 缺省 recipients-known；非法值 fail-loud', () => {
    expect(resolveSendConfirmMode({})).toBe('recipients-known');
    expect(resolveSendConfirmMode({ pluginConfig: { sendConfirm: 'always' } })).toBe('always');
    expect(
      resolveSendConfirmMode({ pluginConfig: { sendConfirm: 'always' }, options: { sendConfirm: 'never' } }),
    ).toBe('never');
    expect(() => resolveSendConfirmMode({ options: { sendConfirm: 'yolo' } })).toThrow(/invalid/);
  });
});

describe('send-guard · resolveGuardrails', () => {
  it('缺省兜底、逐键覆盖、非法值 fail-loud', () => {
    expect(resolveGuardrails(undefined).maxRecipients).toBe(5);
    expect(resolveGuardrails({ maxRecipients: 2 }).maxRecipients).toBe(2);
    expect(resolveGuardrails({ maxRecipients: 2 }).ratePerHour).toBe(30);
    expect(() => resolveGuardrails({ maxRecipients: 0 })).toThrow(/positive integer/);
    expect(() => resolveGuardrails({ ratePerHour: 1.5 })).toThrow(/positive integer/);
  });
});

describe('send-guard · 附件判定', () => {
  it('可执行扩展名大小写不敏感；collectRecipients 聚合 to+cc+bcc', () => {
    expect(isExecutableAttachment('payload.EXE')).toBe(true);
    expect(isExecutableAttachment('run.bat')).toBe(true);
    expect(isExecutableAttachment('report.pdf')).toBe(false);
    expect(
      collectRecipients({ to: ['a@x.com'], cc: ['b@x.com'], bcc: ['c@x.com'] }),
    ).toEqual(['a@x.com', 'b@x.com', 'c@x.com']);
    expect(collectRecipients({})).toEqual([]);
  });
});

describe('send-guard · 授权矩阵（arch/email.md §5 第二级）', () => {
  const known = () => true;
  const none = () => false;

  it('recipients-known + 全部已知 → allow', () => {
    const r = evaluateSendDecision({ mode: 'recipients-known', recipients: ['a@x.com'], isKnown: known });
    expect(r.decision).toBe('allow');
    expect(r.reasons).toEqual([]);
    expect(r.escalated).toBe(false);
  });

  it('recipients-known + 未知收件人 → confirm（理由含 unknown）', () => {
    const r = evaluateSendDecision({ mode: 'recipients-known', recipients: ['a@x.com', 'b@y.com'], isKnown: none });
    expect(r.decision).toBe('confirm');
    expect(r.reasons.join(' ')).toMatch(/unknown recipients/);
  });

  it('always + 全部已知 → confirm（每发必批）', () => {
    const r = evaluateSendDecision({ mode: 'always', recipients: ['a@x.com'], isKnown: known });
    expect(r.decision).toBe('confirm');
    expect(r.reasons.join(' ')).toMatch(/mode=always/);
  });

  it('never + 未知收件人 → allow（never 不看收件人身份）', () => {
    const r = evaluateSendDecision({ mode: 'never', recipients: ['stranger@y.com'], isKnown: none });
    expect(r.decision).toBe('allow');
  });

  it('护栏升格优先于模式：never 也 confirm；recipients-known 全 known 也 confirm', () => {
    const byRecipients = evaluateSendDecision({
      mode: 'never',
      recipients: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com'],
      isKnown: none,
    });
    expect(byRecipients.decision).toBe('confirm');
    expect(byRecipients.escalated).toBe(true);

    const byExecutable = evaluateSendDecision({
      mode: 'recipients-known',
      recipients: ['a@x.com'],
      isKnown: known,
      attachmentNames: ['invoice.pdf', 'payload.exe'],
    });
    expect(byExecutable.decision).toBe('confirm');
    expect(byExecutable.reasons.join(' ')).toMatch(/executable attachment/);

    const bySize = evaluateSendDecision({
      mode: 'recipients-known',
      recipients: ['a@x.com'],
      isKnown: known,
      attachmentBytes: 26 * 1024 * 1024,
    });
    expect(bySize.decision).toBe('confirm');

    const byRate = evaluateSendDecision({
      mode: 'recipients-known',
      recipients: ['a@x.com'],
      isKnown: known,
      recentSends: { lastHour: 30, lastDay: 40 },
    });
    expect(byRate.decision).toBe('confirm');
    expect(byRate.reasons.join(' ')).toMatch(/rate limit/);
  });

  it('unattended + always → deny fail-loud（无审批者拒绝并记账）', () => {
    const r = evaluateSendDecision({
      mode: 'always',
      recipients: ['a@x.com'],
      isKnown: known,
      unattended: true,
    });
    expect(r.decision).toBe('deny');
    expect(r.reasons.join(' ')).toMatch(/unattended/);
    expect(r.reasons.join(' ')).toMatch(/fail-loud/);
  });

  it('unattended + 升格（护栏触发）→ deny；unattended + recipients-known 全 known 无升格 → 照常 allow', () => {
    const escalated = evaluateSendDecision({
      mode: 'never',
      recipients: ['a@x.com'],
      isKnown: none,
      attachmentNames: ['run.bat'],
      unattended: true,
    });
    expect(escalated.decision).toBe('deny');

    const auto = evaluateSendDecision({
      mode: 'recipients-known',
      recipients: ['a@x.com'],
      isKnown: known,
      unattended: true,
    });
    expect(auto.decision).toBe('allow');
  });
});

describe('contacts · 已知往来人', () => {
  it('白名单：精确地址 / @域名 / 裸域名三种写法', () => {
    const contacts = { allow: ['Friend@X.com', '@corp.com', 'partner.org'] };
    expect(isKnownContact(contacts, 'friend@x.com', NOW)).toBe(true);
    expect(isKnownContact(contacts, 'me@sub.corp.com', NOW)).toBe(true);
    expect(isKnownContact(contacts, 'boss@partner.org', NOW)).toBe(true);
    expect(isKnownContact(contacts, 'stranger@y.com', NOW)).toBe(false);
  });

  it('历史 180 天内算已知、过期不算；recordContact 顺带清过期', () => {
    const fresh = { 'a@x.com': NOW - DAY };
    expect(isKnownContact({ history: fresh }, 'a@x.com', NOW)).toBe(true);
    const stale = { 'a@x.com': NOW - CONTACT_HISTORY_WINDOW_MS - DAY };
    expect(isKnownContact({ history: stale }, 'a@x.com', NOW)).toBe(false);

    const next = recordContact(stale, ['b@x.com'], NOW);
    expect(Object.keys(next)).toEqual(['b@x.com']);
    expect(allKnown({ history: next }, ['b@x.com'], NOW)).toBe(true);
    expect(allKnown({ history: next }, ['b@x.com', 'c@x.com'], NOW)).toBe(false);
  });

  it('历史 round-trip：save/load；损坏 fail-loud 不清零授权依据', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'contacts-'));
    await saveContactHistory(dir, 'email-work', { 'a@x.com': NOW });
    expect(await loadContactHistory(dir, 'email-work')).toEqual({ 'a@x.com': NOW });
    expect(await loadContactHistory(dir, 'missing')).toEqual({});

    const path = contactHistoryPath(dir, 'email-work');
    await writeFile(path, '{ broken json', 'utf8');
    await expect(loadContactHistory(dir, 'email-work')).rejects.toThrow(/corrupt/);
  });
});

describe('send-audit · 审计写侧（并轨 notifications.jsonl 形状）+ 独立计数', () => {
  it('append 一行 {ts,type,endpointId,detail}（0600）；计数独立文件数对窗口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'audit-'));
    const stateDir = join(dir, 'state');
    const path = join(dir, 'audit', 'notifications.jsonl');
    await appendSendAudit(
      path,
      {
        type: 'email_send',
        endpointId: 'email-work',
        detail: {
          to: 'a@x.com',
          subject: '周报',
          excerpt: '本周完成…',
          decision: 'confirm',
          escalated: true,
          reasons: 'unknown recipients: a@x.com',
          approver: 'user',
          result: 'sent',
          messageId: '<m1@x>',
        },
      },
      NOW,
    );
    const raw = await readFile(path, 'utf8');
    const line = JSON.parse(raw.trim());
    expect(line.ts).toBe(NOW);
    expect(line.type).toBe('email_send');
    expect(line.endpointId).toBe('email-work');
    expect(line.detail.result).toBe('sent');
    expect(line.detail.excerpt).toBe('本周完成…');
    const st = await stat(path);
    expect(st.mode & 0o777).toBe(0o600);

    // 独立计数（H3）：与审计解耦，窗口数对；坏行跳过不炸
    const { recordSendCount } = await import('../plugins/email/send-audit.mjs');
    await recordSendCount(stateDir, 'email-work', NOW);
    await recordSendCount(stateDir, 'email-work', NOW - 2 * 60 * 60 * 1000);
    expect(await countRecentSends(stateDir, 'email-work', NOW + 60_000)).toEqual({
      lastHour: 1,
      lastDay: 2,
    });
    expect(await countRecentSends(stateDir, 'email-work', NOW + 3 * 60 * 60 * 1000)).toEqual({
      lastHour: 0,
      lastDay: 2,
    });
    expect(await countRecentSends(stateDir, 'missing', NOW)).toEqual({ lastHour: 0, lastDay: 0 });

    process.env.OCTOPI_HOME = dir;
    try {
      expect(resolveSendAuditPath()).toBe(`${dir}/audit/notifications.jsonl`);
    } finally {
      delete process.env.OCTOPI_HOME;
    }
    expect(resolveSendAuditPath('/tmp/x.jsonl')).toBe('/tmp/x.jsonl');
  });
});
