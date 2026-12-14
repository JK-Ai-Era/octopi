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
  notifyChannel: string;
  notifyTarget: string;
  notifyTemplate: 'brief' | 'full';
  catchUp: 'skip' | 'fire_once';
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
    notifyChannel: 'none',
    notifyTarget: '',
    notifyTemplate: 'brief',
    catchUp: 'skip',
  };
}

export function jobFormFromDef(job: JobListItemDto['job']): JobFormState {
  const everyParts = everyToParts(job.schedule?.every);
  const notify = job.notify ?? { channel: 'none', template: 'brief' };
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
    // instance 形状编码进 notifyChannel（`instance:<id>`）——保存原样回写，绝不静默丢（review #1）
    notifyChannel: notify.instance
      ? `instance:${notify.instance}`
      : notify.channel === 'none' || notify.channel === undefined
        ? 'none'
        : notify.channel,
    notifyTarget: notify.target ?? '',
    notifyTemplate: notify.template === 'full' ? 'full' : 'brief',
    catchUp: job.catchUp === 'fire_once' ? 'fire_once' : 'skip',
  };
}

export function jobFormToInput(f: JobFormState): JobInputDto {
  return {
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
    notify: f.notifyChannel.startsWith('instance:')
      ? { instance: f.notifyChannel.slice('instance:'.length), template: f.notifyTemplate }
      : f.notifyChannel === 'none'
        ? { channel: 'none', template: f.notifyTemplate }
        : { channel: f.notifyChannel, target: f.notifyTarget.trim(), template: f.notifyTemplate },
    catchUp: f.catchUp,
  };
}

type Preview = { ok: true; times: number[] } | { ok: false; error: string };

function computePreview(f: JobFormState, minIntervalText: string): Preview {
  if (f.scheduleMode === 'interval') {
    const step = f.intervalValue * INTERVAL_UNITS[f.intervalUnit];
    if (!Number.isFinite(step) || step <= 0) {
      return { ok: false, error: minIntervalText };
    }
    if (step < MIN_INTERVAL_MS) {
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
    if (Math.min(...gaps) < MIN_INTERVAL_MS) {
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
  endpoints?: Array<{ id: string; name: string; enabled: boolean; pairingState: string }>;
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
    Array<{ id: string; name: string; enabled: boolean; pairingState: string }>
  >([]);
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
          })),
        );
      })
      .catch(() => {
        // 选择器降级为纯旧形状（端点加载失败不阻塞表单）
      });
    return () => {
      alive = false;
    };
  }, [props.endpoints, props.client]);
  const set = <K extends keyof JobFormState>(key: K, value: JobFormState[K]): void =>
    setF((prev) => ({ ...prev, [key]: value }));

  const preview = useMemo(
    () => computePreview(f, t('jobs.form.minInterval')),
    [f, t],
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
            <legend>{t('jobs.form.notify')}</legend>
            <label>
              {t('jobs.form.notifyChannel')}
              <select
                value={f.notifyChannel}
                onChange={(e) => set('notifyChannel', e.target.value)}
              >
                <option value="none">{t('jobs.detail.notifyNone')}</option>
                {(props.endpoints ?? endpointsFromApi).map((ep) => (
                  <option
                    key={ep.id}
                    value={`instance:${ep.id}`}
                    disabled={!(ep.enabled && ep.pairingState === 'paired')}
                  >
                    {`${ep.name}${
                      ep.enabled && ep.pairingState === 'paired' ? '' : ` ${t('integrations.state.inactive')}`
                    }`}
                  </option>
                ))}
                {f.notifyChannel.startsWith('instance:') &&
                  !(props.endpoints ?? endpointsFromApi).some(
                    (ep) => `instance:${ep.id}` === f.notifyChannel,
                  ) && (
                    <option value={f.notifyChannel}>
                      {t('integrations.state.missing', {
                        id: f.notifyChannel.slice('instance:'.length),
                      })}
                    </option>
                  )}
                {props.channels.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                    {c.state === 'degraded' ? '（degraded）' : ''}
                  </option>
                ))}
              </select>
            </label>
            {f.notifyChannel !== 'none' ? (
              <label>
                {t('jobs.form.notifyTarget')}
                <input
                  value={f.notifyTarget}
                  onChange={(e) => set('notifyTarget', e.target.value)}
                  placeholder={t('jobs.form.required')}
                />
              </label>
            ) : null}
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
            disabled={props.submitting || !f.name.trim() || !f.prompt.trim() || !preview.ok}
            onClick={() => props.onSubmit(jobFormToInput(f))}
          >
            {props.mode === 'create' ? t('jobs.form.submitCreate') : t('jobs.form.submitSave')}
          </button>
        </div>
      </div>
    </div>
  );
}