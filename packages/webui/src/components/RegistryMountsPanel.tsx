/**
 * 知识挂载（arch/multi-tenancy.md §6，M2）：租户知识源（registry 定义面）+ 挂载关系。
 * 与 KnowledgeAdminPanel（知识执法面/agent 视角）分轨；本面板写 /registry/* 定义面，
 * 物化补偿由路由层按「少可见」纪律处理。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryKnowledgeSourceDto,
  RegistryMountConsumerTypeDto,
  RegistryMountDto,
  RegistryUserDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

interface MountsState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  sources: RegistryKnowledgeSourceDto[];
  mounts: RegistryMountDto[];
  /** 当前身份（platform 源删除的展示层禁用判定；服务端闸才是真授权） */
  me: RegistryUserDto | null;
  /** me 辅助加载失败原因（失败时 platform 源删除保守禁用，需显式告知，复审 F3） */
  meError: string;
}

const CONSUMER_KEYS = {
  agent: 'registryMounts.consumerAgent',
  session: 'registryMounts.consumerSession',
  project: 'registryMounts.consumerProject',
} as const;

export function RegistryMountsPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('registryMounts.title')}>
      <RegistryMountsPanelBody />
    </RegistryIdentityGate>
  );
}

function RegistryMountsPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<MountsState>({
    loading: true,
    error: '',
    forbidden: false,
    sources: [],
    mounts: [],
    me: null,
    meError: '',
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  // 登记知识源
  const [srcName, setSrcName] = useState('');
  const [srcLocation, setSrcLocation] = useState('');
  const [srcKind, setSrcKind] = useState('directory');
  // 新建挂载
  const [mConsumerType, setMConsumerType] = useState<RegistryMountConsumerTypeDto>('agent');
  const [mConsumerId, setMConsumerId] = useState('');
  const [mSourceId, setMSourceId] = useState('');
  const [mAgentRef, setMAgentRef] = useState('');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      const [sources, mounts, meResult] = await Promise.all([
        client.registryListKnowledgeSources(),
        client.registryListMounts(),
        client.registryMe().then(
          (me) => ({ me, error: '' }),
          (err: unknown) => ({ me: null, error: errorMessage(err) }),
        ),
      ]);
      setState({
        loading: false,
        error: '',
        forbidden: false,
        sources,
        mounts,
        me: meResult.me,
        meError: meResult.error,
      });
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        error: isForbiddenError(err) ? '' : t('registryMounts.loadFailed', { error: errorMessage(err) }),
      }));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setActionError('');
    try {
      await action();
      await load();
    } catch (err) {
      setActionError(isForbiddenError(err) ? t('registryMounts.forbidden') : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const sourceName = (sourceId: string): string =>
    state.sources.find((s) => s.sourceId === sourceId)?.name ?? sourceId;

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('registryMounts.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('registryMounts.titleDesc')}
      </p>
      {state.loading && <div className="small muted">…</div>}
      {state.forbidden && <div className="small status-error">{t('registryMounts.forbidden')}</div>}
      {state.error && <div className="small status-error">{state.error}</div>}
      {state.meError && (
        <div className="small status-error">{t('registryMounts.loadFailed', { error: state.meError })}</div>
      )}

      {/* 知识源 */}
      {!state.loading && !state.forbidden && (
        <div style={{ display: 'grid', gap: 6 }}>
          <strong className="small">{t('registryMounts.sourcesTitle')}</strong>
          {state.sources.length === 0 && <div className="small muted">{t('registryMounts.empty')}</div>}
          {state.sources.map((s) => (
            <div
              key={s.sourceId}
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                flexWrap: 'wrap',
                padding: '6px 8px',
                border: '1px solid var(--border, #ddd)',
                borderRadius: 6,
              }}
            >
              <strong className="small">{s.name}</strong>
              <span className="small muted">
                {s.scope === 'platform'
                  ? t('registryMounts.sourceScopePlatform')
                  : t('registryMounts.sourceScopeTenant')}
              </span>
              <span className="small muted">{s.sourceId}</span>
              <span style={{ flex: 1 }} />
              <button
                type="button"
                className="btn-secondary small"
                // 评审 m5：platform 源非平台 admin 恒 403——展示层禁用（服务端闸仍是真授权）
                disabled={busy || (s.scope === 'platform' && state.me?.isPlatformAdmin !== true)}
                title={
                  s.scope === 'platform' && state.me?.isPlatformAdmin !== true
                    ? t('registryMounts.platformSourceHint')
                    : undefined
                }
                onClick={() => {
                  if (window.confirm(t('registryMounts.deleteSourceConfirm'))) {
                    void run(() => client.registryDeleteKnowledgeSource(s.sourceId));
                  }
                }}
              >
                {t('registryMounts.deleteSource')}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 挂载关系 */}
      {!state.loading && !state.forbidden && (
        <div style={{ display: 'grid', gap: 6 }}>
          <strong className="small">{t('registryMounts.mountsTitle')}</strong>
          {state.mounts.length === 0 && <div className="small muted">{t('registryMounts.empty')}</div>}
          {state.mounts.map((m) => (
            <div
              key={m.mountId}
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                flexWrap: 'wrap',
                padding: '6px 8px',
                border: '1px solid var(--border, #ddd)',
                borderRadius: 6,
              }}
            >
              <span className="small">
                {t(CONSUMER_KEYS[m.consumerType])} <strong>{m.consumerId}</strong>
              </span>
              <span className="small muted">→ {sourceName(m.sourceId)}</span>
              {m.agentRef && <span className="small muted">(agent: {m.agentRef})</span>}
              <span style={{ flex: 1 }} />
              <button
                type="button"
                className="btn-secondary small"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('registryMounts.deleteMountConfirm'))) {
                    void run(() => client.registryDeleteMount(m.mountId));
                  }
                }}
              >
                {t('registryMounts.deleteMount')}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 登记知识源 */}
      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8, maxWidth: 460 }}>
          <strong className="small">{t('registryMounts.newSourceTitle')}</strong>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newSourceName')}
            <input value={srcName} onChange={(e) => setSrcName(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newSourceLocation')}
            <input value={srcLocation} onChange={(e) => setSrcLocation(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newSourceKind')}
            <select value={srcKind} onChange={(e) => setSrcKind(e.target.value)}>
              <option value="directory">directory</option>
              <option value="url">url</option>
            </select>
          </label>
          <div>
            <button
              type="button"
              className="btn-primary small"
              disabled={busy || !srcName.trim() || !srcLocation.trim()}
              onClick={() =>
                void run(async () => {
                  await client.registryCreateKnowledgeSource({
                    name: srcName.trim(),
                    location: srcLocation.trim(),
                    kind: srcKind,
                  });
                  setSrcName('');
                  setSrcLocation('');
                  setSrcKind('directory');
                })
              }
            >
              {t('registryMounts.newSourceSubmit')}
            </button>
          </div>
        </div>
      )}

      {/* 新建挂载 */}
      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8, maxWidth: 460 }}>
          <strong className="small">{t('registryMounts.newMountTitle')}</strong>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newMountConsumerType')}
            <select
              value={mConsumerType}
              onChange={(e) => setMConsumerType(e.target.value as RegistryMountConsumerTypeDto)}
            >
              <option value="agent">{t('registryMounts.consumerAgent')}</option>
              <option value="session">{t('registryMounts.consumerSession')}</option>
            </select>
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newMountConsumerId')}
            <input value={mConsumerId} onChange={(e) => setMConsumerId(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryMounts.newMountSource')}
            <select value={mSourceId} onChange={(e) => setMSourceId(e.target.value)}>
              <option value="">—</option>
              {state.sources.map((s) => (
                <option key={s.sourceId} value={s.sourceId}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {mConsumerType === 'session' && (
            <label className="small" style={{ display: 'grid', gap: 4 }}>
              {t('registryMounts.newMountAgentRef')}
              <input value={mAgentRef} onChange={(e) => setMAgentRef(e.target.value)} />
            </label>
          )}
          <div>
            <button
              type="button"
              className="btn-primary small"
              disabled={busy || !mConsumerId.trim() || !mSourceId || (mConsumerType === 'session' && !mAgentRef.trim())}
              onClick={() =>
                void run(async () => {
                  await client.registryCreateMount({
                    consumerType: mConsumerType,
                    consumerId: mConsumerId.trim(),
                    sourceId: mSourceId,
                    ...(mConsumerType === 'session' ? { agentId: mAgentRef.trim() } : {}),
                  });
                  setMConsumerId('');
                  setMSourceId('');
                  setMAgentRef('');
                })
              }
            >
              {t('registryMounts.newMountSubmit')}
            </button>
          </div>
        </div>
      )}

      {actionError && <div className="small status-error">{actionError}</div>}
    </div>
  );
}
