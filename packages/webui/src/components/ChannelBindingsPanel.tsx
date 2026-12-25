/**
 * 渠道绑定（arch/multi-tenancy.md §9，M2）：渠道身份 → agent 路由 + sessionPolicy。
 * bindings 表 = 渠道路由真相源；写闸（owner/租户 admin）在 RegistryService 单源，
 * UI 只回执 403。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryAgentDto,
  RegistryBindingDto,
  RegistrySessionPolicyDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

interface BindingsState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  bindings: RegistryBindingDto[];
  agents: RegistryAgentDto[];
  /** agents 辅助加载失败原因（下拉降级显式，评审 m3） */
  secondaryError: string;
}

const POLICY_KEYS = {
  'per-user': 'channelBindings.policyPerUser',
  'per-chat': 'channelBindings.policyPerChat',
  'per-message': 'channelBindings.policyPerMessage',
} as const;

export function ChannelBindingsPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('channelBindings.title')}>
      <ChannelBindingsPanelBody />
    </RegistryIdentityGate>
  );
}

function ChannelBindingsPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<BindingsState>({
    loading: true,
    error: '',
    forbidden: false,
    bindings: [],
    agents: [],
    secondaryError: '',
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editAgentId, setEditAgentId] = useState('');
  const [editPolicy, setEditPolicy] = useState<RegistrySessionPolicyDto>('per-user');
  // 新建表单
  const [newPlatform, setNewPlatform] = useState('');
  const [newIdentity, setNewIdentity] = useState('');
  const [newAgentId, setNewAgentId] = useState('');
  const [newPolicy, setNewPolicy] = useState<RegistrySessionPolicyDto>('per-user');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      // agents 供目标下拉（含名字解析）；失败显式记录，列表仍可看（评审 m3）
      const [bindings, agentsResult] = await Promise.all([
        client.registryListBindings(),
        client.registryListAgents().then(
          (agents) => ({ agents, error: '' }),
          (err: unknown) => ({ agents: [] as RegistryAgentDto[], error: errorMessage(err) }),
        ),
      ]);
      setState({
        loading: false,
        error: '',
        forbidden: false,
        bindings,
        agents: agentsResult.agents,
        secondaryError: agentsResult.error,
      });
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        error: isForbiddenError(err) ? '' : t('channelBindings.loadFailed', { error: errorMessage(err) }),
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
      setActionError(isForbiddenError(err) ? t('channelBindings.forbidden') : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const agentName = (agentId: string): string =>
    state.agents.find((a) => a.agentId === agentId)?.name ?? agentId;

  /** 编辑下拉选项 = 可见 agents + 当前绑定目标兜底（不可见 agent 也得显示原值，评审 m2） */
  const editAgentOptions = (currentAgentId: string): Array<{ agentId: string; name: string }> =>
    state.agents.some((a) => a.agentId === currentAgentId)
      ? state.agents.map((a) => ({ agentId: a.agentId, name: a.name }))
      : [...state.agents.map((a) => ({ agentId: a.agentId, name: a.name })), { agentId: currentAgentId, name: agentName(currentAgentId) }];

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('channelBindings.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('channelBindings.titleDesc')}
      </p>
      {state.loading && <div className="small muted">…</div>}
      {state.forbidden && <div className="small status-error">{t('channelBindings.forbidden')}</div>}
      {state.error && <div className="small status-error">{state.error}</div>}
      {state.secondaryError && (
        <div className="small status-error">
          {t('channelBindings.agentsLoadFailed', { error: state.secondaryError })}
        </div>
      )}

      {!state.loading && !state.forbidden && (
        <div style={{ display: 'grid', gap: 6 }}>
          {state.bindings.length === 0 && <div className="small muted">{t('channelBindings.empty')}</div>}
          {state.bindings.map((b) => (
            <div
              key={b.bindingId}
              style={{
                display: 'grid',
                gap: 6,
                padding: '8px 10px',
                border: '1px solid var(--border, #ddd)',
                borderRadius: 6,
              }}
            >
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <strong className="small">
                  {b.platform} / {b.identity}
                </strong>
                <span className="small muted">→ {agentName(b.agentId)}</span>
                <span className="small muted">{t(POLICY_KEYS[b.sessionPolicy])}</span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn-secondary small"
                  disabled={busy}
                  onClick={() => {
                    setEditingId(editingId === b.bindingId ? null : b.bindingId);
                    setEditAgentId(b.agentId);
                    setEditPolicy(b.sessionPolicy);
                    setActionError('');
                  }}
                >
                  {t('channelBindings.edit')}
                </button>
                <button
                  type="button"
                  className="btn-secondary small"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('channelBindings.deleteConfirm'))) {
                      void run(() => client.registryDeleteBinding(b.bindingId));
                    }
                  }}
                >
                  {t('channelBindings.delete')}
                </button>
              </div>
              {editingId === b.bindingId && (
                <div style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--border, #ddd)', paddingTop: 8 }}>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('channelBindings.editAgent')}
                    <select value={editAgentId} onChange={(e) => setEditAgentId(e.target.value)}>
                      {editAgentOptions(b.agentId).map((a) => (
                        <option key={a.agentId} value={a.agentId}>
                          {agentName(a.agentId)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('channelBindings.editPolicy')}
                    <select
                      value={editPolicy}
                      onChange={(e) => setEditPolicy(e.target.value as RegistrySessionPolicyDto)}
                    >
                      <option value="per-user">{t('channelBindings.policyPerUser')}</option>
                      <option value="per-chat">{t('channelBindings.policyPerChat')}</option>
                      <option value="per-message">{t('channelBindings.policyPerMessage')}</option>
                    </select>
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-primary small"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await client.registryUpdateBinding(b.bindingId, {
                            agentId: editAgentId,
                            sessionPolicy: editPolicy,
                          });
                          setEditingId(null);
                        })
                      }
                    >
                      {t('channelBindings.editSubmit')}
                    </button>
                    <button type="button" className="btn-secondary small" onClick={() => setEditingId(null)}>
                      ×
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 新建 */}
      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8, maxWidth: 460 }}>
          <strong className="small">{t('channelBindings.newTitle')}</strong>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('channelBindings.newPlatform')}
            <input value={newPlatform} onChange={(e) => setNewPlatform(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('channelBindings.newIdentity')}
            <input value={newIdentity} onChange={(e) => setNewIdentity(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('channelBindings.newAgent')}
            <select value={newAgentId} onChange={(e) => setNewAgentId(e.target.value)}>
              <option value="">—</option>
              {state.agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('channelBindings.newPolicy')}
            <select value={newPolicy} onChange={(e) => setNewPolicy(e.target.value as RegistrySessionPolicyDto)}>
              <option value="per-user">{t('channelBindings.policyPerUser')}</option>
              <option value="per-chat">{t('channelBindings.policyPerChat')}</option>
              <option value="per-message">{t('channelBindings.policyPerMessage')}</option>
            </select>
          </label>
          <div>
            <button
              type="button"
              className="btn-primary small"
              disabled={busy || !newPlatform.trim() || !newIdentity.trim() || !newAgentId}
              onClick={() =>
                void run(async () => {
                  await client.registryCreateBinding({
                    platform: newPlatform.trim(),
                    identity: newIdentity.trim(),
                    agentId: newAgentId,
                    sessionPolicy: newPolicy,
                  });
                  setNewPlatform('');
                  setNewIdentity('');
                  setNewAgentId('');
                  setNewPolicy('per-user');
                })
              }
            >
              {t('channelBindings.newSubmit')}
            </button>
          </div>
        </div>
      )}

      {actionError && <div className="small status-error">{actionError}</div>}
    </div>
  );
}
