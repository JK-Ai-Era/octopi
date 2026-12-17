/**
 * Knowledge 管理面 — 公共知识库 / 项目 两级注册
 * 规格：arch/knowledge-admin-ui.md
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  OctopiClient,
  type KnowledgeSourceDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { SourceDetailPanel } from './SourceDetailPanel';
import { DescriptionSourceBadge } from './DescriptionSourceBadge';
import { AgentKnowledgeView } from './AgentKnowledgeView';
import { OpFeedback, useOpFeedback } from './OpFeedback';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';

type Panel = 'global' | 'projects' | 'agents' | 'search';

interface ProjectRow {
  projectKey: string;
  displayName?: string;
  sourceCount: number;
  assignedAgentIds: string[];
}

function statusClass(status: string): string {
  if (status === 'ready') return 'status-ok';
  if (status === 'partial' || status === 'discovering' || status === 'indexing') return 'status-warn';
  if (status === 'error') return 'status-error';
  return 'status-neutral';
}

function SourceRow({
  client,
  agentId,
  agents,
  source,
  onReindex,
  onDelete,
  onPatch,
  onChanged,
  extra,
}: {
  client: OctopiClient;
  agentId: string;
  agents: string[];
  source: KnowledgeSourceDto;
  onReindex: () => void | Promise<unknown>;
  onDelete: () => void;
  onPatch: (patch: Record<string, unknown>) => Promise<void> | void;
  onChanged?: () => void;
  extra?: React.ReactNode;
}) {
  const [desc, setDesc] = useState(source.description ?? '');
  const [open, setOpen] = useState(false);
  const [hideOpen, setHideOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [jobControl, setJobControl] = useState<{
    aborted: boolean;
    canAbort: boolean;
    canResume: boolean;
  } | null>(null);
  const { op, busy, show, run } = useOpFeedback();
  const t = useT();
  useEffect(() => setDesc(source.description ?? ''), [source.description]);

  // 中止/继续 互斥：按任务读数刷新（与全局工具栏同一语义）
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const d = await client.getKnowledgeSourceDetail(agentId, source.id);
        if (stop || !d?.jobControl) return;
        setJobControl({
          aborted: d.jobControl.aborted,
          canAbort: d.jobControl.canAbort,
          canResume: d.jobControl.canResume,
        });
      } catch {
        /* 控制按钮读数失败不阻断主面板 */
      }
    };
    void load();
    // 放宽轮询，降低索引期对 Knowledge Engine 的请求压力
    const timer = setInterval(() => void load(), 8000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [agentId, busy, client, source.id]);

  const isGlobal = source.scopeRef.level === 'global';
  const nextDesc = desc.trim();
  const prevDesc = source.description ?? '';
  const dirty = nextDesc !== prevDesc;

  const saveDesc = useCallback(async () => {
    if (saving || !dirty) return;
    setSaving(true);
    try {
      await onPatch({ description: nextDesc ? nextDesc : null });
    } finally {
      setSaving(false);
    }
  }, [dirty, nextDesc, onPatch, saving]);

  return (
    <div className="kn-source-row">
      <div className="kn-source-main">
        <div className="kn-source-title">
          <button
            type="button"
            className="btn-ghost small kn-expand"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            {open ? '▾' : '▸'}
          </button>
          <strong>{source.displayName}</strong>
          <span className={`small ${statusClass(source.status)}`}>{source.status}</span>
          <span className="small muted mono">{source.kind}</span>
          {source.status === 'discovering' || source.status === 'indexing' ? (
            <span className="small muted kn-coverage">
              {t('knowledgeAdminPanel.coverageScanning')}
            </span>
          ) : source.coverage != null ? (
            <span className="small muted kn-coverage">
              {t('knowledgeAdminPanel.coveragePercent', {
                percent: Math.round(source.coverage * 100),
              })}
            </span>
          ) : null}
        </div>
        <div className="small mono muted">{source.location}</div>
        {source.status === 'error' && source.errors && source.errors.length > 0 ? (
          <div className="small status-error kn-source-error">
            {t('knowledgeAdminPanel.sourceErrorPrefix')}
            {source.errors[source.errors.length - 1]!.message}
          </div>
        ) : null}
        <div className="kn-source-desc">
          <div className="kn-source-desc-row">
            <input
              value={desc}
              placeholder={t('knowledgeAdminPanel.descPlaceholder')}
              onChange={(e) => setDesc(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void saveDesc();
                }
              }}
              onBlur={() => void saveDesc()}
            />
            <button
              type="button"
              className="btn-primary small"
              disabled={!dirty || saving}
              onClick={() => void saveDesc()}
            >
              {saving ? t('knowledgeAdminPanel.saving') : t('knowledgeAdminPanel.save')}
            </button>
          </div>
          {source.generatedDescription && (
            <div className="small muted">
              {t('knowledgeAdminPanel.generatedLabel')}
              <DescriptionSourceBadge source={source.generatedDescriptionSource} />
              {source.generatedDescription.slice(0, 120)}
            </div>
          )}
          {!source.description && !source.generatedDescription && (
            <div className="small muted">{t('knowledgeAdminPanel.descHint')}</div>
          )}
        </div>
        {isGlobal && (
          <div className="kn-hide">
            <button
              type="button"
              className="btn-ghost small"
              onClick={() => setHideOpen((v) => !v)}
            >
              {hideOpen
                ? t('knowledgeAdminPanel.hideListCollapse')
                : t('knowledgeAdminPanel.hideListOpen')}
            </button>
            {hideOpen && (
              <GlobalHideList
                client={client}
                agents={agents}
                sourceId={source.id}
                onChanged={onChanged}
              />
            )}
          </div>
        )}
        {extra}
        {open && (
          <SourceDetailPanel
            client={client}
            agentId={agentId}
            sourceId={source.id}
            onChanged={onChanged}
          />
        )}
      </div>
      <div className="kn-source-actions">
        <button
          type="button"
          className="btn-secondary small"
          disabled={busy === 'reindex'}
          onClick={() =>
            void run(
              'reindex',
              async () => {
                await onReindex();
                return null;
              },
              () => {
                show(t('knowledgeAdminPanel.reindexStarted'), 'info');
                onChanged?.();
              },
            )
          }
        >
          {busy === 'reindex' ? t('knowledgeAdminPanel.reindexing') : t('knowledgeAdminPanel.reindex')}
        </button>
        {jobControl?.canAbort && (
          <button
            type="button"
            className="btn-ghost small"
            disabled={busy === 'abort'}
            onClick={() =>
              void run(
                'abort',
                () => client.abortKnowledgeSourceJobs(agentId, source.id),
                (r) => {
                  const tail = r.runningJobs ?? 0;
                  show(
                    tail > 0
                      ? t('knowledgeAdminPanel.abortDoneTail', {
                          queued: r.cancelledQueued,
                          tail,
                        })
                      : t('knowledgeAdminPanel.abortDone', { queued: r.cancelledQueued }),
                    'warn',
                  );
                  onChanged?.();
                },
              )
            }
          >
            {busy === 'abort' ? t('knowledgeAdminPanel.aborting') : t('knowledgeAdminPanel.abort')}
          </button>
        )}
        {!jobControl?.canAbort && jobControl?.canResume && (
          <button
            type="button"
            className="btn-secondary small"
            disabled={busy === 'resume'}
            onClick={() =>
              void run(
                'resume',
                () => client.resumeKnowledgeSourceJobs(agentId, source.id),
                (r) => {
                  show(
                    t('knowledgeAdminPanel.resumeDone', {
                      restored: r.restoredCancelled,
                      embed: r.embedQueued,
                    }),
                    'ok',
                  );
                  onChanged?.();
                },
              )
            }
          >
            {busy === 'resume' ? t('knowledgeAdminPanel.resuming') : t('knowledgeAdminPanel.resume')}
          </button>
        )}
        <button type="button" className="btn-ghost small" onClick={onDelete}>
          {t('knowledgeAdminPanel.uninstall')}
        </button>
      </div>
      <OpFeedback op={op} />
    </div>
  );
}

