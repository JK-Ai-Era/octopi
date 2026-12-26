/**
 * jobs/tools — `job_*` agent 工具面（`arch/jobs.md` §3.6）
 *
 * 分工：`schedule_*` 会话级（随会话生灭）；`job_*` 跨会话配置级（落 jobs/ 文件，
 * WebUI「定时任务」页可见可管）。两侧共用本模块：
 *
 * - **执行器** {@link executeJobToolAction}：gateway 侧（JobService 唯一写者所在
 *   进程）执行动作 + 三道闸（agentId 自限 / createdBy 溯源 / 预算闸复用
 *   `validateJobDefinition` 单源校验）。
 * - **工具定义** {@link createJobToolDefinitions}：run 侧 RegisteredTool，handler 经
 *   {@link JobToolBridge} 跨通道配对（notify `job_tool_call` → control `jobToolResult`）
 *   回到执行器——写路径只有一条（JobRegistry），子进程不开第二写者。
 *
 * 写面工具走既有 `tools.allow/ask/deny` 策略，per-agent 可关。
 */

import type { RegisteredTool, ToolExecutionContext, ToolParameter } from '@octopi-agent/core/types/tools.js';
import type { JobDefinition, JobRun } from './types.js';

// ── 执行器（gateway 侧） ──

/** 工具可执行的动作（线缆词位；增删须同步 run-protocol 与定义） */
export type JobToolAction = 'list' | 'get' | 'create' | 'update' | 'run_now' | 'list_runs';

/** 执行器依赖（JobService 门面；测试可注入假实现） */
export interface JobToolDeps {
  list(): unknown[];
  get(id: string): { job: JobDefinition; hash: string } | null;
  create(input: {
    name: string;
    agentId: string;
    model?: string;
    schedule: Record<string, unknown>;
    session?: Record<string, unknown>;
    prompt: string;
    script?: Record<string, unknown>;
    notify?: Record<string, unknown>;
    catchUp?: string;
    /** 归属双字段（multi-tenancy §3）：显式入参写入（容缺 default） */
    tenantId?: string;
    ownerUserId?: string;
    createdBy?: string;
  }): { job: JobDefinition; hash: string };
  update(
    id: string,
    mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
    expectedHash?: string,
    opts?: { actor?: string },
  ): { job: JobDefinition; hash: string };
  runNow(id: string): { run: JobRun; settled: Promise<JobRun> } | Promise<{ run: JobRun; settled: Promise<JobRun> }>;
  listRuns(id: string, opts?: { limit?: number; offset?: number }): unknown[];
}

/** 调用者身份（来自工具 context.agentId，可信边界在 run 实例内；归属随桥显式传入） */
export interface JobToolActor {
  agentId: string;
  /** 归属双字段（multi-tenancy §3）：执行侧按 agent 归属填入，create 落盘 */
  tenantId?: string;
  ownerUserId?: string;
}

/** update 允许经工具改写的声明字段（与 gateway REST 同清单；agentId 单独校验） */
const UPDATABLE_FIELDS = [
  'name',
  'enabled',
  'model',
  'schedule',
  'session',
  'prompt',
  'script',
  'catchUp',
] as const;

/**
 * 执行 job_* 工具动作（gateway 侧单一入口）。
 *
 * 三道闸（`arch/jobs.md` §3.6）：
 * ① agentId 自限：只能创建指向自己的任务、只能读/改/跑自己的任务；
 * ② createdBy 溯源：工具创建的任务记 `'agent:<agentId>'`；
 * ③ 预算闸：create/update 走 `validateJobDefinition` 单源校验（≥5m 最小间隔等）。
 *
 * @param action - 动作词位
 * @param args - 工具入参（原始 JSON）
 * @param actor - 调用者（run 侧 context.agentId）
 * @param deps - JobService 门面
 * @returns 动作结果（可 JSON 序列化）
 * @throws 校验失败 / 越权（跨 agent）/ 任务不存在时抛错，由工具层如实回给模型
 */
