/**
 * 定时任务编辑表单抽屉（arch/jobs.md §5）。
 *
 * cron 校验 + 未来 3 点火预览直接复用 core 时间原语（单源，不复制 cron 数学）。
 */

import { useEffect, useMemo, useState } from 'react';
import {
  OctopiClient,
  type AgentSummary,
  type JobInputDto,
  type JobListItemDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { parseCron, nextFireTime } from '@octopi-agent/core/primitives/cron.js';
import { useT } from '../i18n/react';

const INTERVAL_UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/**
 * `every` 归一化分解（编辑保真）：number=ms 或 `<n><s|m|h|d>`；分解到最大整除
 * 单位，保存不改节奏。解析不了返回 null——调用方回落默认值时由表单展示
 * "无法解析"提示（不静默改写节奏；服务端校验仍是唯一裁决）。
 */
export function everyToParts(
  every: string | number | undefined,
): { value: number; unit: IntervalUnit } | null {
  let ms: number;
  if (typeof every === 'number') {
    ms = every;
  } else if (typeof every === 'string') {
    const m = every.trim().match(/^(\d+)\s*([smhd])$/);
    if (!m) return null;
    ms = Number(m[1]) * INTERVAL_UNITS[m[2] as IntervalUnit];
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms % 1000 !== 0) return null;
  for (const unit of ['d', 'h', 'm', 's'] as const) {
    const base = INTERVAL_UNITS[unit];
    if (ms % base === 0) return { value: ms / base, unit };
  }
  return null;
}
type IntervalUnit = keyof typeof INTERVAL_UNITS;

const MIN_INTERVAL_MS = 5 * 60_000;

/** 表单状态（受控） */
export interface JobFormState {
  name: string;
  agentId: string;
  model: string;
  scheduleMode: 'cron' | 'interval';
  cron: string;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  sessionMode: 'ephemeral' | 'fixed';
  /** 固定会话绑定（编辑时原样保留——不回传即静默解绑） */
  fixedSessionId: string;
  autoArchive: boolean;
  compactAfterSuccess: boolean;
  prompt: string;
  /** 多选：已配对端点实例 id（唯一通知形状；空=不通知） */
  notifyInstances: string[];
  notifyTemplate: 'brief' | 'full';
  catchUp: 'skip' | 'fire_once';
  /** 前置脚本门（arch/jobs.md 附录 A）：先跑脚本，再按 wakeWhen 决定是否唤起 Agent */
  scriptEnabled: boolean;
  scriptCommand: string;
  /** 每行一个参数（不解析引号；复杂参数请写成脚本文件） */
  scriptArgsText: string;
  scriptCwd: string;
  /** 0 = 服务端缺省（60s） */
  scriptTimeoutMs: number;
  scriptWakeWhen: 'always' | 'exitNonZero' | 'stdoutNonEmpty' | 'never';
  /** 0 = 服务端缺省（16KB） */
  scriptPromptOutputBytes: number;
  /** 0 = 服务端缺省（1MB） */
  scriptMaxOutputBytes: number;
}

export function defaultJobForm(agents: AgentSummary[]): JobFormState {
  return {
    name: '',
    agentId: agents[0]?.id ?? 'default',
    model: 'inherit',
    scheduleMode: 'interval',
    cron: '0 9 * * *',
    intervalValue: 30,
    intervalUnit: 'm',
    sessionMode: 'ephemeral',
    fixedSessionId: '',
    autoArchive: true,
    compactAfterSuccess: true,
    prompt: '',
    notifyInstances: [],
    notifyTemplate: 'brief',
    catchUp: 'skip',
    scriptEnabled: false,
    scriptCommand: '',
    scriptArgsText: '',
    scriptCwd: '',
    scriptTimeoutMs: 0,
    scriptWakeWhen: 'always',
    scriptPromptOutputBytes: 0,
    scriptMaxOutputBytes: 0,
  };
}

export function jobFormFromDef(job: JobListItemDto['job']): JobFormState {
  const everyParts = everyToParts(job.schedule?.every);
  const notify = job.notify ?? { template: 'brief' };
  return {
    name: job.name,
    agentId: job.agentId,
    model: job.model ?? 'inherit',
    scheduleMode: job.schedule?.cron ? 'cron' : 'interval',
    cron: job.schedule?.cron ?? '0 9 * * *',
    intervalValue: everyParts?.value ?? 30,
    intervalUnit: everyParts?.unit ?? 'm',
    sessionMode: job.session?.mode ?? 'ephemeral',
    fixedSessionId: job.session?.fixedSessionId ?? '',
    autoArchive: job.session?.autoArchive !== false,
    compactAfterSuccess: job.session?.compactAfterSuccess !== false,
    prompt: job.prompt,
    // 唯一形状 = instances（过渡形状已删净 2026-12-17；历史任务带旧键由校验层 fail-loud）
    notifyInstances: notify.instances ?? [],
    notifyTemplate: notify.template === 'full' ? 'full' : 'brief',
    catchUp: job.catchUp === 'fire_once' ? 'fire_once' : 'skip',
    scriptEnabled: Boolean(job.script),
    scriptCommand: job.script?.command ?? '',
    scriptArgsText: (job.script?.args ?? []).join('\n'),
    scriptCwd: job.script?.cwd ?? '',
    scriptTimeoutMs: job.script?.timeoutMs ?? 0,
    scriptWakeWhen: job.script?.wakeWhen ?? 'always',
    scriptPromptOutputBytes: job.script?.promptOutputBytes ?? 0,
    scriptMaxOutputBytes: job.script?.maxOutputBytes ?? 0,
  };
}

/**
 * 表单 → `script` 声明：未启用或未填命令 → 不声明（undefined）；0 值字段按服务端缺省省略。
 *
 * @param f - 表单状态
 * @returns script 声明或 undefined
 */
export function scriptInputOf(f: JobFormState): JobInputDto['script'] | undefined {
  const command = f.scriptCommand.trim();
  if (!f.scriptEnabled || !command) return undefined;
  const args = f.scriptArgsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return {
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(f.scriptCwd.trim() ? { cwd: f.scriptCwd.trim() } : {}),
    ...(f.scriptTimeoutMs > 0 ? { timeoutMs: f.scriptTimeoutMs } : {}),
    wakeWhen: f.scriptWakeWhen,
    ...(f.scriptPromptOutputBytes > 0 ? { promptOutputBytes: f.scriptPromptOutputBytes } : {}),
    ...(f.scriptMaxOutputBytes > 0 ? { maxOutputBytes: f.scriptMaxOutputBytes } : {}),
  };
}

export function jobFormToInput(f: JobFormState): JobInputDto {
  const script = scriptInputOf(f);
  return {
    ...(script ? { script } : {}),
    name: f.name.trim(),
    agentId: f.agentId,
    model: f.model,
    schedule:
      f.scheduleMode === 'cron'
        ? { cron: f.cron.trim() }
        : { every: `${f.intervalValue}${f.intervalUnit}` },
    session: {
      mode: f.sessionMode,
      ...(f.sessionMode === 'ephemeral'
        ? { autoArchive: f.autoArchive }
        : {
            // 保留既有固定会话绑定（不回传 = 静默解绑）
            ...(f.fixedSessionId.trim() ? { fixedSessionId: f.fixedSessionId.trim() } : {}),
            compactAfterSuccess: f.compactAfterSuccess,
          }),
    },
    prompt: f.prompt,
    notify:
      f.notifyInstances.length > 0
        ? { instances: f.notifyInstances, template: f.notifyTemplate }
        : { template: f.notifyTemplate },
    catchUp: f.catchUp,
  };
}

type Preview = { ok: true; times: number[] } | { ok: false; error: string };

function computePreview(f: JobFormState, minIntervalText: string, minIntervalMs: number): Preview {
  if (f.scheduleMode === 'interval') {
    const step = f.intervalValue * INTERVAL_UNITS[f.intervalUnit];
    if (!Number.isFinite(step) || step <= 0) {
      return { ok: false, error: minIntervalText };
    }
    if (step < minIntervalMs) {
      return { ok: false, error: minIntervalText };
    }
    const base = Date.now();
    return { ok: true, times: [1, 2, 3].map((k) => base + step * k) };
  }
  const parsed = parseCron(f.cron.trim());
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  try {
    const times: number[] = [];
    let from = Date.now();
    for (let i = 0; i < 3; i += 1) {
      const next = nextFireTime(parsed.spec, from);
      times.push(next);
      from = next;
    }
    const gaps = [times[0]! - Date.now(), times[1]! - times[0]!, times[2]! - times[1]!];
    if (Math.min(...gaps) < minIntervalMs) {
      return { ok: false, error: minIntervalText };
    }
    return { ok: true, times };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface JobFormDrawerProps {
  client: OctopiClient;
  mode: 'create' | 'edit';
  initial: JobFormState;
  agents: AgentSummary[];
  models: Array<{ id: string; label?: string }>;
  channels: Array<{ name: string; state: string; detail?: string }>;
  /** 通知端点（arch/notification-endpoints.md §5 选择器：选端点实例，不填渠道参数）；缺省时抽屉自取 */
  endpoints?: Array<{
    id: string;
    name: string;
    enabled: boolean;
    pairingState: string;
    /** 目标归属（self=配对授权；peer=创建即授权） */
    targetMode: string;
    /** 无人值守自动发送同意（仅 peer 有意义） */
    allowUnattended: boolean;
  }>;
  submitting: boolean;
  errorText: string | null;
  conflictText: string | null;
  onSubmit: (input: JobInputDto) => void;
  onCancel: () => void;
}

/**
 * 新建 / 编辑抽屉：名称、agent、模型、定时方式（cron/周期）、会话策略、提示词、
 * 结果通知、高级（catchUp）。
 */
export function JobFormDrawer(props: JobFormDrawerProps): React.ReactElement {
  const t = useT();
  const [f, setF] = useState<JobFormState>(props.initial);
  // 端点选择器数据源：prop 缺省时自取（arch/notification-endpoints.md §5）
  const [endpointsFromApi, setEndpointsFromApi] = useState<
    Array<{
      id: string;
      name: string;
      enabled: boolean;
      pairingState: string;
      targetMode: string;
      allowUnattended: boolean;
    }>
  >([]);
  // 端点加载错误（损坏/不合规文件）：上浮显示，绝不静默缺项（对齐 IntegrationsWorkspace fail-loud）
  const [endpointErrors, setEndpointErrors] = useState<Array<{ path: string; error: string }>>([]);
  useEffect(() => {
    if (props.endpoints) return;
    let alive = true;
    void props.client
      .listNotificationEndpoints()
      .then((view) => {
        if (!alive) return;
        setEndpointsFromApi(
          view.endpoints.map((ep) => ({
            id: ep.id,
            name: ep.name,
            enabled: ep.enabled,
            pairingState: ep.pairing.state,
            targetMode: ep.targetMode,
            allowUnattended: ep.allowUnattended,
          })),
        );
        setEndpointErrors(view.errors ?? []);
      })
      .catch((err) => {
        if (!alive) return;
        // 拉取失败 fail-loud 上浮（不静默吞成"没有端点"——用户会以为端点丢了）
        setEndpointErrors([
          {
            path: 'listNotificationEndpoints',
            error: err instanceof Error ? err.message : String(err),
          },
        ]);
      });
    return () => {
      alive = false;
    };
  }, [props.endpoints, props.client]);
  const set = <K extends keyof JobFormState>(key: K, value: JobFormState[K]): void =>
    setF((prev) => ({ ...prev, [key]: value }));

  // 脚本门（arch/jobs.md 附录 A）：门阶段 / 纯脚本不烧 LLM → 最小间隔放宽到 1min
  const gateCheap =
    f.scriptEnabled && f.scriptCommand.trim() !== '' && (f.scriptWakeWhen !== 'always' || !f.prompt.trim());
  const preview = useMemo(
    () =>
      computePreview(
        f,
        gateCheap ? t('jobs.form.minIntervalScript') : t('jobs.form.minInterval'),
        gateCheap ? 60_000 : MIN_INTERVAL_MS,
      ),
    [f, t, gateCheap],
  );

  return (
    <div className="jobs-form-backdrop" role="dialog" aria-modal="true">
      <div className="jobs-form">
        <div className="jobs-form-head">
          <strong>{props.mode === 'create' ? t('jobs.form.createTitle') : t('jobs.form.editTitle')}</strong>
          <button type="button" className="btn-ghost small" onClick={props.onCancel}>
            ✕
          </button>
        </div>

        {props.conflictText ? <div className="jobs-banner warn">{props.conflictText}</div> : null}
        {props.errorText ? <div className="jobs-banner error">{props.errorText}</div> : null}

        <div className="jobs-form-grid">
          <label>
            {t('jobs.form.name')}
            <input
              value={f.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder={t('jobs.form.required')}
            />
          </label>
          <label>
            {t('jobs.form.agent')}
            <select value={f.agentId} onChange={(e) => set('agentId', e.target.value)}>
              {props.agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('jobs.form.model')}
            <select value={f.model} onChange={(e) => set('model', e.target.value)}>
              <option value="inherit">{t('jobs.form.model')}</option>
              {props.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label ?? m.id}
                </option>
              ))}
            </select>
          </label>

          <fieldset className="jobs-fieldset">
            <legend>{t('jobs.form.scheduleMode')}</legend>
            <div className="jobs-inline">
              <label className="jobs-radio">
                <input
                  type="radio"
                  checked={f.scheduleMode === 'cron'}
                  onChange={() => set('scheduleMode', 'cron')}
                />
                {t('jobs.form.modeCron')}
              </label>
              <label className="jobs-radio">
                <input
                  type="radio"
                  checked={f.scheduleMode === 'interval'}
                  onChange={() => set('scheduleMode', 'interval')}
                />
                {t('jobs.form.modeInterval')}
              </label>
            </div>
            {f.scheduleMode === 'cron' ? (
              <input
                value={f.cron}
                onChange={(e) => set('cron', e.target.value)}
                placeholder="0 9 * * *"
              />
            ) : (
              <div className="jobs-inline">
                <span>{t('jobs.form.intervalEvery')}</span>
                <input
                  type="number"
                  min={1}
                  value={f.intervalValue}
                  onChange={(e) => set('intervalValue', Number(e.target.value))}
                  className="jobs-num"
                />
                <select
                  value={f.intervalUnit}
                  onChange={(e) => set('intervalUnit', e.target.value as IntervalUnit)}
                >
                  <option value="m">{t('jobs.form.intervalMinutes')}</option>
                  <option value="h">{t('jobs.form.intervalHours')}</option>
                  <option value="d">{t('jobs.form.intervalDays')}</option>
                </select>
              </div>
            )}
            <div className={preview.ok ? 'jobs-preview' : 'jobs-preview err'}>
              {preview.ok
                ? t('jobs.form.previewOk', {
                    list: preview.times
                      .map((ts) => new Date(ts).toLocaleString())
                      .join('、'),
                  })
                : t('jobs.form.previewInvalid', { error: preview.error })}
            </div>
            {gateCheap ? <div className="jobs-hint">{t('jobs.form.gateBudgetHint')}</div> : null}
          </fieldset>

          <fieldset className="jobs-fieldset">
            <legend>{t('jobs.form.sessionMode')}</legend>
            <label className="jobs-radio">
              <input
                type="radio"
                checked={f.sessionMode === 'ephemeral'}
                onChange={() => set('sessionMode', 'ephemeral')}
              />
              {t('jobs.form.ephemeral')}
            </label>
            <label className="jobs-radio">
              <input
                type="radio"
                checked={f.sessionMode === 'fixed'}
                onChange={() => set('sessionMode', 'fixed')}
              />
              {t('jobs.form.fixed')}
            </label>
            <div className="jobs-hint">{t('jobs.form.fixedHint')}</div>
            {f.sessionMode === 'ephemeral' ? (
              <label className="jobs-radio">
                <input
                  type="checkbox"
                  checked={f.autoArchive}
                  onChange={(e) => set('autoArchive', e.target.checked)}
                />
                {t('jobs.form.autoArchive')}
              </label>
            ) : (
              <label className="jobs-radio">
                <input
                  type="checkbox"
                  checked={f.compactAfterSuccess}
                  onChange={(e) => set('compactAfterSuccess', e.target.checked)}
                />
                {t('jobs.form.compactAfterSuccess')}
              </label>
            )}
          </fieldset>

          <label className="jobs-span">
            {t('jobs.form.prompt')}
            <textarea
              rows={5}
              value={f.prompt}
              onChange={(e) => set('prompt', e.target.value)}
              placeholder={t('jobs.form.required')}
            />
            <span className="jobs-hint">{t('jobs.form.promptHint')}</span>
          </label>

          <fieldset className="jobs-fieldset">
            <legend>{t('jobs.form.script')}</legend>
            <label className="jobs-radio">
              <input
                type="checkbox"
                checked={f.scriptEnabled}
                onChange={(e) => set('scriptEnabled', e.target.checked)}
              />
              {t('jobs.form.scriptEnable')}
            </label>
            {f.scriptEnabled ? (
              <>
                <label>
                  {t('jobs.form.scriptCommand')}
                  <input
                    value={f.scriptCommand}
                    onChange={(e) => set('scriptCommand', e.target.value)}
                    placeholder="node scripts/check.mjs"
                  />
                </label>
                <label>
                  {t('jobs.form.scriptArgs')}
                  <textarea
                    rows={2}
                    value={f.scriptArgsText}
                    onChange={(e) => set('scriptArgsText', e.target.value)}
                  />
                </label>
                <label>
                  {t('jobs.form.scriptCwd')}
                  <input
                    value={f.scriptCwd}
                    onChange={(e) => set('scriptCwd', e.target.value)}
                    placeholder="scripts"
                  />
                </label>
                <label>
                  {t('jobs.form.scriptWakeWhen')}
                  <select
                    value={f.scriptWakeWhen}
                    onChange={(e) =>
                      set('scriptWakeWhen', e.target.value as JobFormState['scriptWakeWhen'])
                    }
                  >
                    <option value="always">{t('jobs.form.scriptWakeAlways')}</option>
                    <option value="exitNonZero">{t('jobs.form.scriptWakeExitNonZero')}</option>
                    <option value="stdoutNonEmpty">{t('jobs.form.scriptWakeStdoutNonEmpty')}</option>
                    <option value="never">{t('jobs.form.scriptWakeNever')}</option>
                  </select>
                </label>
                <label>
                  {t('jobs.form.scriptTimeoutMs')}
                  <input
                    type="number"
                    min={0}
                    value={f.scriptTimeoutMs}
                    onChange={(e) => set('scriptTimeoutMs', Number(e.target.value))}
                    className="jobs-num"
                  />
                </label>
                <label>
                  {t('jobs.form.scriptPromptOutputBytes')}
                  <input
                    type="number"
                    min={0}
                    value={f.scriptPromptOutputBytes}
                    onChange={(e) => set('scriptPromptOutputBytes', Number(e.target.value))}
                    className="jobs-num"
                  />
                </label>
                <label>
                  {t('jobs.form.scriptMaxOutputBytes')}
                  <input
                    type="number"
                    min={0}
                    value={f.scriptMaxOutputBytes}
                    onChange={(e) => set('scriptMaxOutputBytes', Number(e.target.value))}
                    className="jobs-num"
                  />
                </label>
                <div className="jobs-hint">{t('jobs.form.scriptHint')}</div>
              </>
            ) : null}
          </fieldset>

          <fieldset className="jobs-fieldset">
            <legend>{t('jobs.form.notify')}</legend>
            {/* 端点多选（arch/notification-endpoints.md §5）：任务通知恒无人值守——
                self 端点须已配对（配对=预授权），peer 端点须开 allowUnattended（创建即授权
                但自动发送需显式同意）；停用/未授权禁用并显示原因；不填目标——端点自带目标。
                资格判定与发送闸同语义（engine endpointSendAuthorized，unattended=true）。 */}
            <div role="group" aria-label={t('jobs.form.notifyChannel')}>
              {(props.endpoints ?? endpointsFromApi).map((ep) => {
                const selectable =
                  ep.enabled &&
                  (ep.targetMode === 'peer'
                    ? ep.allowUnattended
                    : ep.pairingState === 'paired');
                return (
                  <label
                    key={ep.id}
                    className={selectable ? 'jobs-notify-row' : 'jobs-notify-row jobs-hint'}
                  >
                    <input
                      type="checkbox"
                      className="jobs-notify-ep"
                      disabled={!selectable}
                      checked={f.notifyInstances.includes(ep.id)}
                      onChange={(e) =>
                        set(
                          'notifyInstances',
                          e.target.checked
                            ? [...f.notifyInstances, ep.id]
                            : f.notifyInstances.filter((x) => x !== ep.id),
                        )
                      }
                    />
                    {ep.name}
                    {selectable ? '' : ` ${t('integrations.state.inactive')}`}
                  </label>
                );
              })}
            </div>
            {/* 端点加载错误/损坏文件：fail-loud 上浮（否则"少项"看起来像端点丢了） */}
            {endpointErrors.map((e) => (
              <div key={`${e.path}-${e.error}`} className="jobs-hint">
                ⚠ {e.path}: {e.error}
              </div>
            ))}
            {(props.endpoints ?? endpointsFromApi).length === 0 &&
              endpointErrors.length === 0 && (
                <p className="jobs-hint">{t('jobs.form.notifyEmpty')}</p>
              )}
            {/* 选中端点已被删（数据漂移）：显式显示 missing，绝不静默丢（review #1 语义保持） */}
            {f.notifyInstances
              .filter((id) => !(props.endpoints ?? endpointsFromApi).some((ep) => ep.id === id))
              .map((id) => (
                <div key={id} className="jobs-hint">
                  {t('integrations.state.missing', { id })}
                </div>
              ))}

            <label>
              {t('jobs.form.notifyTemplate')}
              <select
                value={f.notifyTemplate}
                onChange={(e) => set('notifyTemplate', e.target.value as 'brief' | 'full')}
              >
                <option value="brief">{t('jobs.form.brief')}</option>
                <option value="full">{t('jobs.form.full')}</option>
              </select>
            </label>
          </fieldset>

          <details className="jobs-advanced">
            <summary>{t('jobs.form.advanced')}</summary>
            <label>
              {t('jobs.form.catchUp')}
              <select
                value={f.catchUp}
                onChange={(e) => set('catchUp', e.target.value as 'skip' | 'fire_once')}
              >
                <option value="skip">{t('jobs.form.catchUpSkip')}</option>
                <option value="fire_once">{t('jobs.form.catchUpFireOnce')}</option>
              </select>
            </label>
          </details>
        </div>

        <div className="jobs-form-actions">
          <button type="button" className="btn-ghost" onClick={props.onCancel}>
            {t('jobs.form.cancel')}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={
              props.submitting ||
              !f.name.trim() ||
              (!f.prompt.trim() && !scriptInputOf(f)) ||
              !preview.ok
            }
            onClick={() => props.onSubmit(jobFormToInput(f))}
          >
            {props.mode === 'create' ? t('jobs.form.submitCreate') : t('jobs.form.submitSave')}
          </button>
        </div>
      </div>
    </div>
  );
}