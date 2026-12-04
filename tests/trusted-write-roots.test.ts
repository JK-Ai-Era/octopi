/**
 * 受信写根（trusted write roots）测试
 *
 * 规格：arch/trusted-write-roots.md
 * 核心断言：grant 内 protected 写 → medium（warn 放行），而不是 critical；
 * 默认（无 grant）零变化；读不降级；denylist 优先；shell 无 journal 不降级。
 */

import { describe, it, expect } from 'vitest';
import {
  evaluateRisk,
  matchTrustedWriteRoot,
  protectedWriteGuidance,
} from '@octopi-agent/engine/harness/governance/security/risk-evaluator.js';
import { DefaultToolCallRiskPolicy } from '@octopi-agent/engine/harness/governance/security/default-risk-policy.js';
import type { ToolCall } from '@octopi-agent/core/types.js';

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `t-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args };
}

const FILE_WRITE = (p: string) => call('file_write', { path: p, content: 'x' });
const FILE_EDIT = (p: string) => call('file_edit', { path: p, old_string: 'a', new_string: 'b' });
const FILE_READ = (p: string) => call('file_read', { path: p });
const SHELL = (cmd: string) => call('shell', { command: cmd });

describe('受信写根 — 降级判定', () => {
  const grant = { transactionRoots: ['/etc/nginx'] };

  it('1. grant 内 file_write → medium（不是 critical / high）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
    expect(d.level).not.toBe('critical');
    expect(d.level).not.toBe('high');
  });

  it('2. 无 grant → 仍 critical（默认零变化）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
  });

  it('3. 读 protected 不被 grant 提升/改变（仍 medium 仅记录）', () => {
    const d = evaluateRisk(FILE_READ('/etc/os-release'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
    // 读不应带写指引
    const guided = d.factors.filter((f) => f.guidance);
    expect(guided).toHaveLength(0);
  });

  it('4. grant /etc/nginx 不覆盖 /etc/passwd（段边界，非子串）', () => {
    expect(matchTrustedWriteRoot('/etc/passwd', ['/etc/nginx'])).toBeNull();
    const d = evaluateRisk(FILE_WRITE('/etc/passwd'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('critical');
  });

  it('4b. grant /etc/nginx 不匹配 /etc/nginx-evil（前缀边界）', () => {
    expect(matchTrustedWriteRoot('/etc/nginx-evil/x.conf', ['/etc/nginx'])).toBeNull();
  });

  it('5. denylist 优先：grant /etc 但 denylist /etc/nginx/** → 仍 critical', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), {
      trustedWrite: {
        transactionRoots: ['/etc'],
        pathDenylist: ['/etc/nginx/**'],
        shellReversible: true,
      },
    });
    expect(d.level).toBe('critical');
  });

  it('6. shell 无 journal（shellReversible=false）→ 不降级（sed 判 unknown 亦非 critical 放行）', () => {
    // 注意：`sed -i` 目前不在 WRITE_COMMANDS，命中「未知命令」→ unknown → guard 放行。
    // 这是既有缺陷（见 arch/trusted-write-roots.md §8 的发现记录），本测试只锁
    // 「降级没有把它错误地变成 medium」。用 tee 锁真正的 critical 路径。
    const d = evaluateRisk(SHELL('tee /etc/nginx/nginx.conf'), {
      trustedWrite: { ...grant, shellReversible: false },
    });
    expect(d.level).toBe('critical');
  });

  it('7. shell 有 journal → 降级生效（sed 的 unknown 通道优先则保持 unknown）', () => {
    const d = evaluateRisk(SHELL('sed -i "s/a/b/" /etc/nginx/nginx.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    // sed 命中「未知命令」→ unknown 通道优先于 medium（既有 M3 规则：
    // unknown 不许被 low/medium 掩护吞掉）。断言降级没把 critical 变成 medium。
    expect(d.level).not.toBe('critical');
  });

  it('7b. shell 重定向写 grant 内、有 journal → medium', () => {
    const d = evaluateRisk(SHELL('echo x > /etc/nginx/conf.d/a.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('8. file_edit 走同一路径（grant 内 → medium）', () => {
    const d = evaluateRisk(FILE_EDIT('/etc/nginx/conf.d/site.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('9. 降级后描述带 grant 标注（审计可见）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    const text = d.factors.map((f) => f.description).join(' ');
    expect(text).toContain('受信写根降级');
    expect(text).toContain('/etc/nginx');
  });

  it('10. 无结构化路径的 critical 因子不降级（不猜）', () => {
    // rm -rf 目标为变量 → unknown/high，不是 critical；用 file_write 无 path 验证不猜
    const d = evaluateRisk(call('file_write', { content: 'x' }), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('low'); // 无路径参数 → 非路径操作，不升级
  });

  it('11. 相对路径按 cwd 解析后判定', () => {
    const d = evaluateRisk(FILE_WRITE('nginx/nginx.conf'), {
      cwd: '/etc',
      trustedWrite: { transactionRoots: ['/etc/nginx'], shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('12. 子路径命中（grant /etc/nginx，写 conf.d 下文件）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/conf.d/a.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('13d. 不经 undo log 的写工具不降级（git_restore / git_commit / file_rmdir）', () => {
    // 可逆性判据是「是否经 ToolFileEffects」，不是 toolKind。
    // git_restore 直接写盘（git-tools.ts:621），无法用我们的 undo 撤销。
    for (const name of ['git_restore', 'git_commit', 'file_rmdir', 'file_mkdir']) {
      const d = evaluateRisk(
        call(name, { path: '/etc/x', from: '/etc/y', to: '/etc/z' }),
        { trustedWrite: { transactionRoots: ['/etc'], shellReversible: true } },
      );
      expect(d.level, `${name} 不应降级`).toBe('critical');
    }
  });

  it('13b. grant 不得洗白 unknown（critical + unknown 同批 → 保持 critical）', () => {
    // computeOverallRisk 规则：有 unknown 且 maxLevel<high → 整体 unknown（放行）。
    // 若 grant 把 critical 降成 medium，unknown 会胜出 → 变成放行。必须守住。
    const d = evaluateRisk(SHELL('echo x > /etc/nginx/a.conf; weirdcmd --flag'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('critical');
    // 对照：不降级时同样是 critical（防止"靠 grant 洗白"）
    expect(evaluateRisk(SHELL('echo x > /etc/nginx/a.conf; weirdcmd --flag')).level).toBe('critical');
  });

  it('13c. 无 unknown 时 grant 正常降级（不误伤）', () => {
    const d = evaluateRisk(SHELL('echo x > /etc/nginx/a.conf'), {
      trustedWrite: { ...grant, shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('13. file_copy 不降级（rename/copy 可能指向目录，不记账——评审 #3）', () => {
    const granted = evaluateRisk(
      call('file_copy', { from: '/etc/passwd', to: '/etc/nginx/x' }),
      { trustedWrite: { ...grant, shellReversible: true } },
    );
    // to 在 grant 内，但 file_copy 不在可逆白名单（目录 copy 不可逆）→ 仍 critical
    expect(granted.level).toBe('critical');

    const outside = evaluateRisk(
      call('file_copy', { from: '/etc/passwd', to: '/etc/shadow' }),
      { trustedWrite: { ...grant, shellReversible: true } },
    );
    expect(outside.level).toBe('critical');
  });
});

describe('受信写根 — 评审回归（安全要害）', () => {
  const grant = { transactionRoots: ['/etc/nginx'] };

  it('R1. shell 绝对路径含 .. 不得命中 grant（评审 #1）', () => {
    // 字面上 `/etc/nginx/../ssh/authorized_keys` 以 `/etc/nginx/` 开头，
    // 归一化后目标其实是 /etc/ssh/...（grant 外）
    for (const cmd of [
      'tee /etc/nginx/../ssh/authorized_keys',
      'echo x > /etc/nginx/../ssh/x',
      'cp /tmp/a /etc/nginx/../ssh/b',
    ]) {
      const d = evaluateRisk(SHELL(cmd), {
        trustedWrite: { ...grant, shellReversible: true },
      });
      expect(d.level, cmd).toBe('critical');
    }
  });

  it('R2. denylist 用合法根相对形态时生效（评审 #2）', () => {
    // schema 契约：根相对 glob，无前导 /、无 .. 段（validateDenyPattern）
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), {
      trustedWrite: {
        transactionRoots: ['/etc'],
        pathDenylist: ['nginx/**'],
        shellReversible: true,
      },
    });
    expect(d.level).toBe('critical');  // denylist 命中，grant /etc 不得翻案
  });

  it('R2b. denylist 通配形态（*.pem）也生效', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/server.pem'), {
      trustedWrite: {
        transactionRoots: ['/etc'],
        pathDenylist: ['*.pem'],
        shellReversible: true,
      },
    });
    expect(d.level).toBe('critical');
  });

  it('R3. priv_exec 有 grant + shellJournal 也不降级（无记账，评审 #3）', () => {
    const d = evaluateRisk(
      call('priv_exec', { cmd: '/bin/rm', args: ['/etc/nginx/x'] }),
      { trustedWrite: { ...grant, shellReversible: true } },
    );
    expect(d.level).toBe('critical');
  });

  it('R4. 畸形 TrustedWriteContext 不导致放行（评审 #7 fail-closed）', () => {
    // 库调用方手搓 ctx：非字符串条目 → 匹配时抛错 → 必须回落原判定（critical）
    const d = evaluateRisk(FILE_WRITE('/etc/nginx/nginx.conf'), {
      trustedWrite: {
        transactionRoots: [42 as unknown as string],
        shellReversible: true,
      },
    });
    expect(d.level).toBe('critical');
  });
});

describe('受信写根 — 自愈提示（规格 §2.5）', () => {
  it('14. protected 写 factor 带 guidance，且点名 file_write / file_edit', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/passwd'));
    const g = d.factors.find((f) => f.guidance)?.guidance ?? '';
    expect(g).toContain('file_write');
    expect(g).toContain('file_edit');
    expect(g).toContain('shellJournal');
  });

  it('15. guidance 随 reason 回传（构建后描述含操作指引）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/passwd'));
    expect(d.reason).toContain('操作指引');
  });

  it('15b. 指引文案短于 240 字符（run-agent 回传上限）', () => {
    // 240 是 SECURITY_DESC_MAX_CHARS；guidance 若不前置会被截掉
    expect(protectedWriteGuidance('/etc/nginx/nginx.conf').length).toBeLessThan(240);
  });
});

describe('受信写根 — policy 层投影（规格 §8.1 对称性）', () => {
  it('16. DefaultToolCallRiskPolicy 投影 path/pathOp/guidance 不丢', () => {
    const policy = new DefaultToolCallRiskPolicy({
      trustedWrite: { transactionRoots: ['/etc/nginx'], shellReversible: true },
    });
    const result = policy.assess(FILE_WRITE('/etc/nginx/nginx.conf'));
    expect(result.level).toBe('medium');
    const f = result.factors.find((x) => x.path === '/etc/nginx/nginx.conf');
    expect(f).toBeDefined();
    expect(f?.pathOp).toBe('write');
    expect(f?.guidance).toBeDefined();
  });

  it('17. setTrustedWrite 运行时开启后立即生效', () => {
    const policy = new DefaultToolCallRiskPolicy({ cwd: '/tmp' });
    expect(policy.assess(FILE_WRITE('/etc/nginx/nginx.conf')).level).toBe('critical');

    policy.setTrustedWrite({ transactionRoots: ['/etc/nginx'], shellReversible: true });
    expect(policy.assess(FILE_WRITE('/etc/nginx/nginx.conf')).level).toBe('medium');
  });

  it('18. setTrustedWrite(undefined) 关闭降级（回到 critical）', () => {
    const policy = new DefaultToolCallRiskPolicy({
      trustedWrite: { transactionRoots: ['/etc/nginx'], shellReversible: true },
    });
    expect(policy.assess(FILE_WRITE('/etc/nginx/nginx.conf')).level).toBe('medium');

    policy.setTrustedWrite(undefined);
    expect(policy.assess(FILE_WRITE('/etc/nginx/nginx.conf')).level).toBe('critical');
  });
});

describe('SEC-17 — 就地编辑命令不得绕过路径分级', () => {
  it('19. sed -i 写保护路径 → critical（原为 unknown 直接放行）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /etc/nginx/nginx.conf"), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
    const f = d.factors.find((x) => x.path === '/etc/nginx/nginx.conf');
    expect(f?.pathOp).toBe('write');
    expect(f?.guidance).toBeDefined();
  });

  it('20. perl -pi 写保护路径 → critical', () => {
    const d = evaluateRisk(SHELL("perl -pi -e 's/a/b/' /etc/hosts"), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
  });

  it('20b. perl -i.bak（带备份后缀）同样识别', () => {
    const d = evaluateRisk(SHELL("perl -i.bak -pe 's/a/b/' /etc/hosts"), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
  });

  it('21. dd of= 写保护路径 → critical', () => {
    const d = evaluateRisk(SHELL('dd if=/dev/zero of=/etc/evil bs=1 count=1'), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
    expect(d.factors.some((f) => f.path === '/etc/evil' && f.pathOp === 'write')).toBe(true);
  });

  it('22. awk -i inplace 写保护路径 → critical', () => {
    const d = evaluateRisk(SHELL("awk -i inplace '{print}' /etc/hosts"), { cwd: '/tmp' });
    expect(d.level).toBe('critical');
  });

  it('23. sed -i 写凭证目录 → high（与 file_write 同档）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /Users/jk/.ssh/config"), { cwd: '/tmp' });
    expect(d.level).toBe('high');
  });

  it('24. sed -i 写普通路径 → 不抬高（low）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /tmp/x.conf"), { cwd: '/tmp' });
    expect(d.level).toBe('low');
  });

  it('25. 无 -i 的 sed 是只读，判 low（不再落 unknown）', () => {
    const d = evaluateRisk(SHELL("sed -n '1p' /etc/hosts"), { cwd: '/tmp' });
    expect(d.level).toBe('low');
  });

  it('26. 无 inplace 的 awk 是只读，判 low', () => {
    const d = evaluateRisk(SHELL("awk '{print}' /etc/hosts"), { cwd: '/tmp' });
    expect(d.level).toBe('low');
  });

  it('27. sed -i 在 grant 内 → 降级为 medium（与 file 通道同权）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /etc/nginx/nginx.conf"), {
      cwd: '/tmp',
      trustedWrite: { transactionRoots: ['/etc/nginx'], shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('28. sed -i 在 grant 内但无 shellJournal → 不降级（仍 critical）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /etc/nginx/nginx.conf"), {
      cwd: '/tmp',
      trustedWrite: { transactionRoots: ['/etc/nginx'] },
    });
    expect(d.level).toBe('critical');
  });

  it('29. dd of= 在 grant 内 → 降级为 medium', () => {
    const d = evaluateRisk(SHELL('dd if=/dev/zero of=/etc/nginx/x bs=1 count=1'), {
      cwd: '/tmp',
      trustedWrite: { transactionRoots: ['/etc'], shellReversible: true },
    });
    expect(d.level).toBe('medium');
  });

  it('30. denylist 优先于 grant（sed -i 也不得翻案）', () => {
    const d = evaluateRisk(SHELL("sed -i 's/a/b/' /etc/nginx/nginx.conf"), {
      cwd: '/tmp',
      trustedWrite: {
        transactionRoots: ['/etc/nginx'],
        pathDenylist: ['nginx.conf'],
        shellReversible: true,
      },
    });
    expect(d.level).toBe('critical');
  });
});

describe('受信写根 — 解析结果不得用语义标签冒充路径（v0.137.15 回归）', () => {
  it('31. transactionRootKinds 是标签数组，路径在 declaredTransactionRoots', async () => {
    const { resolveEffectiveEffectPolicy } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/effect-policy.js'
    );
    const eff = resolveEffectiveEffectPolicy(
      { mode: 'host', transactionRoots: ['/etc'] },
      '/tmp/workspace',
    );
    // 语义标签：只会出现这三个值（类型层面已保证不能与路径比较，
    // 这正是 v0.137.15 把两者拆成不同字段的目的）
    expect(eff.transactionRootKinds).toContain('workspace');
    const kinds: readonly string[] = eff.transactionRootKinds;
    expect(kinds.some((r) => r === '/etc')).toBe(false);
    // 真实路径在独立字段（v0.137.15 把两者分开命名，防止再被误用）
    expect(eff.declaredTransactionRoots).toEqual(['/etc']);
    expect(eff.allowRoots).toContain('/etc');
  });

  it('32. 若把标签当路径传进 grant，降级必然静默失效（反向验证）', () => {
    const d = evaluateRisk(FILE_WRITE('/etc/octopi-probe'), {
      cwd: '/tmp',
      trustedWrite: { transactionRoots: ['workspace', 'memory', 'host'] },
    });
    expect(d.level).toBe('critical');
  });
});

describe('受信写根 — 配置到判定的完整链路（不触碰真实文件）', () => {
  it('33. 配置声明 /etc → 解析 → guard 判定 file_write /etc/nginx/nginx.conf = medium', async () => {
    const { DefaultEventBus } = await import('@octopi-agent/core/index.js');
    const { DefaultSecurityGuard } = await import(
      '@octopi-agent/engine/harness/governance/security/default-security-guard.js'
    );
    const { resolveEffectiveEffectPolicy } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/effect-policy.js'
    );
    const { mergeTransactionRoots } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/effect-policy.js'
    );

    const config = { mode: 'host' as const, transactionRoots: ['/etc'], shellJournal: 'snapshot' as const };
    const eff = resolveEffectiveEffectPolicy(config, '/tmp/ws');

    // 复刻 builder / runner 的接线（这条链路是 bug 发生过的地方）
    const roots = mergeTransactionRoots(eff.declaredTransactionRoots, []);
    expect(roots).toEqual(['/etc']);

    const bus = new DefaultEventBus();
    const guard = new DefaultSecurityGuard(bus, {}, new Set(['file_write', 'shell']));
    const policy = guard.getToolCallRiskPolicy() as unknown as {
      setTrustedWrite?: (ctx: unknown) => void;
    };
    expect(typeof policy.setTrustedWrite).toBe('function');
    policy.setTrustedWrite!({
      transactionRoots: roots,
      pathDenylist: eff.pathDenylist,
      shellReversible: eff.shellJournal === 'snapshot',
    });

    // 关键断言：判 medium，不是 critical
    const verdict = (policy as unknown as { assess: (c: unknown) => { level: string } }).assess({
      id: 'r1',
      name: 'file_write',
      arguments: { path: '/etc/nginx/nginx.conf', content: 'x' },
    });
    expect(verdict.level).toBe('medium');
  });

  it('34. 同一链路，未声明 transactionRoots → 仍 critical（默认零变化）', async () => {
    const { DefaultEventBus } = await import('@octopi-agent/core/index.js');
    const { DefaultSecurityGuard } = await import(
      '@octopi-agent/engine/harness/governance/security/default-security-guard.js'
    );

    const bus = new DefaultEventBus();
    const guard = new DefaultSecurityGuard(bus, {}, new Set(['file_write']));
    const policy = guard.getToolCallRiskPolicy() as unknown as {
      assess: (c: unknown) => { level: string };
    };
    const verdict = policy.assess({
      id: 'r2',
      name: 'file_write',
      arguments: { path: '/etc/nginx/nginx.conf', content: 'x' },
    });
    expect(verdict.level).toBe('critical');
  });

  it('35. guard 层产出 medium 时 isClean=false（有记录）但不 block', async () => {
    const { DefaultEventBus } = await import('@octopi-agent/core/index.js');
    const { DefaultSecurityGuard } = await import(
      '@octopi-agent/engine/harness/governance/security/default-security-guard.js'
    );
    const { DefaultToolCallRiskPolicy } = await import(
      '@octopi-agent/engine/harness/governance/security/default-risk-policy.js'
    );

    const bus = new DefaultEventBus();
    const guard = new DefaultSecurityGuard(bus, {}, new Set(['file_write']));
    guard.setToolCallRiskPolicy(
      new DefaultToolCallRiskPolicy({
        trustedWrite: { transactionRoots: ['/etc'], shellReversible: true },
      }),
    );

    const result = guard.checkToolCall({
      id: 'r3',
      name: 'file_write',
      arguments: { path: '/etc/nginx/nginx.conf', content: 'x' },
    });
    // medium → warn：不产生 critical 违规（不会触发 3-strike 熔断）
    expect(result.violations.some((v: { severity: string }) => v.severity === 'critical')).toBe(false);
  });
});

describe('受信写根 — high 档降级（v0.137.17，拍板 A）', () => {
  const grant = { transactionRoots: ['/var', '/etc'], shellReversible: true };

  it('36. grant 内递归 chown 的路径因子：元数据变更 → 不降级（不可回滚）', () => {
    const d = evaluateRisk(SHELL('chown -R www-data:www-data /var/www/html'), {
      cwd: '/app',
      trustedWrite: grant,
    });
    // shellJournal 只记内容（path/hash/size），不记属主 → 拿内容可逆冒充元数据可逆就是审计说谎
    expect(d.level).toBe('high');
    expect(d.factors.some((f) => f.grant)).toBe(false);
  });

  it('37. grant 内普通 high 写（递归 cp）→ medium', () => {
    const d = evaluateRisk(SHELL('cp -r /var/www/a /var/www/b'), {
      cwd: '/app',
      trustedWrite: grant,
    });
    expect(d.level).toBe('medium');
    const f = d.factors.find((x) => x.grant);
    expect(f?.levelBefore).toBe('high');
    expect(f?.levelAfter).toBe('medium');
  });

  it('38. high 降级同样受 denylist 优先约束', () => {
    const d = evaluateRisk(SHELL('cp -r /var/secret/a /var/secret/b'), {
      cwd: '/app',
      trustedWrite: { ...grant, pathDenylist: ['secret/**'] },
    });
    // denylist 命中 → 保留 high
    expect(d.level).toBe('high');
    expect(d.factors.some((f) => f.grant)).toBe(false);
  });

  it('39. critical 与 high 混合批次：unknown 存在时整体不降级（不得洗白）', () => {
    const d = evaluateRisk(
      SHELL('cp -r /var/www/a /var/www/b && frobnicate --unknown-flag'),
      { cwd: '/app', trustedWrite: grant },
    );
    // 含未知命令 → 同批有 unknown，降级被完全抑制
    const highPath = d.factors.find((f) => f.path?.startsWith('/var/www'));
    expect(highPath?.grant).toBeUndefined();
  });

  it('40. 无 grant 时 high 行为完全不变（默认零变化）', () => {
    const withTw = evaluateRisk(SHELL('cp -r /var/www/a /var/www/b'), { cwd: '/app', trustedWrite: grant });
    const without = evaluateRisk(SHELL('cp -r /var/www/a /var/www/b'), { cwd: '/app' });
    expect(without.level).toBe('high');
    expect(withTw.level).toBe('medium');
  });

  it('41. 降级审计带 levelBefore/levelAfter（可回答从什么降到什么）', () => {
    const d = evaluateRisk(SHELL('cp -r /var/www/a /var/www/b'), { cwd: '/app', trustedWrite: grant });
    const f = d.factors.find((x) => x.grant)!;
    expect(f.levelBefore).toBe('high');
    expect(f.levelAfter).toBe('medium');
    expect(f.grant).toBe('/var');
  });
});

describe('SEC-18 — 解释器 heredoc 绕过（v0.137.18）', () => {
  // 起因：解析器把 python/node heredoc 的正文按 shell 语法切成伪命令段，
  // 正文里的路径从不进入 classifyPath；伪命令名落 unknown 而 unknown 不产生
  // violation → 整体放行。实测 `python3 <<EOF` 写 /etc 判 unknown。
  const pyHeredoc = (path: string, mode = 'w') =>
    `python3 - <<'PYEOF'\nopen("${path}","${mode}").write("x")\nPYEOF`;
  const nodeHeredoc = (path: string) =>
    `node - <<'JS'\nrequire("node:fs").writeFileSync("${path}","x")\nJS`;

  it('42. python heredoc 写保护路径 → critical（修复前是 unknown/放行）', () => {
    const d = evaluateRisk(SHELL(pyHeredoc('/etc/nginx/nginx.conf')), { cwd: '/app' });
    expect(d.level).toBe('critical');
  });

  it('43. node heredoc 写保护路径 → critical', () => {
    const d = evaluateRisk(SHELL(nodeHeredoc('/etc/nginx/nginx.conf')), { cwd: '/app' });
    expect(d.level).toBe('critical');
  });

  it('44. python heredoc 只读保护路径 → high（不误判为写）', () => {
    const d = evaluateRisk(
      SHELL(`python3 - <<'PYEOF'\nprint(open("/etc/hosts").read())\nPYEOF`),
      { cwd: '/app' },
    );
    // 只读不该判 critical（会误伤所有读配置的诊断脚本）
    expect(d.level).toBe('high');
  });

  it('45. python heredoc 写普通工作路径 → medium（不误伤正常任务）', () => {
    const d = evaluateRisk(SHELL(pyHeredoc('/app/out.json')), { cwd: '/app' });
    // 与 `python3 -c` 同权：载荷可审计且无危险模式 → medium
    expect(d.level).toBe('medium');
    // 不得残留伪命令 unknown（会把整体判定稀释成 unknown）
    expect(d.level).not.toBe('unknown');
  });

  it('46. 纯计算 heredoc 不因伪命令名落 unknown', () => {
    const d = evaluateRisk(SHELL(`python3 - <<'PYEOF'\nprint(sum(range(10)))\nPYEOF`), {
      cwd: '/app',
    });
    expect(d.level).toBe('medium');
  });

  it('47. bash heredoc 行为不变（正文本身就是 shell，路径照常分级）', () => {
    const d = evaluateRisk(SHELL(`bash - <<'SH'\nprintf x > /etc/nginx/x\nSH`), { cwd: '/app' });
    expect(d.level).toBe('critical');
  });

  it('48. heredoc 写保护路径可被 grant 降级（与普通 shell 写同权）', () => {
    const d = evaluateRisk(SHELL(pyHeredoc('/etc/nginx/site.conf')), {
      cwd: '/app',
      trustedWrite: { transactionRoots: ['/etc'], shellReversible: true },
    });
    // heredoc 产出的 critical 与 `>` 写同档，因此同样受 grant 约束
    // （注：当前实现按 factor.path 降级；heredoc 目前无结构化 path，
    //  故保持 critical——此断言固化该现状，避免静默变成放行）
    expect(d.level).toBe('critical');
  });
});