export async function executeJobToolAction(
  action: JobToolAction,
  args: Record<string, unknown>,
  actor: JobToolActor,
  deps: JobToolDeps,
): Promise<unknown> {
  const jobId = typeof args.jobId === 'string' ? args.jobId : '';
  /** 越权闸：跨 agent 的任务不可见不可控（sandbox→host 命令面封死） */
  const requireOwnJob = (): JobDefinition => {
    const record = jobId ? deps.get(jobId) : null;
    if (!record) {
      throw new Error(`job_not_found: ${jobId || '(missing jobId)'}`);
    }
    if (record.job.agentId !== actor.agentId) {
      throw new Error(`job_forbidden: job ${jobId} belongs to another agent`);
    }
    return record.job;
  };

  switch (action) {
    case 'list':
      return deps.list().filter((item) => {
        const job = (item as { job?: { agentId?: string } }).job;
        return job?.agentId === actor.agentId;
      });
    case 'get': {
      requireOwnJob();
      return deps.get(jobId);
    }
    case 'create': {
      // 通知端点是人类绑定面（arch/jobs.md §4/§3.6）：工具面不得代选——
      // 防提示注入把无人值守输出推到任意会话（出站消息通道）。
      //（过渡形状删净后判定收敛为 instances 非空；历史形状透传到校验层 fail-loud）
      const notify = args.notify as { instances?: unknown } | undefined;
      if (notify && Array.isArray(notify.instances) && notify.instances.length > 0) {
        throw new Error(
          'job_forbidden: notification endpoints are human-configured (set them in the Jobs page)',
        );
      }
      const agentId = typeof args.agentId === 'string' ? args.agentId.trim() : '';
      if (agentId && agentId !== actor.agentId) {
        throw new Error('job_forbidden: cannot create jobs for another agent');
      }
      return deps.create({
        name: String(args.name ?? ''),
        agentId: actor.agentId,
        ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
        schedule: (args.schedule ?? {}) as Record<string, unknown>,
        ...(args.session ? { session: args.session as Record<string, unknown> } : {}),
        prompt: String(args.prompt ?? ''),
        ...(args.script !== undefined ? { script: args.script as Record<string, unknown> } : {}),
        ...(args.notify ? { notify: args.notify as Record<string, unknown> } : {}),
        ...(args.catchUp === 'fire_once' ? { catchUp: 'fire_once' } : {}),
        // 归属随桥显式传入（multi-tenancy §3）：agent 建的任务归属 = actor 归属
        ...(actor.tenantId !== undefined ? { tenantId: actor.tenantId } : {}),
        ...(actor.ownerUserId !== undefined ? { ownerUserId: actor.ownerUserId } : {}),
        createdBy: `agent:${actor.agentId}`,
      });
    }
    case 'update': {
      requireOwnJob();
      if ('notify' in args) {
        throw new Error(
          'job_forbidden: notification settings are human-configured (change them in the Jobs page)',
        );
      }
      const targetAgentId =
        typeof args.agentId === 'string' ? args.agentId.trim() : undefined;
      if (targetAgentId !== undefined && targetAgentId !== actor.agentId) {
        throw new Error('job_forbidden: cannot move a job to another agent');
      }
      const patch: Record<string, unknown> = {};
      for (const key of UPDATABLE_FIELDS) {
        if (key in args) patch[key] = args[key];
      }
      return deps.update(
        jobId,
        (raw) => ({ ...raw, ...patch, updatedAt: Date.now() }),
        typeof args.expectedHash === 'string' ? args.expectedHash : undefined,
        // actor=agent → 执行指纹变了就走确认闸（清批准 + pendingApproval + 停用）
        { actor: `agent:${actor.agentId}` },
      );
    }
    case 'run_now': {
      requireOwnJob();
      // 快速 ack：只回启动中的 run 记录，结算落 job_runs（run 内等结算会与
      // E1 会话队列互锁——arch/jobs.md §3.6）
      const result = await deps.runNow(jobId);
      return result.run;
    }
    case 'list_runs': {
      requireOwnJob();
      return deps.listRuns(jobId, {
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      });
    }
    default:
      throw new Error(`job_tool: unknown action "${String(action)}"`);
  }
}

// ── 工具定义（run 侧） ──

/**
 * 跨通道配对桥：run 侧工具 handler → gateway 执行器。
 * 实现方走 `notify('job_tool_call')` + `control('jobToolResult')` 配对。
 */
