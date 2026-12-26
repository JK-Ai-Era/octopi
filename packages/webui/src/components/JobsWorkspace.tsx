/**
 * 「定时任务」管理页（arch/jobs.md §5）：列表 + 详情两栏。
 *
 * 左栏任务列表（状态徽标 / 奏 / 下次点火 / 过滤），右栏详情（操作、声明、
 * 执行历史折叠看会话全文）。写路径全部走 hash 乐观锁（冲突显式提示）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  OctopiClient,
  type AgentSummary,
  type JobInputDto,
  type JobListItemDto,
  type JobRunDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { formatHuman } from '@octopi-agent/core/primitives/cron.js';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';
import type { MessageKey } from '../i18n/core';
import {
  JobFormDrawer,
  defaultJobForm,
  jobFormFromDef,
  type JobFormState,
} from './JobsJobForm';
import { JobsRunTranscript } from './JobsRunTranscript';

function runStatusKey(status: JobRunDto['status']): MessageKey {
  switch (status) {
    case 'ok':
      return 'jobs.status.ok';
    case 'failed':
      return 'jobs.status.failed';
    case 'running':
      return 'jobs.status.running';
    case 'queued':
      return 'jobs.status.queued';
    default:
      return 'jobs.status.skipped';
  }
}

/**
 * 执行会话可读性判据（arch/jobs.md §3.2 回放规则）：
 * ephemeral + autoArchive 的会话跑完即封存（不在热库）——不提供「查看会话」，
 * 展示结果摘要（存在 jobs.db，不受归档影响）；固定会话 / 不自动归档的
 * ephemeral 会话留在热库，可只读回放。
 */
export function transcriptAvailable(job: JobListItemDto['job']): boolean {
  return job.session?.mode === 'fixed' || job.session?.autoArchive === false;
}

/**
 * 「在工作台打开」语义 = 固定会话专属的人工续聊入口（下次点火接着同一会话跑）。
 * ephemeral 是一次性执行现场，不给交互入口（只读回放已覆盖阅读需求）。
 */
export function workspaceOpenable(job: JobListItemDto['job']): boolean {
  return job.session?.mode === 'fixed';
}

function shortTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function durationText(run: JobRunDto): string {
  if (run.startedAt === undefined || run.finishedAt === undefined) return '—';
  const sec = Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
}

/** 前置脚本声明的只读摘要（详情面板） */
function scriptSummaryText(script: NonNullable<JobListItemDto['job']['script']>): string {
  const lines = [
    `${script.command}${script.args?.length ? ` ${script.args.join(' ')}` : ''}`,
    ...(script.cwd ? [`cwd: ${script.cwd}`] : []),
    `wakeWhen: ${script.wakeWhen ?? 'always'}`,
    ...(script.timeoutMs ? [`timeoutMs: ${script.timeoutMs}`] : []),
    ...(script.promptOutputBytes ? [`promptOutputBytes: ${script.promptOutputBytes}`] : []),
    ...(script.maxOutputBytes ? [`maxOutputBytes: ${script.maxOutputBytes}`] : []),
  ];
  return lines.join('\n');
}

export interface JobsWorkspaceProps {
  /** 「在工作台打开」执行会话 */
  onOpenSession: (sessionId: string) => void;
}

