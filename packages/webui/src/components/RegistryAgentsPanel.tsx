/**
 * Registry Agents 管理（arch/tenant-management-plane.md M2）：定义白名单编辑 /
 * visibility / owner 转移 / 删除（级联 bindings+mounts，purge 显式回收家当）。
 * 与 AgentSettingsPanel（config agents）分轨——这里只写 registry 定义面，不碰 config。
 *
 * 降级回执纪律（评审 M1）：POST/PATCH/DELETE 的显式降级回执（runtimeAttachError /
 * purgeError）必须保留到下一次动作，不得被 load() 全量刷新冲掉——GET 列表不带
 * attach 字段，丢弃返回值 = 降级对用户不可见。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryAgentDto,
  RegistryAgentVisibilityDto,
  RegistryUserDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

/** 动作级显式降级回执（常驻到下一次动作；GET 列表无此信息） */
interface ActionNotice {
  kind: 'attachFailed' | 'purgeFailed';
  text: string;
}

interface AgentsState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  agents: RegistryAgentDto[];
  members: RegistryUserDto[];
  /** members 辅助加载失败原因（owner 转移下拉降级必须显式，评审 m3） */
  secondaryError: string;
}

export function RegistryAgentsPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('registryAgents.title')}>
      <RegistryAgentsPanelBody />
    </RegistryIdentityGate>
  );
}

function RegistryAgentsPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<AgentsState>({
    loading: true,
    error: '',
    forbidden: false,
    agents: [],
    members: [],
    secondaryError: '',
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  // 新建表单
  const [newName, setNewName] = useState('');
  const [newDefinition, setNewDefinition] = useState('');
  const [newVisibility, setNewVisibility] = useState<RegistryAgentVisibilityDto>('private');
  // 编辑表单（打开时从行数据播种）
  const [editName, setEditName] = useState('');
  const [editDefinition, setEditDefinition] = useState('');
  const [editVisibility, setEditVisibility] = useState<RegistryAgentVisibilityDto>('private');
  const [editHomeRef, setEditHomeRef] = useState('');
  const [editOwner, setEditOwner] = useState('');
  const [purgeOnDelete, setPurgeOnDelete] = useState(false);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      // members 供 owner 转移下拉；失败显式记录（下拉降级不装无事，评审 m3）
      const [agents, membersResult] = await Promise.all([
        client.registryListAgents(),
        client.registryTenantSelf().then(
          (r) => ({ members: r.members, error: '' }),
          (err: unknown) => ({ members: [] as RegistryUserDto[], error: errorMessage(err) }),
        ),
      ]);
      setState({
        loading: false,
        error: '',
        forbidden: false,
        agents,
        members: membersResult.members,
        secondaryError: membersResult.error,
      });
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        error: isForbiddenError(err) ? '' : t('registryAgents.loadFailed', { error: errorMessage(err) }),
      }));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 动作包装：忙碌 + 错误回执 + 降级 notice 保留（不随 load 冲掉） */
  const run = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setActionError('');
    setNotice(null);
    try {
      const result = await action();
      await load();
      return result;
    } catch (err) {
      setActionError(isForbiddenError(err) ? t('registryAgents.forbidden') : errorMessage(err));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  /** 从动作回执提取显式降级（attach/purge），保留到下一次动作 */
  const captureNotice = (result: unknown): void => {
    const r = result as { runtimeAttachError?: string; purgeError?: string } | undefined;
    if (!r) return;
    if (typeof r.purgeError === 'string' && r.purgeError) {
      setNotice({ kind: 'purgeFailed', text: t('registryAgents.purgeFailed', { error: r.purgeError }) });
    } else if (typeof r.runtimeAttachError === 'string' && r.runtimeAttachError) {
      setNotice({ kind: 'attachFailed', text: t('registryAgents.attachFailed', { error: r.runtimeAttachError }) });
    }
  };

  const startEdit = (agent: RegistryAgentDto): void => {
    setEditingId(agent.agentId);
    setEditName(agent.name);
    setEditDefinition(agent.definition);
    setEditVisibility(agent.visibility);
    setEditHomeRef(agent.homeRef ?? '');
    setEditOwner(agent.ownerUserId);
    setActionError('');
  };

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('registryAgents.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('registryAgents.titleDesc')}
      </p>
      {state.loading && <div className="small muted">…</div>}
      {state.forbidden && <div className="small status-error">{t('registryAgents.forbidden')}</div>}
      {state.error && <div className="small status-error">{state.error}</div>}
      {state.secondaryError && (
        <div className="small status-error">
          {t('registryAgents.membersLoadFailed', { error: state.secondaryError })}
        </div>
      )}
      {notice && <div className="small status-error">{notice.text}</div>}

      {!state.loading && !state.forbidden && (
        <div style={{ display: 'grid', gap: 6 }}>
          {state.agents.length === 0 && <div className="small muted">{t('registryAgents.empty')}</div>}
          {state.agents.map((agent) => (
            <div
              key={agent.agentId}
              style={{
                display: 'grid',
                gap: 6,
                padding: '8px 10px',
                border: '1px solid var(--border, #ddd)',
                borderRadius: 6,
              }}
            >
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <strong className="small">{agent.name}</strong>
                <span className="small muted">
                  {agent.visibility === 'private'
                    ? t('registryAgents.visibilityPrivate')
                    : t('registryAgents.visibilityTenant')}
                </span>
                <span className="small muted">
                  {t('registryAgents.editOwner')}: {agent.ownerUserId}
                </span>
                <span className="small muted">{new Date(agent.createdAt).toLocaleString()}</span>
                <span style={{ flex: 1 }} />
                <button type="button" className="btn-secondary small" disabled={busy} onClick={() => startEdit(agent)}>
                  {t('registryAgents.editTitle')}
                </button>
                <button
                  type="button"
                  className="btn-secondary small"
                  disabled={busy}
                  onClick={() => {
                    // 评审 M3：确认文案按 purge 分支——不可逆回收必须明示，不得说「家当保留」
                    const confirmMsg = purgeOnDelete
                      ? t('registryAgents.deleteConfirmPurge')
                      : t('registryAgents.deleteConfirm');
                    if (window.confirm(confirmMsg)) {
                      void run(() =>
                        client.registryDeleteAgent(agent.agentId, { purge: purgeOnDelete }),
                      ).then((result) => {
                        captureNotice(result);
                        // 评审 M3：purge 是一次性意图，不随列表粘滞（下次删除默认回到「保留家当」）
                        if (result) setPurgeOnDelete(false);
                      });
                    }
                  }}
                >
                  {t('registryAgents.delete')}
                </button>
              </div>
              {editingId === agent.agentId && (
                <div style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--border, #ddd)', paddingTop: 8 }}>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('registryAgents.editName')}
                    <input value={editName} onChange={(e) => setEditName(e.target.value)} />
                  </label>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('registryAgents.editDefinition')}
                    <textarea
                      value={editDefinition}
                      rows={4}
                      onChange={(e) => setEditDefinition(e.target.value)}
                      style={{ fontFamily: 'monospace' }}
                    />
                  </label>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('registryAgents.editVisibility')}
                    <select
                      value={editVisibility}
                      onChange={(e) => setEditVisibility(e.target.value as RegistryAgentVisibilityDto)}
                    >
                      <option value="private">{t('registryAgents.visibilityPrivate')}</option>
                      <option value="tenant">{t('registryAgents.visibilityTenant')}</option>
                    </select>
                  </label>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('registryAgents.editHomeRef')}
                    <input value={editHomeRef} onChange={(e) => setEditHomeRef(e.target.value)} />
                  </label>
                  <label className="small" style={{ display: 'grid', gap: 4 }}>
                    {t('registryAgents.editOwner')}
                    <select value={editOwner} onChange={(e) => setEditOwner(e.target.value)}>
                      {state.members.map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.name} ({m.userId})
                        </option>
                      ))}
                    </select>
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-primary small"
                      disabled={busy || !editName.trim()}
                      onClick={() =>
                        void run(async () => {
                          const original = state.agents.find((a) => a.agentId === editingId);
                          const patch: Parameters<typeof client.registryUpdateAgent>[1] = {};
                          if (editName.trim() !== original?.name) patch.name = editName.trim();
                          if (editDefinition !== original?.definition) patch.definition = editDefinition;
                          if (editVisibility !== original?.visibility) patch.visibility = editVisibility;
                          const nextHome = editHomeRef.trim() || null;
                          if (nextHome !== (original?.homeRef ?? null)) patch.homeRef = nextHome;
                          if (editOwner !== original?.ownerUserId) patch.ownerUserId = editOwner;
                          if (Object.keys(patch).length === 0) {
                            setEditingId(null);
                            return;
                          }
                          const updated = await client.registryUpdateAgent(agent.agentId, patch);
                          setEditingId(null);
                          return updated;
                        }).then(captureNotice)
                      }
                    >
                      {t('registryAgents.editSubmit')}
                    </button>
                    <button type="button" className="btn-secondary small" onClick={() => setEditingId(null)}>
                      ×
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
          <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={purgeOnDelete}
              onChange={(e) => setPurgeOnDelete(e.target.checked)}
            />
            {t('registryAgents.purgeLabel')}
            <span className="muted">{t('registryAgents.purgeHint')}</span>
          </label>
        </div>
      )}

      {/* 新建 */}
      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8, maxWidth: 520 }}>
          <strong className="small">{t('registryAgents.newTitle')}</strong>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryAgents.newName')}
            <input value={newName} onChange={(e) => setNewName(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryAgents.newDefinition')}
            <textarea
              value={newDefinition}
              rows={4}
              onChange={(e) => setNewDefinition(e.target.value)}
              style={{ fontFamily: 'monospace' }}
            />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('registryAgents.newVisibility')}
            <select
              value={newVisibility}
              onChange={(e) => setNewVisibility(e.target.value as RegistryAgentVisibilityDto)}
            >
              <option value="private">{t('registryAgents.visibilityPrivate')}</option>
              <option value="tenant">{t('registryAgents.visibilityTenant')}</option>
            </select>
          </label>
          <div>
            <button
              type="button"
              className="btn-primary small"
              disabled={busy || !newName.trim()}
              onClick={() =>
                void run(async () => {
                  const created = await client.registryCreateAgent({
                    name: newName.trim(),
                    ...(newDefinition.trim() ? { definition: newDefinition.trim() } : {}),
                    visibility: newVisibility,
                  });
                  setNewName('');
                  setNewDefinition('');
                  setNewVisibility('private');
                  return created;
                }).then(captureNotice)
              }
            >
              {t('registryAgents.newSubmit')}
            </button>
          </div>
        </div>
      )}

      {actionError && <div className="small status-error">{actionError}</div>}
    </div>
  );
}