export interface JobToolBridge {
  call(
    action: JobToolAction,
    args: Record<string, unknown>,
    context: { sessionId: string; agentId: string; abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

const SCHEDULE_PARAM: Record<string, ToolParameter> = {
  schedule: {
    type: 'object',
    description:
      'Trigger mode (one of): {"cron":"0 9 * * *"} or {"every":"30m"}. Minimum interval ≥ 5 minutes (1 minute for pure-script / gate-only jobs whose wakeWhen is never / exitNonZero / stdoutNonEmpty).',
    required: true,
  },
};

/**
 * 创建 `job_*` 工具组（写面受 tools.allow/ask/deny 策略约束）。
 *
 * @param bridge - 跨通道配对桥（notify/control）
 * @returns 5 个 RegisteredTool：job_list / job_get / job_create / job_update / job_run_now
 */
export function createJobToolDefinitions(bridge: JobToolBridge): RegisteredTool[] {
  const call = (action: JobToolAction) =>
    async (input: unknown, context?: ToolExecutionContext): Promise<unknown> =>
      bridge.call(action, (input ?? {}) as Record<string, unknown>, {
        sessionId: context?.sessionId ?? '',
        agentId: context?.agentId ?? '',
        ...(context?.abortSignal ? { abortSignal: context.abortSignal } : {}),
      });

  return [
    {
      definition: {
        name: 'job_list',
        description:
          'List your scheduled jobs (config-level recurring tasks, cross-session). Shows name, schedule, next fire, last run status.',
        parameters: {},
      },
      handler: call('list'),
    },
    {
      definition: {
        name: 'job_get',
        description: 'Get one scheduled job by id: full definition, hash and recent runs.',
        parameters: {
          jobId: { type: 'string', description: 'Job id (e.g. job-xxxx).', required: true },
        },
      },
      handler: call('get'),
    },
    {
      definition: {
        name: 'job_create',
        description:
          'Create a scheduled job for yourself: fires on cron/interval and runs your prompt unattended (each fire is its own run). Use for recurring work like daily reports. Jobs are visible in the "定时任务" management page.',
        parameters: {
          name: { type: 'string', description: 'Short job name.', required: true },
          ...SCHEDULE_PARAM,
          prompt: {
            type: 'string',
            description:
              'Task instruction executed at each fire. May be omitted when `script` is given (pure script job, zero tokens).',
            required: false,
          },
          script: {
            type: 'object',
            description:
              'Optional pre-agent script gate: {command, args?, cwd?, timeoutMs?, wakeWhen?, promptOutputBytes?, maxOutputBytes?}. Runs via execFile (no shell) inside your workspace before the agent; wakeWhen decides whether the agent wakes: always | exitNonZero | stdoutNonEmpty | never (never = pure script, zero tokens). A script job created by an agent stays disabled (pendingApproval) until a human approves it in the Jobs page.',
          },
          model: {
            type: 'string',
            description: 'Model override ("inherit" or a model id). Optional.',
          },
          session: {
            type: 'object',
            description:
              'Session strategy: {"mode":"ephemeral"} (new session per fire, auto-archived) or {"mode":"fixed","compactAfterSuccess":true} (one persistent session). Default ephemeral.',
          },
        },
      },
      handler: call('create'),
    },
    {
      definition: {
        name: 'job_update',
        description:
          'Update one of your scheduled jobs (name, schedule, prompt, enabled, session, script, model). Pass expectedHash from job_get to avoid clobbering concurrent edits. Any script you write or modify (including on a job the user created) becomes pendingApproval until a human approves it.',
        parameters: {
          jobId: { type: 'string', description: 'Job id to update.', required: true },
          expectedHash: {
            type: 'string',
            description: 'Optimistic lock hash from job_get/job_list. Optional.',
          },
          name: { type: 'string', description: 'New name.' },
          enabled: { type: 'boolean', description: 'Enable/pause the job.' },
          prompt: { type: 'string', description: 'New task instruction.' },
          script: {
            type: 'object',
            description:
              'New pre-agent script gate: {command, args?, cwd?, timeoutMs?, wakeWhen?, promptOutputBytes?, maxOutputBytes?}. Changing script/schedule/wakeWhen invalidates any human approval: the job is disabled and back to pendingApproval until a human re-approves it.',
          },
          schedule: {
            type: 'object',
            description: 'New schedule: {"cron":"..."} or {"every":"..."}.',
          },
          session: { type: 'object', description: 'New session strategy.' },
          model: { type: 'string', description: 'New model override.' },
        },
      },
      handler: call('update'),
    },
    {
      definition: {
        name: 'job_run_now',
        description:
          'Trigger one of your scheduled jobs immediately (does not change its schedule). Returns the run record; the run itself is unattended.',
        parameters: {
          jobId: { type: 'string', description: 'Job id to fire now.', required: true },
        },
      },
      handler: call('run_now'),
    },
  ];
}