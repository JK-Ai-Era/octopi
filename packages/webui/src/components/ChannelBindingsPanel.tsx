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
  RegistryUserDto,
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
  /** 租户成员（owner 显示/设置；加载失败降级显 userId） */
  members: RegistryUserDto[];
  /** 成员辅助加载失败原因（降级可见，不静默吞——评审 MINOR-6） */
  membersError: string;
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
    members: [],
    membersError: '',
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editAgentId, setEditAgentId] = useState('');
  const [editPolicy, setEditPolicy] = useState<RegistrySessionPolicyDto>('per-user');
  const [editOwnerId, setEditOwnerId] = useState('');
  // 新建表单
  const [newPlatform, setNewPlatform] = useState('');
  const [newIdentity, setNewIdentity] = useState('');
  const [newAgentId, setNewAgentId] = useState('');
  const [newPolicy, setNewPolicy] = useState<RegistrySessionPolicyDto>('per-user');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      // agents 供目标下拉（含名字解析）；失败显式记录，列表仍可看（评审 m3）
      const [bindings, agentsResult, membersResult] = await Promise.all([
        client.registryListBindings(),
        client.registryListAgents().then(
          (agents) => ({ agents, error: '' }),
          (err: unknown) => ({ agents: [] as RegistryAgentDto[], error: errorMessage(err) }),
        ),
        // 成员供 owner 显示/设置；失败降级显 userId（不遮列表）
        client.registryTenantSelf().then(
          (self) => ({ members: self.members, error: '' }),
          (err: unknown) => ({ members: [] as RegistryUserDto[], error: errorMessage(err) }),
        ),
      ]);
      setState({
        loading: false,
        error: '',
        forbidden: false,
        bindings,
        agents: agentsResult.agents,
        secondaryError: agentsResult.error,
        members: membersResult.members,
        membersError: membersResult.error,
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

  /** owner 显示名（拍板「谁的 bot 谁负责」）：null=无主 legacy；成员表缺行显 userId */
  const ownerName = (ownerUserId: string | null | undefined): string =>
    ownerUserId === null || ownerUserId === undefined
      ? t('channelBindings.ownerNone')
      : (state.members.find((m) => m.userId === ownerUserId)?.name ?? ownerUserId);

  /** owner 下拉选项 = 租户成员 + 当前 owner 兜底（不在成员表也显示原值） */
  const editOwnerOptions = (currentOwner: string | null | undefined): Array<{ userId: string; name: string }> => {
    const base = state.members.map((m) => ({ userId: m.userId, name: m.name }));
    return currentOwner !== null && currentOwner !== undefined && !state.members.some((m) => m.userId === currentOwner)
      ? [...base, { userId: currentOwner, name: ownerName(currentOwner) }]
      : base;
  };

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
      {state.membersError && (
        <div className="small status-error">
          {t('channelBindings.membersLoadFailed', { error: state.membersError })}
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
                <span className="small muted">
                  {t('channelBindings.owner')}: {ownerName(b.ownerUserId)}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn-secondary small"
                  disabled={busy}
                  onClick={() => {
                    setEditingId(editingId === b.bindingId ? null : b.bindingId);
                    setEditAgentId(b.agentId);
                    setEditPolicy(b.sessionPolicy);
                    setEditOwnerId(b.ownerUserId ?? '');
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
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('channelBindings.editOwner')}
                    <select value={editOwnerId} onChange={(e) => setEditOwnerId(e.target.value)}>
                      {(b.ownerUserId ?? null) === null && <option value="">{t('channelBindings.ownerNone')}</option>}
                      {editOwnerOptions(b.ownerUserId).map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.name}
                        </option>
                      ))}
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
                            // owner 仅实际变更时携带（owner 变更=租户级闸，勿让只改策略的人误撞 403）
                            ...(editOwnerId !== (b.ownerUserId ?? '') && editOwnerId !== ''
                              ? { ownerUserId: editOwnerId }
                              : {}),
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
