/**
 * 协议级 e2e：RemoteRunBackend ↔ run-serve-child（真实 fork 子进程 + loopback HTTP）。
 *
 * 只 mock 外部服务（LLM API 以本地假服务替代）；其余全真实：
 * dist 子进程、boot 交接、RunAssembly 装配、NDJSON 事件流、控制 op、优雅关闭。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import {
  RemoteRunBackend,
  writeRunServeBoot,
} from '@octopi-agent/gateway/gateway/remote-run-backend.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';

const FAKE_REPLY = 'pong from fake llm';

// 宿主通知捕获（日程桥回归锚点：schedule_set 工具事件须经桥过 IPC 到宿主）
const hostNotifies: Array<{ type?: string; sessionId?: string; event?: { type?: string } }> = [];

let llmServer: Server;
let llmUrl: string;
let octopiHome: string;
let backend: RemoteRunBackend;

describe('RemoteRunBackend ↔ run-serve-child（协议 e2e）', () => {
  beforeAll(async () => {
    // 假 LLM 外部服务（OpenAI chat completions 形状；按请求 stream 标志回 SSE 或整包 JSON）
    llmServer = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        // m7 锚：SLOW_MARKER 请求挂 5s 不回——客户端断开须触发 run 中止，
        // 而非空转到自然结束（判别窗口 3s < 5s）
        setTimeout(
          () => {
        const wantsStream = body.includes('"stream":true') || body.includes('"stream": true');
        // 日程桥探针：SCHEDULE_PROBE 消息 → 模型回 schedule_set 工具调用；
        // 带工具结果（role:tool）的第二跳回普通回复。触发条件用消息标记而非
        // tools 定义（所有请求都带 schedule_set 工具定义，不能用它当判据）。
        const wantsToolCall =
          body.includes('SCHEDULE_PROBE') && !/"role"\s*:\s*"tool"/.test(body);
        if (wantsToolCall) {
          const toolCallArgs = JSON.stringify({
            prompt: 'e2e schedule probe',
            delay: '1h',
          });
          const toolCalls = [
            {
              id: 'call_sched_1',
              type: 'function',
              function: { name: 'schedule_set', arguments: toolCallArgs },
            },
          ];
          if (wantsStream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-test',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'test-model',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })),
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-test',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'test-model',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: 0,
              model: 'test-model',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', tool_calls: toolCalls },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
          return;
        }
        if (wantsStream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'test-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: FAKE_REPLY }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'test-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 0,
            model: 'test-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: FAKE_REPLY },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
          },
          body.includes('SLOW_MARKER') ? 5_000 : 0,
        );
      });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const addr = llmServer.address();
    if (addr === null || typeof addr === 'string') throw new Error('fake llm bind failed');
    llmUrl = `http://127.0.0.1:${addr.port}`;

    octopiHome = mkdtempSync(join(tmpdir(), 'run-serve-e2e-'));
    mkdirSync(join(octopiHome, 'sessions'), { recursive: true });
    mkdirSync(join(octopiHome, 'workspace'), { recursive: true });
    mkdirSync(join(octopiHome, 'agent-home'), { recursive: true });

    backend = await RemoteRunBackend.start({
      octopiHome,
      config: {
        agents: [],
        modelProviders: {
          fake: {
            api: 'openai-completions',
            baseUrl: llmUrl,
            apiKey: 'test-key',
            // 窗口须容得下 system+messages（实测 ~7.5k token）：8192 会让每次 run 都进溢出收敛
            models: [{ id: 'test-model', name: 'test-model', contextWindow: 128000, maxTokens: 1024 }],
          },
        },
      },
      agentDefinitions: [
        {
          id: 'test-agent',
          model: { provider: 'fake', model: 'test-model' },
          persona: 'You are a test agent. Answer briefly.',
          workspace: join(octopiHome, 'workspace'),
          home: join(octopiHome, 'agent-home'),
        },
        {
          // 日程桥探针专用。tools 缺省是 fail-closed allow:[]（wire-agent-builder 归一化），
          // 请求工具面为空时 stream-guard 会把任何 tool_call 判伪（「省略 tools 时任何
          // tool_use 都必然是伪块」）——探针必须显式放行 schedule_set 才谈得上派发。
          id: 'probe-agent',
          model: { provider: 'fake', model: 'test-model' },
          persona: 'You are a test agent. Answer briefly.',
          workspace: join(octopiHome, 'workspace'),
          home: join(octopiHome, 'agent-home'),
          tools: { allow: ['schedule_set'] },
        },
      ],
    },
      {
        onNotify: (n) => {
          hostNotifies.push(n as (typeof hostNotifies)[number]);
        },
      },
    );
  }, 60_000);

  afterAll(async () => {
    await backend?.stop();
    await new Promise<void>((resolve) => llmServer?.close(() => resolve()));
    rmSync(octopiHome, { recursive: true, force: true });
  });

  it('health 握手（boot + 计数口径）', async () => {
    const health = await backend.health();
    expect(health.mountedAgents).toBe(0);
    expect(health.inFlightRuns).toBe(0);
    expect(health.retiredRunners).toBe(0);
  });

  it('startRun：真实子进程装配 + NDJSON 事件流 + 假 LLM 回复', async () => {
    const events: AgentEvent[] = [];
    for await (const event of backend.startRun({
      requestId: 'r-e2e-1',
      sessionId: 's-e2e-1',
      agentId: 'test-agent',
      triggers: [
        {
          id: 't-e2e-1',
          type: 'message',
          agentId: 'test-agent',
          sessionId: 's-e2e-1',
          payload: { kind: 'user_message', content: 'ping' },
        },
      ],
      messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
    })) {
      events.push(event);
    }
    // 流完整走完（done 终态，无 error entry）；事件经真实装配与假 LLM 产生
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).toContain(FAKE_REPLY);
  }, 60_000);

  it('日程面板桥（回归）：schedule_set 工具调用 → notify session_event 携带 session.schedule.created', async () => {
    const events: AgentEvent[] = [];
    for await (const event of backend.startRun({
      requestId: 'r-e2e-sched',
      sessionId: 's-e2e-sched',
      agentId: 'probe-agent',
      triggers: [
        {
          id: 't-e2e-sched',
          type: 'message',
          agentId: 'probe-agent',
          sessionId: 's-e2e-sched',
          payload: { kind: 'user_message', content: 'SCHEDULE_PROBE' },
        },
      ],
      messages: [{ role: 'user', content: 'SCHEDULE_PROBE', timestamp: Date.now() }],
    })) {
      events.push(event);
    }
    // 工具在子进程执行 → 事件须经桥（session-bridge-events → notify('session_event')）
    // 过 IPC 到宿主。流终态与 IPC 送达无序，轮询等待；超时 fail-loud——正是原 bug
    //（漏桥 → UI 日程面板要刷新页面才显示）的协议级锚点。
    const deadline = Date.now() + 3_000;
    for (;;) {
      const hit = hostNotifies.find(
        (n) => n.type === 'session_event' && n.event?.type === 'session.schedule.created',
      );
      if (hit) {
        expect(hit.sessionId).toBe('s-e2e-sched');
        break;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `session.schedule.created 未桥到宿主（漏桥回归）。已收 notifies: ${JSON.stringify(
            hostNotifies.map((n) => n.type),
          )}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 工具调用后第二跳正常收尾（假 LLM 回 FAKE_REPLY）
    expect(JSON.stringify(events)).toContain(FAKE_REPLY);
  }, 60_000);

  it('startRun 未装载 agent：同步错误面（fail-loud，不静默空转）', async () => {
    const iter = backend.startRun({
      requestId: 'r-e2e-2',
      sessionId: 's-e2e-2',
      agentId: 'no-such-agent',
      triggers: [
        {
          id: 't-e2e-2',
          type: 'message',
          agentId: 'no-such-agent',
          sessionId: 's-e2e-2',
          payload: { kind: 'user_message', content: 'ping' },
        },
      ],
      messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
    });
    await expect(async () => {
      for await (const _event of iter) {
        void _event;
      }
    }).rejects.toThrow(/not found/);
  });

  it('control：syncKnowledgeState 幂等 + 未知审批配对 fail-loud', async () => {
    const synced = await backend.control({ type: 'syncKnowledgeState', state: 'ready' });
    expect(synced.ok).toBe(true);
    const late = await backend.control({
      type: 'approvalReply',
      approvalId: 'ap-no-such',
      result: { decision: 'approve' },
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.message).toMatch(/unknown approvalId/);
  });

  // Windows：writeFileSync 的 mode 不映射 POSIX 权限位（NTFS 走 ACL，statSync 报 0666 形态），
  // 秘密文件的保护面在用户目录 ACL，本测无从验证；故仅在 POSIX 断言，不用 0666 反锁现状。
  it.skipIf(process.platform === 'win32')('m6：boot 文件 0600 创建（同机多用户不可读）', () => {
    const p = join(tmpdir(), `boot-mode-${randomUUID()}.json`);
    writeRunServeBoot(p, '{"secret":true}');
    try {
      expect(statSync(p).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(p, { force: true });
    }
  });

  it('ops P2：boot 剥活守卫 + configPath 子进程自建，run 起点 recheck 不再 TypeError', async () => {
    // 回归锚：P0b 把 securityIntegrity 活对象 JSON 进 boot → 方法被剥成
    // {fingerprint} 残壳 → runner.recheck() 抛 "recheck is not a function"。
    const { createSecurityIntegrityGuard } = await import(
      '@octopi-agent/engine/harness/agent/config-integrity.js'
    );
    const guardHome = mkdtempSync(join(tmpdir(), 'run-serve-guard-'));
    mkdirSync(join(guardHome, 'sessions'), { recursive: true });
    mkdirSync(join(guardHome, 'workspace'), { recursive: true });
    mkdirSync(join(guardHome, 'agent-home'), { recursive: true });
    const configPath = join(guardHome, 'octopi.json');
    writeFileSync(
      configPath,
      JSON.stringify({ agents: [], models: {}, effectPolicy: { mode: 'session' } }),
    );
    let guarded: Awaited<ReturnType<typeof RemoteRunBackend.start>> | undefined;
    try {
      guarded = await RemoteRunBackend.start({
        octopiHome: guardHome,
        config: {
          agents: [],
          configPath,
          // 活守卫必须随 boot 交给子进程重建；直接序列化会静默丢方法
          securityIntegrity: createSecurityIntegrityGuard({ configPath }),
          modelProviders: {
            fake: {
              api: 'openai-completions',
              baseUrl: llmUrl,
              apiKey: 'test-key',
              models: [{ id: 'test-model', name: 'test-model', contextWindow: 8192, maxTokens: 1024 }],
            },
          },
        },
        agentDefinitions: [
          {
            id: 'guard-agent',
            model: { provider: 'fake', model: 'test-model' },
            persona: 'You are a test agent. Answer briefly.',
            workspace: join(guardHome, 'workspace'),
            home: join(guardHome, 'agent-home'),
          },
        ],
      });
      const events: AgentEvent[] = [];
      for await (const event of guarded.startRun({
        requestId: 'r-e2e-guard',
        sessionId: 's-e2e-guard',
        agentId: 'guard-agent',
        triggers: [
          {
            id: 't-e2e-guard',
            type: 'message',
            agentId: 'guard-agent',
            sessionId: 's-e2e-guard',
            payload: { kind: 'user_message', content: 'ping' },
          },
        ],
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
      })) {
        events.push(event);
      }
      expect(JSON.stringify(events)).toContain(FAKE_REPLY);
      expect(JSON.stringify(events)).not.toContain('recheck is not a function');
      expect(JSON.stringify(events)).not.toContain('security_config_drift');

      // console 署名同步：子进程守卫经 reattestSecurity 重锚（expectHash 必须是写后真实 hash）
      const { computeConfigHash } = await import('@octopi-agent/engine/config-admin/patch.js');
      const control = await guarded.control({
        type: 'reattestSecurity',
        expectHash: computeConfigHash(readFileSync(configPath, 'utf8')),
        allowedChanged: [],
      });
      if (!control.ok) throw new Error(`reattestSecurity failed: ${control.error.message}`);
      expect(control.ok).toBe(true);
    } finally {
      await guarded?.stop();
      rmSync(guardHome, { recursive: true, force: true });
    }
  }, 60_000);

  it('ops P2：有 securityIntegrity 无 configPath → 拒启动（不静默丢闸）', async () => {
    const { createSecurityIntegrityGuard } = await import(
      '@octopi-agent/engine/harness/agent/config-integrity.js'
    );
    const p = join(tmpdir(), `no-path-${randomUUID()}.json`);
    writeFileSync(p, '{}');
    try {
      await expect(
        RemoteRunBackend.start({
          octopiHome: mkdtempSync(join(tmpdir(), 'run-serve-nopath-')),
          config: {
            agents: [],
            securityIntegrity: createSecurityIntegrityGuard({ configPath: p }),
          },
          agentDefinitions: [],
        }),
      ).rejects.toThrow(/configPath/);
    } finally {
      rmSync(p, { force: true });
    }
  });

  it('OP-TOOL-1：child provider 注入 wire dump——run 的 LLM 调用必须留请求/响应痕（裁决物证）', async () => {
    // 回归锚：P0b 子进程 createProviderFromConfig 漏传 wireDump → run 全走子进程后
    // wire dump 静默零留痕（2026-11-11 复现时无响应体可查的直接原因）。
    const dumpHome = mkdtempSync(join(tmpdir(), 'run-serve-dump-'));
    mkdirSync(join(dumpHome, 'sessions'), { recursive: true });
    mkdirSync(join(dumpHome, 'workspace'), { recursive: true });
    mkdirSync(join(dumpHome, 'agent-home'), { recursive: true });
    const dumpDir = join(dumpHome, 'dumps');
    let backend: Awaited<ReturnType<typeof RemoteRunBackend.start>> | undefined;
    try {
      backend = await RemoteRunBackend.start({
        octopiHome: dumpHome,
        config: {
          agents: [],
          observability: {
            llmRequestDump: { enabled: true, dir: dumpDir },
          },
          modelProviders: {
            fake: {
              api: 'openai-completions',
              baseUrl: llmUrl,
              apiKey: 'test-key',
              models: [{ id: 'test-model', name: 'test-model', contextWindow: 8192, maxTokens: 1024 }],
            },
          },
        },
        agentDefinitions: [
          {
            id: 'dump-agent',
            model: { provider: 'fake', model: 'test-model' },
            persona: 'You are a test agent. Answer briefly.',
            workspace: join(dumpHome, 'workspace'),
            home: join(dumpHome, 'agent-home'),
          },
        ],
      });
      const events: AgentEvent[] = [];
      for await (const event of backend.startRun({
        requestId: 'r-e2e-dump',
        sessionId: 's-e2e-dump',
        agentId: 'dump-agent',
        triggers: [
          {
            id: 't-e2e-dump',
            type: 'message',
            agentId: 'dump-agent',
            sessionId: 's-e2e-dump',
            payload: { kind: 'user_message', content: 'ping' },
          },
        ],
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
      })) {
        events.push(event);
      }
      expect(JSON.stringify(events)).toContain(FAKE_REPLY);

      // 子进程内同步落盘（appendFileSync）：run 结束即可见
      const files = readdirSync(dumpDir, { recursive: true }) as string[];
      expect(files.some((f) => f.endsWith('index.jsonl'))).toBe(true);
      const indexText = files
        .filter((f) => f.endsWith('index.jsonl'))
        .map((f) => readFileSync(join(dumpDir, f), 'utf8'))
        .join('\n');
      // 响应留痕在场（请求体 + result.response；文本回显真实回复）
      expect(indexText).toContain('"type":"request"');
      expect(indexText).toContain('"response"');
    } finally {
      await backend?.stop();
      rmSync(dumpHome, { recursive: true, force: true });
    }
  }, 60_000);

  it('P0c A′：health 自述 pulses + control pulse 单发驱动（未知 key fail-loud）', async () => {
    // 脉搏自述面：装配产物声明周期任务（subsystem schedules 随 autoLoad 载入）
    const health = await backend.health();
    expect(health.pulses).toBeDefined();
    expect(health.pulses!.length).toBeGreaterThan(0);
    expect(health.pulses!.some((p) => p.key.includes('subsystem.schedule:'))).toBe(true);
    for (const p of health.pulses!) {
      expect(p.intervalMs).toBeGreaterThan(0);
    }

    // 单发驱动：一跳一个 key
    const key = health.pulses![0].key;
    const control = await backend.control({ type: 'pulse', key });
    if (!control.ok) throw new Error(`pulse failed: ${control.error.message}`);
    expect(control.ok).toBe(true);

    // 未知 key fail-loud（不静默吞）
    const bad = await backend.control({ type: 'pulse', key: 'nope:missing' });
    expect(bad.ok).toBe(false);
  }, 30_000);

  it('m7：客户端断开 → run 被中止（不空转到 LLM 自然结束）', async () => {
    // 假 LLM 遇 SLOW_MARKER 挂 5s；断连后 run 须在 3s 内中止（in-flight 归零）。
    // 若 m7 缺失（close 不 abort），run 会继续迭代到 5s 自然结束 → 超时失败。
    const iter = backend.startRun({
      requestId: 'r-e2e-m7',
      sessionId: 's-e2e-m7',
      agentId: 'test-agent',
      triggers: [
        {
          id: 't-e2e-m7',
          type: 'message',
          agentId: 'test-agent',
          sessionId: 's-e2e-m7',
          payload: { kind: 'user_message', content: 'SLOW_MARKER ping' },
        },
      ],
      messages: [{ role: 'user', content: 'SLOW_MARKER ping', timestamp: Date.now() }],
    });
    for await (const event of iter) {
      void event;
      break; // 首事件即消费端断开（连接关闭 → 服务端 abort run）
    }
    const deadline = Date.now() + 3000;
    for (;;) {
      const health = await backend.health();
      if (health.inFlightRuns === 0) break;
      if (Date.now() > deadline) {
        throw new Error(`run not aborted after client disconnect (inFlight=${health.inFlightRuns})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 15_000);

  it('m6/m8：boot 读毕即删 + IPC 断连子进程自收摊（孤儿防护）', async () => {
    // boot 现在位于本次 spawn 独占的私有目录（octopi-run-boot-*/boot.json）。
    // 注意：不能靠"扫 tmpdir 找 boot 内容"来判泄漏 —— 子进程读毕即删，所以正常路径下
    // 那里本来就没有 boot.json，断言会恒真（上一版就踩了这个坑）。下面锚定本次 spawn
    // 的真实目录，分两条断言：内容不残留、目录本身被回收。
    const soloHome = mkdtempSync(join(tmpdir(), 'run-serve-solo-'));
    mkdirSync(join(soloHome, 'sessions'), { recursive: true });
    mkdirSync(join(soloHome, 'workspace'), { recursive: true });
    mkdirSync(join(soloHome, 'agent-home'), { recursive: true });
    const solo = await RemoteRunBackend.start({
      octopiHome: soloHome,
      config: {
        agents: [],
        modelProviders: {
          fake: {
            api: 'openai-completions',
            baseUrl: llmUrl,
            apiKey: 'test-key',
            models: [{ id: 'test-model', name: 'test-model', contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      },
      agentDefinitions: [],
    });
    const spawnedBootDir = (solo as unknown as { bootDir: string }).bootDir;
    // m6-①：boot 文件（含 provider apiKey + loopback token）在 ready 握手前已被子进程删除。
    const leakedBootFile = join(spawnedBootDir, 'boot.json');
    expect(existsSync(leakedBootFile), `boot 文件应已删除：${leakedBootFile}`).toBe(false);

    // m8：gateway 侧消失（IPC 断连）→ 子进程自收摊退出，不孤儿、不硬等 stop 兜底
    const child = (solo as unknown as { child: ChildProcess }).child;
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.disconnect();
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    expect(code).not.toBe('timeout');
    expect(code).toBe(0); // 优雅收摊（disposeAll + dispose schedules + server.close）
    // m6-②：子进程自退后，父进程必须回收私有 boot 目录（否则 tmpdir 会累积空目录）。
    expect(existsSync(spawnedBootDir), `空 boot 目录未被回收：${spawnedBootDir}`).toBe(false);
    rmSync(soloHome, { recursive: true, force: true });
  }, 30_000);
});