export function JobsWorkspace(props: JobsWorkspaceProps): React.ReactElement {
  const t = useT();
  const client = useMemo(
    () =>
      new OctopiClient({
        baseUrl: resolveDefaultBase(),
        apiKey: getConsoleKey() || undefined,
        registryToken: getRegistryToken() || undefined,
      }),
    [],
  );

  const [items, setItems] = useState<JobListItemDto[]>([]);
  const [loadErrors, setLoadErrors] = useState<Array<{ path: string; error: string }>>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [models, setModels] = useState<Array<{ id: string; label?: string }>>([]);
  const [channels, setChannels] = useState<Array<{ name: string; state: string; detail?: string }>>(
    [],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runs, setRuns] = useState<JobRunDto[]>([]);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'paused' | 'failed'>('all');
  const [query, setQuery] = useState('');
  const [form, setForm] = useState<
    | { mode: 'create' | 'edit'; initial: JobFormState; editId?: string; editHash?: string }
    | null
  >(null);
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formConflict, setFormConflict] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<JobListItemDto | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(null), 4000);
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const data = await client.listJobs();
      setItems(data.jobs);
      setLoadErrors(data.errors);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  const loadRuns = useCallback(
    async (jobId: string): Promise<void> => {
      try {
        const rows = await client.listJobRuns(jobId, { limit: 50 });
        setRuns(rows);
        setRunsError(null);
      } catch (err) {
        setRunsError(err instanceof Error ? err.message : String(err));
      }
    },
    [client],
  );

  useEffect(() => {
    void reload();
    void client
      .getAgents()
      .then((list) => setAgents(list))
      .catch(() => setAgents([]));
    void client
      .getModels()
      .then((catalog) =>
        setModels(catalog.models.map((m) => ({ id: m.id, label: `${m.provider}/${m.model}` }))),
      )
      .catch(() => setModels([]));
    void client
      .listJobChannels()
      .then((list) => setChannels(list))
      .catch(() => setChannels([]));
  }, [client, reload]);

  useEffect(() => {
    if (selectedId) void loadRuns(selectedId);
  }, [selectedId, loadRuns]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (statusFilter === 'enabled' && !it.job.enabled) return false;
      if (statusFilter === 'paused' && it.job.enabled) return false;
      if (statusFilter === 'failed' && !(it.consecutiveFailures > 0)) return false;
      if (q && !it.job.name.toLowerCase().includes(q) && !it.job.id.includes(q)) return false;
      return true;
    });
  }, [items, statusFilter, query]);

  const selected = useMemo(
    () => items.find((it) => it.job.id === selectedId) ?? null,
    [items, selectedId],
  );

  const openForm = (mode: 'create' | 'edit', item?: JobListItemDto): void => {
    setFormError(null);
    setFormConflict(null);
    if (mode === 'create') {
      setForm({ mode, initial: defaultJobForm(agents) });
      return;
    }
    if (!item) return;
    setForm({
      mode,
      initial: jobFormFromDef(item.job),
      editId: item.job.id,
      editHash: item.hash,
    });
  };

  const submitForm = async (input: JobInputDto): Promise<void> => {
    if (!form) return;
    setFormSubmitting(true);
    setFormError(null);
    setFormConflict(null);
    try {
      if (form.mode === 'create') {
        const created = await client.createJob(input);
        showToast(t('jobs.toast.created'));
        setForm(null);
        await reload();
        setSelectedId(created.job.id);
      } else if (form.editId) {
        await client.updateJob(form.editId, input, form.editHash);
        showToast(t('jobs.toast.updated'));
        setForm(null);
        await reload();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/conflict/i.test(message)) {
        setFormConflict(t('jobs.form.conflict'));
        await reload();
      } else {
        setFormError(t('jobs.form.error', { error: message }));
      }
    } finally {
      setFormSubmitting(false);
    }
  };

  const toggleEnabled = async (item: JobListItemDto): Promise<void> => {
    setBusyKey(item.job.id);
    try {
      await client.updateJob(item.job.id, { enabled: !item.job.enabled }, item.hash);
      showToast(item.job.enabled ? t('jobs.toast.paused') : t('jobs.toast.enabled'));
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      showToast(t('jobs.toast.actionError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const runNow = async (item: JobListItemDto): Promise<void> => {
    setBusyKey(item.job.id);
    try {
      await client.runJobNow(item.job.id);
      showToast(t('jobs.toast.runStarted'));
      if (selectedId === item.job.id) await loadRuns(item.job.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      showToast(t('jobs.toast.actionError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const approve = async (item: JobListItemDto): Promise<void> => {
    setBusyKey(item.job.id);
    try {
      await client.approveJob(item.job.id, item.hash);
      showToast(t('jobs.toast.approved'));
      await reload();
    } catch (err) {
      showToast(t('jobs.toast.actionError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const reject = async (item: JobListItemDto): Promise<void> => {
    setBusyKey(item.job.id);
    try {
      await client.rejectJob(item.job.id, item.hash);
      showToast(t('jobs.toast.rejected'));
      await reload();
    } catch (err) {
      showToast(t('jobs.toast.actionError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const deleteJob = async (item: JobListItemDto): Promise<void> => {
    setBusyKey(item.job.id);
    try {
      await client.deleteJob(item.job.id, item.hash);
      showToast(t('jobs.toast.deleted'));
      setConfirmDelete(null);
      if (selectedId === item.job.id) setSelectedId(null);
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      showToast(t('jobs.toast.actionError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="jobs-workspace">
      <div className="jobs-header">
        <div>
          <strong>{t('jobs.title')}</strong>
          <div className="jobs-hint">{t('jobs.subtitle')}</div>
        </div>
        <button type="button" className="btn-secondary" onClick={() => openForm('create')}>
          {t('jobs.newJob')}
        </button>
      </div>

      {loadError ? <div className="jobs-banner error">{loadError}</div> : null}
      {loadErrors.length > 0 ? (
        <div className="jobs-banner warn">
          <div>{t('jobs.errors.title')}</div>
          {loadErrors.map((e) => (
            <code key={e.path}>{e.path}: {e.error}</code>
          ))}
          <button type="button" className="btn-ghost small" onClick={() => void reload()}>
            {t('jobs.errors.reload')}
          </button>
        </div>
      ) : null}

      <div className="jobs-cols">
        <div className="jobs-list">
          <div className="jobs-filters">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('jobs.search')}
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            >
              <option value="all">{t('jobs.filter.all')}</option>
              <option value="enabled">{t('jobs.filter.enabled')}</option>
              <option value="paused">{t('jobs.filter.paused')}</option>
              <option value="failed">{t('jobs.filter.failed')}</option>
            </select>
          </div>
          {visibleItems.length === 0 ? (
            <div className="jobs-empty">
              <div>{t('jobs.empty')}</div>
              <div className="jobs-hint">{t('jobs.emptyHint')}</div>
            </div>
          ) : (
            visibleItems.map((item) => (
              <button
                key={item.job.id}
                type="button"
                className={`jobs-list-row${item.job.id === selectedId ? ' selected' : ''}`}
                onClick={() => setSelectedId(item.job.id)}
              >
                <span className="jobs-list-name">
                  <span className={`jobs-dot ${item.job.enabled ? 'on' : 'off'}`} />
                  {item.job.name}
                  {item.job.createdBy?.startsWith('agent:') ? (
                    <span className="chip muted">{t('jobs.list.createdByAgent')}</span>
                  ) : null}
                  {item.approvalState === 'pending' ? (
                    <span className="chip warn">{t('jobs.list.pendingApproval')}</span>
                  ) : null}
                  {item.job.autoPaused ? (
                    <span className="chip warn">{t('jobs.list.autoPaused')}</span>
                  ) : null}
                </span>
                <span className="jobs-list-meta">
                  {item.job.schedule?.cron
                    ? formatHuman(item.job.schedule.cron)
                    : item.job.schedule?.every
                      ? `every ${item.job.schedule.every}`
                      : t('jobs.list.noNext')}
                  {' · '}
                  {t('jobs.list.next')}: {shortTime(item.nextFireAt)}
                  {' · '}
                  {t('jobs.list.lastRun')}: {item.lastRun ? shortTime(item.lastRun.startedAt ?? item.lastRun.createdAt) : t('jobs.list.never')}
                </span>
              </button>
            ))
          )}
        </div>

        <div className="jobs-detail">
          {!selected ? (
            <div className="jobs-hint">{t('jobs.detail.selectHint')}</div>
          ) : (
            <>
              <div className="jobs-detail-head">
                <div>
                  <strong>{selected.job.name}</strong>
                  <div className="jobs-hint">{selected.job.id}</div>
                </div>
                <div className="jobs-inline">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busyKey === selected.job.id || selected.approvalState === 'pending'}
                    onClick={() => void runNow(selected)}
                  >
                    {t('jobs.detail.runNow')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={busyKey === selected.job.id || selected.approvalState === 'pending'}
                    title={
                      selected.approvalState === 'pending'
                        ? t('jobs.detail.approvalEnableTitle')
                        : undefined
                    }
                    onClick={() => void toggleEnabled(selected)}
                  >
                    {selected.job.enabled ? t('jobs.detail.pause') : t('jobs.detail.enable')}
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => openForm('edit', selected)}>
                    {t('jobs.detail.edit')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost archive-danger"
                    onClick={() => setConfirmDelete(selected)}
                  >
                    {t('jobs.detail.delete')}
                  </button>
                </div>
              </div>

              {selected.consecutiveFailures > 0 ? (
                <div className="jobs-banner warn">
                  {t('jobs.detail.consecutiveFailures', { count: selected.consecutiveFailures })}
                </div>
              ) : null}

              {selected.approvalState === 'pending' ? (
                <div className="jobs-banner warn">
                  <div>
                    <strong>{t('jobs.detail.approvalTitle')}</strong>
                  </div>
                  <div className="jobs-hint">{t('jobs.detail.approvalHint')}</div>
                  {selected.job.pendingApproval ? (
                    <div className="jobs-hint">
                      {selected.job.pendingApproval.by} ·{' '}
                      {shortTime(selected.job.pendingApproval.requestedAt)} ·{' '}
                      {selected.job.pendingApproval.execFingerprint}
                    </div>
                  ) : (
                    <div className="jobs-hint">{t('jobs.detail.approvalStaleHint')}</div>
                  )}
                  <div className="jobs-inline">
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busyKey === selected.job.id}
                      onClick={() => void approve(selected)}
                    >
                      {t('jobs.detail.approve')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busyKey === selected.job.id}
                      onClick={() => void reject(selected)}
                    >
                      {t('jobs.detail.reject')}
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="jobs-meta-grid">
                <div>
                  <span className="jobs-hint">{t('jobs.detail.agent')}</span>
                  <div>{selected.job.agentId}</div>
                </div>
                <div>
                  <span className="jobs-hint">{t('jobs.detail.model')}</span>
                  <div>
                    {selected.job.model && selected.job.model !== 'inherit'
                      ? selected.job.model
                      : t('jobs.detail.modelInherit')}
                  </div>
                </div>
                <div>
                  <span className="jobs-hint">{t('jobs.detail.schedule')}</span>
                  <div>
                    {selected.job.schedule?.cron
                      ? `${selected.job.schedule.cron}（${formatHuman(selected.job.schedule.cron)}）`
                      : selected.job.schedule?.every}
                  </div>
                </div>
                <div>
                  <span className="jobs-hint">{t('jobs.detail.session')}</span>
                  <div>
                    {selected.job.session?.mode === 'fixed'
                      ? `${t('jobs.detail.sessionFixed')}（${
                          selected.job.session.compactAfterSuccess
                            ? t('jobs.detail.compactOn')
                            : '—'
                        }）`
                      : `${t('jobs.detail.sessionEphemeral')}（${
                          selected.job.session?.autoArchive !== false
                            ? t('jobs.detail.autoArchiveOn')
                            : '—'
                        }）`}
                  </div>
                </div>
                <div>
                  <span className="jobs-hint">{t('jobs.detail.notify')}</span>
                  <div>
                    {selected.job.notify?.instances?.length
                      ? `端点 ${selected.job.notify.instances.join('、')}（${selected.job.notify.template ?? 'brief'}）`
                      : t('jobs.detail.notifyNone')}
                  </div>
                </div>
              </div>

              <div>
                <span className="jobs-hint">{t('jobs.detail.prompt')}</span>
                <pre className="jobs-prompt">{selected.job.prompt}</pre>
              </div>

              {selected.job.script ? (
                <div>
                  <span className="jobs-hint">{t('jobs.detail.script')}</span>
                  <pre className="jobs-prompt">{scriptSummaryText(selected.job.script)}</pre>
                </div>
              ) : null}

              <div>
                <strong>{t('jobs.detail.runs')}</strong>
                {runsError ? <div className="jobs-banner error">{runsError}</div> : null}
                {runs.length === 0 && !runsError ? (
                  <div className="jobs-hint">{t('jobs.detail.noRuns')}</div>
                ) : (
                  <div className="jobs-runs">
                    {runs.map((run) => (
                      <div key={run.id} className="jobs-run-row">
                        <div className="jobs-run-line">
                          <span className={`chip status-${run.status}`}>
                            {t(runStatusKey(run.status) as never)}
                          </span>
                          <span>{shortTime(run.startedAt ?? run.createdAt)}</span>
                          <span>{durationText(run)}</span>
                          <span className="jobs-hint">
                            {run.trigger === 'manual'
                              ? t('jobs.run.triggerManual')
                              : t('jobs.run.triggerSchedule')}
                          </span>
                          {run.scriptExitCode !== undefined ? (
                            <span className="jobs-hint">
                              {t('jobs.detail.scriptExit')}: {run.scriptExitCode ?? '—'}
                            </span>
                          ) : null}
                          {run.error ? (
                            <span className="archive-danger">{t('jobs.run.error')}: {run.error}</span>
                          ) : null}
                          {transcriptAvailable(selected.job) && run.sessionId ? (
                            <button
                              type="button"
                              className="btn-ghost small"
                              onClick={() =>
                                setExpandedRunId((prev) => (prev === run.id ? null : run.id))
                              }
                            >
                              {expandedRunId === run.id
                                ? t('jobs.run.close')
                                : t('jobs.run.viewSession')}
                            </button>
                          ) : null}
                        </div>
                        {run.resultSummary ? (
                          <pre className="jobs-run-result">{run.resultSummary}</pre>
                        ) : null}
                        {expandedRunId === run.id &&
                        run.sessionId &&
                        transcriptAvailable(selected.job) ? (
                          <JobsRunTranscript
                            client={client}
                            sessionId={run.sessionId}
                            onOpenInWorkspace={
                              workspaceOpenable(selected.job) ? props.onOpenSession : undefined
                            }
                          />
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {form ? (
        <JobFormDrawer
          client={client}
          mode={form.mode}
          initial={form.initial}
          agents={agents}
          models={models}
          channels={channels}
          submitting={formSubmitting}
          errorText={formError}
          conflictText={formConflict}
          onSubmit={(input) => void submitForm(input)}
          onCancel={() => setForm(null)}
        />
      ) : null}

      {confirmDelete ? (
        <div className="jobs-form-backdrop" role="dialog" aria-modal="true">
          <div className="jobs-confirm">
            <strong>{t('jobs.delete.title')}</strong>
            <p>{t('jobs.delete.confirm', { name: confirmDelete.job.name })}</p>
            <div className="jobs-form-actions">
              <button type="button" className="btn-ghost" onClick={() => setConfirmDelete(null)}>
                {t('jobs.form.cancel')}
              </button>
              <button
                type="button"
                className="btn-secondary archive-danger"
                onClick={() => void deleteJob(confirmDelete)}
              >
                {t('jobs.delete.ok')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div className="jobs-toast">{toast}</div> : null}
    </div>
  );
}