/** 公共库源：对 Agent 隐藏 / 取消隐藏 */
function GlobalHideList({
  client,
  agents,
  sourceId,
  onChanged,
}: {
  client: OctopiClient;
  agents: string[];
  sourceId: string;
  onChanged?: () => void;
}) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [err, setErr] = useState<string | null>(null);
  const t = useT();

  const load = useCallback(async () => {
    try {
      setErr(null);
      // 复用 visibility 摘要：hiddenSourceIds 不含 per-source；用 detail
      const detail = await client.getKnowledgeSourceDetail('default', sourceId);
      setHidden(new Set(detail?.hiddenForAgentIds ?? []));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [client, sourceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (agent: string, isHidden: boolean) => {
    try {
      setErr(null);
      await client.setKnowledgeVisibility(agent, {
        op: isHidden ? 'unhide' : 'hide',
        sourceId,
      });
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="kn-hide-list">
      {err && <div className="small status-error">{err}</div>}
      {agents.map((a) => {
        const isHidden = hidden.has(a);
        return (
          <label key={a} className="kn-mount-item">
            <input
              type="checkbox"
              checked={isHidden}
              onChange={() => void toggle(a, isHidden)}
            />
            <span className="mono">{a}</span>
            <span className="small muted">
              {isHidden ? t('knowledgeAdminPanel.hidden') : t('knowledgeAdminPanel.visible')}
            </span>
          </label>
        );
      })}
      {agents.length === 0 && (
        <div className="small muted">{t('knowledgeAdminPanel.noAgents')}</div>
      )}
    </div>
  );
}

export function KnowledgeAdminPanel({ agentId }: { agentId: string }) {
  const client = useMemo(
    () => new OctopiClient({ baseUrl: resolveDefaultBase(), apiKey: getConsoleKey() || undefined, registryToken: getRegistryToken() || undefined }),
    [],
  );
  const [panel, setPanel] = useState<Panel>('global');
  const [globalSources, setGlobalSources] = useState<KnowledgeSourceDto[]>([]);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [projectSources, setProjectSources] = useState<KnowledgeSourceDto[]>([]);
  const [agents, setAgents] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { op: globalOp, busy: opBusy, show: showOp, run: runOp } = useOpFeedback();
  const t = useT();

  const [newProjectKey, setNewProjectKey] = useState('');
  const [newSource, setNewSource] = useState({
    kind: 'directory',
    location: '',
    displayName: '',
    description: '',
  });
  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<
    Array<{ sourceId: string; path: string; startLine: number; endLine: number; score: number; snippet: string }>
  >([]);
  const [searchMeta, setSearchMeta] = useState<string>('');
  const [stats, setStats] = useState<Record<string, number>>({});
  const [progress, setProgress] = useState<{
    sourceId: string;
    path?: string;
    status: string;
    detail?: string;
  } | null>(null);
  const [selectedAgentView, setSelectedAgentView] = useState(agentId);
  const [booted, setBooted] = useState(false);
  const [projectSourcesLoading, setProjectSourcesLoading] = useState(false);
  const [fetchFailed, setFetchFailed] = useState(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const refreshBusyRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const wsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    // 合并并发：索引 WS + 轮询会叠请求，打满浏览器连接（ERR_INSUFFICIENT_RESOURCES）
    if (refreshBusyRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshBusyRef.current = true;
    try {
      setError(null);
      setFetchFailed(false);
      const results = await Promise.allSettled([
        client.listKnowledgeSources(agentId, { scopeLevel: 'global' }),
        client.listKnowledgeProjects(agentId),
        client.getAgents(),
        client.getKnowledgeStats(agentId),
      ]);
      const [globalsR, projsR, agentListR, stR] = results;
      let softBusy = false;
      const noteFailure = (r: PromiseSettledResult<unknown>): boolean => {
        if (r.status !== 'rejected') return false;
        const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
        if (msg.includes('knowledge_http_timeout') || msg.includes('busy')) {
          softBusy = true;
          return true;
        }
        throw r.reason;
      };
      noteFailure(globalsR);
      noteFailure(projsR);
      noteFailure(agentListR);
      noteFailure(stR);
      if (globalsR.status === 'fulfilled') setGlobalSources(globalsR.value);
      if (projsR.status === 'fulfilled') setProjects(projsR.value);
      if (agentListR.status === 'fulfilled') {
        setAgents(agentListR.value.map((a) => a.id));
      }
      if (stR.status === 'fulfilled') setStats(stR.value);
      if (globalsR.status === 'fulfilled' || stR.status === 'fulfilled') {
        setBooted(true);
      }
      if (selectedProject) {
        setProjectSourcesLoading(projectSources.length === 0);
        try {
          const ps = await client.listKnowledgeSources(agentId, {
            scopeLevel: 'project',
            projectKey: selectedProject,
          });
          setProjectSources(ps);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('knowledge_http_timeout') || msg.includes('busy')) {
            softBusy = true;
          } else {
            throw err;
          }
        } finally {
          setProjectSourcesLoading(false);
        }
      }
      if (softBusy) {
        setFetchFailed(true);
        setError(t('knowledgeAdminPanel.busyError'));
      }
    } catch (err) {
      setFetchFailed(true);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      refreshBusyRef.current = false;
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        void refresh();
      }
    }
  }, [agentId, client, selectedProject, t]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // 切换项目时立刻进入加载态，避免沿用上一项目列表或闪「尚无源」
  useEffect(() => {
    if (!selectedProject) return;
    setProjectSourcesLoading(true);
  }, [selectedProject]);

  // WS：knowledge.index.progress（系统级）
  useEffect(() => {
    client.on({
      onEvent: (_sid, event) => {
        if (event.type !== 'knowledge.index.progress') return;
        const d = (event.data ?? {}) as {
          type?: string;
          sourceId?: string;
          path?: string;
          status?: string;
          detail?: string;
        };
        setProgress({
          sourceId: d.sourceId ?? '',
          path: d.path,
          status: d.status ?? '',
          detail: d.detail,
        });
        // job 级事件每文件一条；只在 source/error 收敛后刷列表，避免请求风暴
        const significant =
          d.type === 'source' || d.type === 'error' || d.status === 'ready' || d.status === 'error';
        if (!significant) return;
        if (wsRefreshTimerRef.current) clearTimeout(wsRefreshTimerRef.current);
        wsRefreshTimerRef.current = setTimeout(() => {
          wsRefreshTimerRef.current = null;
          void refreshRef.current();
        }, 800);
      },
    });
    client.connect();
    return () => {
      if (wsRefreshTimerRef.current) clearTimeout(wsRefreshTimerRef.current);
      client.disconnect();
    };
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const hasActiveIndexing = useMemo(() => {
    const all = [...globalSources, ...projectSources];
    const jobsActive = (stats.jobsQueued ?? 0) > 0 || (stats.jobsRunning ?? 0) > 0;
    // 只有真正在跑任务才算 indexing；pending 且无任务 = 尚未开始，不得谎报「索引中」
    // 全部可见源都处于暂停态（aborted）时同样不算 indexing——暂停不是进行中
    const sources = stats.sources ?? 0;
    const allAborted = sources > 0 && (stats.abortedSources ?? 0) >= sources;
    if (allAborted) return false;
    return (
      jobsActive ||
      all.some((s) => s.status === 'discovering' || (s.status === 'pending' && jobsActive))
    );
  }, [globalSources, projectSources, stats]);

  useEffect(() => {
    if (!hasActiveIndexing) return;
    const timer = setInterval(() => void refresh(), 8000);
    return () => clearInterval(timer);
  }, [hasActiveIndexing, refresh]);

  const registerSource = async (scope: { level: 'global' | 'project'; key: string }) => {
    if (!newSource.location.trim()) return;
    setBusy(true);
    try {
      await client.createKnowledgeSource(agentId, {
        kind: newSource.kind,
        location: newSource.location.trim(),
        scopeRef: scope,
        displayName: newSource.displayName.trim() || undefined,
        description: newSource.description.trim() || undefined,
      });
      setNewSource({ kind: 'directory', location: '', displayName: '', description: '' });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const patchSource = async (sourceId: string, patch: Record<string, unknown>) => {
    try {
      await client.updateKnowledgeSource(agentId, sourceId, patch);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleMount = async (agent: string, projectKey: string, mounted: boolean) => {
    try {
      await client.setKnowledgeVisibility(agent, {
        op: mounted ? 'unassignProject' : 'assignProject',
        projectKey,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const selected = projects.find((p) => p.projectKey === selectedProject);

  return (
    <div className="kn-admin">
      <div className="kn-admin-nav">
        <button
          type="button"
          className={panel === 'global' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setPanel('global')}
        >
          {t('knowledgeAdminPanel.tabGlobal')}
        </button>
        <button
          type="button"
          className={panel === 'projects' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setPanel('projects')}
        >
          {t('knowledgeAdminPanel.tabProjects')}
        </button>
        <button
          type="button"
          className={panel === 'agents' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setPanel('agents')}
        >
          {t('knowledgeAdminPanel.tabAgents')}
        </button>
        <button
          type="button"
          className={panel === 'search' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setPanel('search')}
        >
          {t('knowledgeAdminPanel.tabSearch')}
        </button>
      </div>

      {error && <div className="kn-error">{error}</div>}

      <div className="kn-stats small muted mono">
        {!booted && !fetchFailed ? (
          <span>{t('knowledgeAdminPanel.loading')}</span>
        ) : fetchFailed && !booted ? (
          <span>{t('knowledgeAdminPanel.fetchFailedShort')}</span>
        ) : (
          <>
            <span title={t('knowledgeAdminPanel.statsScopeHint')}>
              {t('knowledgeAdminPanel.statsScopeLabel')}
            </span>
            {' · '}
            {t('knowledgeAdminPanel.statsSources', { count: stats.sources ?? 0 })}
            {' · '}
            {t('knowledgeAdminPanel.statsFiles', { count: stats.files ?? 0 })}
            {' · '}
            {t('knowledgeAdminPanel.statsChunks', { count: stats.chunks ?? 0 })}
            {' · '}
            {t('knowledgeAdminPanel.statsEmbeddable', { count: stats.embeddableChunks ?? 0 })}
            {' · '}
            {t('knowledgeAdminPanel.statsEmbeddings', { count: stats.embeddings ?? 0 })}
            {(stats.embeddableChunks ?? 0) > 0 && `/${stats.embeddableChunks}`}
            {' · '}
            {t('knowledgeAdminPanel.statsJobs', {
              queued: stats.jobsQueued ?? 0,
              running: stats.jobsRunning ?? 0,
            })}
          </>
        )}
        {(stats.abortedSources ?? 0) > 0 && (
          <span className="status-warn">
            {' · '}
            {t('knowledgeAdminPanel.sourcesPaused', { count: stats.abortedSources ?? 0 })}
          </span>
        )}
        {booted && hasActiveIndexing && (
          <span className="status-warn">
            {' · '}
            {t('knowledgeAdminPanel.indexingHint')}
          </span>
        )}
        {booted &&
          !hasActiveIndexing &&
          (stats.embeddings ?? 0) < (stats.embeddableChunks ?? 0) &&
          (stats.embeddableChunks ?? 0) > 0 && (
            <span className="status-warn"> · {t('knowledgeAdminPanel.vectorsPending')}</span>
          )}
        {booted &&
          !hasActiveIndexing &&
          (stats.embeddableChunks ?? 0) > 0 &&
          (stats.embeddings ?? 0) >= (stats.embeddableChunks ?? 0) && (
            <span className="status-ok"> · {t('knowledgeAdminPanel.ready')}</span>
          )}
        {booted &&
          !hasActiveIndexing &&
          (stats.embeddableChunks ?? 0) === 0 &&
          (stats.chunks ?? 0) > 0 && (
            <span className="status-ok"> · {t('knowledgeAdminPanel.readyNoVectors')}</span>
          )}
        {hasActiveIndexing ? (
          <button
            type="button"
            className="btn-ghost small"
            style={{ marginLeft: 8 }}
            disabled={opBusy === 'abortAll'}
            onClick={() =>
              void runOp(
                'abortAll',
                () => client.abortAllKnowledgeJobs(agentId),
                (r) => {
                  const tail = r.runningJobs ?? 0;
                  showOp(
                    tail > 0
                      ? t('knowledgeAdminPanel.abortAllDoneTail', {
                          queued: r.cancelledQueued,
                          tail,
                        })
                      : t('knowledgeAdminPanel.abortAllDone', { queued: r.cancelledQueued }),
                    'warn',
                  );
                  void refresh();
                },
              )
            }
          >
            {opBusy === 'abortAll'
              ? t('knowledgeAdminPanel.aborting')
              : t('knowledgeAdminPanel.abortAll')}
          </button>
        ) : (
          (stats.abortedSources ?? 0) > 0 ||
          (stats.embeddableChunks ?? 0) > (stats.embeddings ?? 0) ||
          (stats.jobsQueued ?? 0) > 0 ||
          (stats.jobsRunning ?? 0) > 0 ? (
            <button
              type="button"
              className="btn-secondary small"
              style={{ marginLeft: 8 }}
              disabled={opBusy === 'resumeAll'}
              onClick={() =>
                void runOp(
                  'resumeAll',
                  () => client.resumeAllKnowledgeJobs(agentId),
                  (r) => {
                    showOp(
                      t('knowledgeAdminPanel.resumeAllDone', {
                        restored: r.restoredCancelled,
                        embed: r.embedQueued,
                      }),
                      'ok',
                    );
                    void refresh();
                  },
                )
              }
            >
              {opBusy === 'resumeAll'
                ? t('knowledgeAdminPanel.resuming')
                : t('knowledgeAdminPanel.resumeAll')}
            </button>
          ) : null
        )}
      </div>
      <OpFeedback op={globalOp} />

      {progress && (
        <div className="kn-progress small" title={progress.path ?? undefined}>
          <span className="status-warn">{t('knowledgeAdminPanel.progressLabel')}</span>
          <span className="mono">{progress.sourceId}</span>
          {progress.path && <span className="mono muted kn-progress-path">{progress.path}</span>}
          <span>{progress.status}</span>
          {progress.detail && <span className="muted">{progress.detail}</span>}
          <button type="button" className="btn-ghost small" onClick={() => setProgress(null)}>
            {t('knowledgeAdminPanel.progressClear')}
          </button>
        </div>
      )}

      {panel === 'global' && (
        <section className="panel kn-panel">
          <header className="kn-panel-header">
            <h2>{t('knowledgeAdminPanel.globalTitle')}</h2>
            <span className="small muted">{t('knowledgeAdminPanel.globalSubtitle')}</span>
          </header>

          <div className="kn-register">
            <strong className="small">{t('knowledgeAdminPanel.registerGlobalTitle')}</strong>
            <div className="kn-form-row">
              <select
                value={newSource.kind}
                onChange={(e) => setNewSource((s) => ({ ...s, kind: e.target.value }))}
              >
                <option value="directory">directory</option>
                <option value="file">file</option>
                <option value="workspace">workspace</option>
                <option value="url">url</option>
                <option value="connector">connector</option>
              </select>
              <input
                placeholder={t('knowledgeAdminPanel.locationPlaceholder')}
                value={newSource.location}
                onChange={(e) => setNewSource((s) => ({ ...s, location: e.target.value }))}
              />
              <input
                placeholder="displayName"
                value={newSource.displayName}
                onChange={(e) => setNewSource((s) => ({ ...s, displayName: e.target.value }))}
              />
              <button
                type="button"
                className="btn-primary small"
                disabled={busy || !newSource.location.trim()}
                onClick={() => registerSource({ level: 'global', key: 'global' })}
              >
                {t('knowledgeAdminPanel.register')}
              </button>
            </div>
          </div>

          <div className="kn-list">
            {!booted && !fetchFailed && globalSources.length === 0 && (
              <div className="small muted">{t('knowledgeAdminPanel.loading')}</div>
            )}
            {fetchFailed && globalSources.length === 0 && (
              <div className="small muted">{t('knowledgeAdminPanel.fetchFailedRetry')}</div>
            )}
            {booted && !fetchFailed && globalSources.length === 0 && (
              <div className="small muted">{t('knowledgeAdminPanel.noGlobalSources')}</div>
            )}
            {globalSources.map((s) => (
              <SourceRow
                key={s.id}
                client={client}
                agentId={agentId}
                agents={agents}
                source={s}
                onReindex={() =>
                  client.reindexKnowledgeSource(agentId, s.id).then(() => refresh())
                }
                onDelete={() => {
                  if (confirm(t('knowledgeAdminPanel.uninstallConfirm', { name: s.displayName }))) {
                    void client.deleteKnowledgeSource(agentId, s.id).then(refresh);
                  }
                }}
                onPatch={(patch) => patchSource(s.id, patch)}
                onChanged={refresh}
              />
            ))}
          </div>
        </section>
      )}

      {panel === 'projects' && (
        <div className="kn-projects-layout">
          <section className="panel kn-panel kn-project-list">
            <header className="kn-panel-header">
              <h2>{t('knowledgeAdminPanel.projectsTitle')}</h2>
              <span className="small muted">{t('knowledgeAdminPanel.projectsSubtitle')}</span>
            </header>
            <div className="kn-form-row">
              <input
                placeholder="projectKey"
                value={newProjectKey}
                onChange={(e) => setNewProjectKey(e.target.value)}
              />
              <button
                type="button"
                className="btn-secondary small"
                disabled={!newProjectKey.trim()}
                onClick={() => {
                  const key = newProjectKey.trim();
                  void client
                    .createKnowledgeProject(
                      agentId,
                      key,
                      undefined,
                    )
                    .then(() => {
                      setNewProjectKey('');
                      setSelectedProject(key);
                      return refresh();
                    })
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                }}
              >
                {t('knowledgeAdminPanel.newProject')}
              </button>
            </div>
            <div className="kn-list">
              {projects.length === 0 && (
                <div className="small muted">{t('knowledgeAdminPanel.noProjects')}</div>
              )}
              {projects.map((p) => (
                <button
                  key={p.projectKey}
                  type="button"
                  className={
                    selectedProject === p.projectKey
                      ? 'kn-project-item kn-project-item-active'
                      : 'kn-project-item'
                  }
                  onClick={() => setSelectedProject(p.projectKey)}
                >
                  <div>
                    <strong>{p.displayName || p.projectKey}</strong>
                    <div className="small muted mono">{p.projectKey}</div>
                  </div>
                  <div className="small muted">
                    {t('knowledgeAdminPanel.projectRowSources', { count: p.sourceCount })}
                    {' · '}
                    {p.assignedAgentIds.length > 0
                      ? t('knowledgeAdminPanel.projectRowVisibleTo', {
                          agents: p.assignedAgentIds.join(', '),
                        })
                      : t('knowledgeAdminPanel.notMounted')}
                  </div>
                </button>
              ))}
            </div>
          </section>

          <section className="panel kn-panel">
            {!selected && (
              <div className="kn-empty small muted">
                {t('knowledgeAdminPanel.selectProjectHint')}
              </div>
            )}
            {selected && (
              <>
                <header className="kn-panel-header">
                  <h2>{selected.displayName || selected.projectKey}</h2>
                  <span className="small muted mono">{selected.projectKey}</span>
                </header>

                <div className="kn-mount">
                  <strong className="small">{t('knowledgeAdminPanel.mountTitle')}</strong>
                  {selected.assignedAgentIds.length === 0 && (
                    <div className="kn-warn small">{t('knowledgeAdminPanel.mountWarn')}</div>
                  )}
                  <div className="kn-mount-list">
                    {agents.map((a) => {
                      const mounted = selected.assignedAgentIds.includes(a);
                      return (
                        <label key={a} className="kn-mount-item">
                          <input
                            type="checkbox"
                            checked={mounted}
                            onChange={() => void toggleMount(a, selected.projectKey, mounted)}
                          />
                          <span className="mono">{a}</span>
                          <span className="small muted">
                            {mounted
                              ? t('knowledgeAdminPanel.mounted')
                              : t('knowledgeAdminPanel.notMounted')}
                          </span>
                        </label>
                      );
                    })}
                    {agents.length === 0 && (
                      <div className="small muted">{t('knowledgeAdminPanel.noAgents')}</div>
                    )}
                  </div>
                </div>

                <div className="kn-register">
                  <strong className="small">{t('knowledgeAdminPanel.projectSourcesTitle')}</strong>
                  <div className="kn-form-row">
                    <select
                      value={newSource.kind}
                      onChange={(e) => setNewSource((s) => ({ ...s, kind: e.target.value }))}
                    >
                      <option value="directory">directory</option>
                      <option value="file">file</option>
                      <option value="workspace">workspace</option>
                      <option value="url">url</option>
                      <option value="connector">connector</option>
                    </select>
                    <input
                      placeholder="location"
                      value={newSource.location}
                      onChange={(e) => setNewSource((s) => ({ ...s, location: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="btn-primary small"
                      disabled={busy || !newSource.location.trim()}
                      onClick={() =>
                        registerSource({ level: 'project', key: selected.projectKey })
                      }
                    >
                      {t('knowledgeAdminPanel.registerToProject')}
                    </button>
                  </div>
                </div>

                <div className="kn-list">
                  {projectSourcesLoading && projectSources.length === 0 && !fetchFailed && (
                    <div className="small muted">{t('knowledgeAdminPanel.loading')}</div>
                  )}
                  {fetchFailed && projectSources.length === 0 && !projectSourcesLoading && (
                    <div className="small muted">{t('knowledgeAdminPanel.fetchFailedRetry')}</div>
                  )}
                  {!projectSourcesLoading && !fetchFailed && projectSources.length === 0 && (
                    <div className="small muted">{t('knowledgeAdminPanel.noProjectSources')}</div>
                  )}
                  {projectSources.map((s) => (
                    <SourceRow
                      key={s.id}
                      client={client}
                      agentId={agentId}
                      agents={agents}
                      source={s}
                      onReindex={() =>
                        client.reindexKnowledgeSource(agentId, s.id).then(() => refresh())
                      }
                      onDelete={() => {
                        if (
                          confirm(
                            t('knowledgeAdminPanel.uninstallConfirm', { name: s.displayName }),
                          )
                        ) {
                          void client.deleteKnowledgeSource(agentId, s.id).then(refresh);
                        }
                      }}
                      onPatch={(patch) => patchSource(s.id, patch)}
                      onChanged={refresh}
                    />
                  ))}
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {panel === 'agents' && (
        <AgentKnowledgeView
          client={client}
          agents={agents}
          selectedAgentId={selectedAgentView || agentId}
          onSelectAgent={setSelectedAgentView}
          onOpenProject={(key) => {
            setSelectedProject(key);
            setPanel('projects');
            void refresh();
          }}
        />
      )}

      {panel === 'search' && (
        <section className="panel kn-panel">
          <header className="kn-panel-header">
            <h2>{t('knowledgeAdminPanel.searchTitle')}</h2>
            <span className="small muted">{t('knowledgeAdminPanel.searchSubtitle')}</span>
          </header>
          <div className="kn-form-row">
            <input
              placeholder={t('knowledgeAdminPanel.searchPlaceholder')}
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void client
                    .searchKnowledge(agentId, searchQ, { limit: 8 })
                    .then((r) => {
                      setSearchHits(r.hits);
                      setSearchMeta(
                        t('knowledgeAdminPanel.searchMeta', {
                          hits: r.hits.length,
                          vector: r.usedVector
                            ? t('knowledgeAdminPanel.toggleOn')
                            : t('knowledgeAdminPanel.toggleOff'),
                          coverage: Math.round((r.coverage ?? 0) * 100),
                        }),
                      );
                    })
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                }
              }}
            />
            <button
              type="button"
              className="btn-primary small"
              onClick={() => {
                void client
                  .searchKnowledge(agentId, searchQ, { limit: 8 })
                  .then((r) => {
                    setSearchHits(r.hits);
                    setSearchMeta(
                      t('knowledgeAdminPanel.searchMeta', {
                        hits: r.hits.length,
                        vector: r.usedVector
                          ? t('knowledgeAdminPanel.toggleOn')
                          : t('knowledgeAdminPanel.toggleOff'),
                        coverage: Math.round((r.coverage ?? 0) * 100),
                      }),
                    );
                  })
                  .catch((err) => setError(err instanceof Error ? err.message : String(err)));
              }}
            >
              {t('knowledgeAdminPanel.search')}
            </button>
          </div>
          {searchMeta && <div className="small muted mono">{searchMeta}</div>}
          <div className="kn-list">
            {searchHits.map((h, i) => (
              <div key={`${h.sourceId}-${h.path}-${i}`} className="kn-hit">
                <div className="small mono">
                  {h.path}:{h.startLine}-{h.endLine} · score {h.score.toFixed(3)}
                </div>
                <pre className="kn-hit-snippet">{h.snippet}</pre>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
