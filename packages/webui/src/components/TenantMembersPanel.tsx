/**
 * 租户与成员（arch/tenant-management-plane.md M2）：成员列表 / 加人 / 角色任命 /
 * 重置密码 / 移除。授权语义在 RegistryService 单源——UI 只如实呈现 403 并转权限提示，
 * 不复制角色判定逻辑。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryTenantDto,
  RegistryUserDto,
  RegistryUserEntitlementsViewDto,
  RegistryUserRoleDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

/** 与服务端 MIN_ADMIN_PASSWORD_LENGTH 同步的展示层预检（服务端 checkAdminPassword 才是闸） */
const MIN_PASSWORD_LENGTH = 8;

interface MembersState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  tenant: RegistryTenantDto | null;
  members: RegistryUserDto[];
  me: RegistryUserDto | null;
}

export function TenantMembersPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('tenantMembers.title')}>
      <TenantMembersPanelBody />
    </RegistryIdentityGate>
  );
}

function TenantMembersPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<MembersState>({
    loading: true,
    error: '',
    forbidden: false,
    tenant: null,
    members: [],
    me: null,
  });
  const [addName, setAddName] = useState('');
  const [addPassword, setAddPassword] = useState('');
  const [addRole, setAddRole] = useState<RegistryUserRoleDto>('member');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [resetTarget, setResetTarget] = useState<RegistryUserDto | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  // per-user 权益收窄（E2：账号集 ⊆ 租户集，fail-closed）展开态
  const [entTarget, setEntTarget] = useState<RegistryUserDto | null>(null);
  const [entView, setEntView] = useState<RegistryUserEntitlementsViewDto | null>(null);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      const [self, me] = await Promise.all([client.registryTenantSelf(), client.registryMe()]);
      setState({ loading: false, error: '', forbidden: false, tenant: self.tenant, members: self.members, me });
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        error: isForbiddenError(err) ? '' : t('tenantMembers.loadFailed', { error: errorMessage(err) }),
      }));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 统一动作包装：忙碌态 + 错误回执（403 转权限提示文案） */
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setActionError('');
    try {
      await action();
      await load();
    } catch (err) {
      setActionError(isForbiddenError(err) ? t('tenantMembers.forbidden') : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const fmtDate = (ts: number): string => new Date(ts).toLocaleString();

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('tenantMembers.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('tenantMembers.titleDesc')}
      </p>
      {state.tenant && (
        <div className="small">
          {t('tenantMembers.tenantLabel')}: <strong>{state.tenant.name}</strong>{' '}
          <span className="muted">({state.tenant.tenantId})</span>
        </div>
      )}
      {state.loading && <div className="small muted">…</div>}
      {state.forbidden && <div className="small status-error">{t('tenantMembers.forbidden')}</div>}
      {state.error && <div className="small status-error">{state.error}</div>}

      {/* 成员列表 */}
      {!state.loading && !state.forbidden && (
        <div style={{ display: 'grid', gap: 6 }}>
          <strong className="small">{t('tenantMembers.membersTitle')}</strong>
          {state.members.length === 0 && <div className="small muted">{t('tenantMembers.empty')}</div>}
          {state.members.map((m) => (
            <div
              key={m.userId}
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
              <strong className="small">{m.name}</strong>
              {state.me?.userId === m.userId && <span className="small muted">({t('tenantMembers.youBadge')})</span>}
              {m.isPlatformAdmin && (
                <span className="small" style={{ color: 'var(--accent, #2a7)' }}>
                  {t('tenantMembers.platformAdminBadge')}
                </span>
              )}
              <span className="small muted">
                {m.role === 'admin' ? t('tenantMembers.roleAdmin') : t('tenantMembers.roleMember')}
              </span>
              {m.status === 'disabled' && (
                <span className="small" style={{ color: 'var(--danger, #c33)' }}>
                  {t('tenantMembers.statusDisabled')}
                </span>
              )}
              <span className="small muted">{fmtDate(m.createdAt)}</span>
              <span style={{ flex: 1 }} />
              <button
                type="button"
                className="btn-secondary small"
                // 评审 m5：平台 admin 降级是服务端不变式恒拒的操作——展示层禁用（服务端闸仍在）
                disabled={busy || (m.isPlatformAdmin && m.role === 'admin')}
                title={m.isPlatformAdmin && m.role === 'admin' ? t('tenantMembers.platformAdminLocked') : undefined}
                onClick={() =>
                  void run(() => client.registrySetUserRole(m.userId, m.role === 'admin' ? 'member' : 'admin'))
                }
              >
                {m.role === 'admin' ? t('tenantMembers.actionSetMember') : t('tenantMembers.actionSetAdmin')}
              </button>
              <button
                type="button"
                className="btn-secondary small"
                // 授权语义在 RegistryService 单源（最后活跃 admin 不可停）——UI 不复制判定，409 如实回执
                disabled={busy}
                onClick={() => {
                  if (m.status === 'active') {
                    if (window.confirm(t('tenantMembers.disableConfirm'))) {
                      void run(() => client.registrySetUserStatus(m.userId, 'disabled'));
                    }
                  } else {
                    void run(() => client.registrySetUserStatus(m.userId, 'active'));
                  }
                }}
              >
                {m.status === 'active' ? t('tenantMembers.actionDisable') : t('tenantMembers.actionEnable')}
              </button>
              <button
                type="button"
                className="btn-secondary small"
                disabled={busy}
                onClick={() => {
                  setResetTarget(resetTarget?.userId === m.userId ? null : m);
                  setResetPassword('');
                }}
              >
                {t('tenantMembers.resetPassword')}
              </button>
              <button
                type="button"
                className="btn-secondary small"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('tenantMembers.removeConfirm'))) {
                    void run(() => client.registryRemoveMember(m.userId));
                  }
                }}
              >
                {t('tenantMembers.remove')}
              </button>
              <button
                type="button"
                className="btn-secondary small"
                disabled={busy}
                onClick={() => {
                  if (entTarget?.userId === m.userId) {
                    setEntTarget(null);
                    setEntView(null);
                  } else {
                    setEntTarget(m);
                    setEntView(null);
                    void (async () => {
                      try {
                        setEntView(await client.registryListUserEntitlements(m.userId));
                      } catch (err) {
                        setActionError(
                          isForbiddenError(err) ? t('tenantMembers.forbidden') : errorMessage(err),
                        );
                      }
                    })();
                  }
                }}
              >
                {t('tenantMembers.entToggle')}
              </button>
              {entTarget?.userId === m.userId && (
                <div style={{ width: '100%', display: 'grid', gap: 6 }}>
                  {!entView && <div className="small muted">{t('tenantMembers.entLoading')}</div>}
                  {entView &&
                    entView.catalog.map((o) => {
                      const userEnt = entView.entitlements.find(
                        (e) => e.offeringId === o.offeringId,
                      );
                      const tenantOn = entView.tenantEntitlements.some(
                        (e) => e.offeringId === o.offeringId && e.enabled,
                      );
                      const mode = !userEnt ? 'inherit' : userEnt.enabled ? 'allow' : 'deny';
                      return (
                        <div
                          key={o.offeringId}
                          style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <strong className="small">{o.displayName}</strong>
                          {!tenantOn && (
                            <span className="small muted">{t('tenantMembers.entTenantOff')}</span>
                          )}
                          <select
                            aria-label={t('tenantMembers.entModeLabel', { name: o.displayName })}
                            value={mode}
                            disabled={busy}
                            onChange={(e) => {
                              const next = e.target.value;
                              void run(async () => {
                                if (next === 'inherit') {
                                  await client.registryRevokeUserEntitlement(m.userId, o.offeringId);
                                } else {
                                  await client.registrySetUserEntitlement(m.userId, {
                                    offeringId: o.offeringId,
                                    enabled: next === 'allow',
                                  });
                                }
                                // 收窄表独立于成员表：动作后单独刷新展开区
                                setEntView(await client.registryListUserEntitlements(m.userId));
                              });
                            }}
                          >
                            <option value="inherit">{t('tenantMembers.entInherit')}</option>
                            {/* fail-closed 可视：租户集未勾的 offering 不可显式启用（服务端同拒） */}
                            <option value="allow" disabled={!tenantOn}>
                              {t('tenantMembers.entAllow')}
                            </option>
                            <option value="deny">{t('tenantMembers.entDeny')}</option>
                          </select>
                        </div>
                      );
                    })}
                </div>
              )}
              {resetTarget?.userId === m.userId && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', width: '100%' }}>
                  <input
                    type="password"
                    value={resetPassword}
                    placeholder={t('tenantMembers.resetPassword')}
                    onChange={(e) => setResetPassword(e.target.value)}
                    style={{ maxWidth: 240 }}
                  />
                  <button
                    type="button"
                    className="btn-primary small"
                    disabled={busy || resetPassword.trim().length < MIN_PASSWORD_LENGTH}
                    onClick={() =>
                      void run(async () => {
                        await client.registryResetMemberPassword(m.userId, resetPassword);
                        setResetTarget(null);
                        setResetPassword('');
                      })
                    }
                  >
                    {t('tenantMembers.resetPasswordSubmit')}
                  </button>
                  <span className="small muted">{t('tenantMembers.resetPasswordHint')}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 加人 */}
      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8, maxWidth: 420 }}>
          <strong className="small">{t('tenantMembers.addTitle')}</strong>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('tenantMembers.addName')}
            <input value={addName} onChange={(e) => setAddName(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('tenantMembers.addPassword')}
            <input type="password" value={addPassword} onChange={(e) => setAddPassword(e.target.value)} />
            <span className="muted">{t('tenantMembers.passwordPolicyHint')}</span>
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('tenantMembers.addRole')}
            <select value={addRole} onChange={(e) => setAddRole(e.target.value as RegistryUserRoleDto)}>
              <option value="member">{t('tenantMembers.roleMember')}</option>
              <option value="admin">{t('tenantMembers.roleAdmin')}</option>
            </select>
          </label>
          <div>
            <button
              type="button"
              className="btn-primary small"
              disabled={busy || !addName.trim() || (addPassword.length > 0 && addPassword.trim().length < MIN_PASSWORD_LENGTH)}
              onClick={() =>
                void run(async () => {
                  await client.registryAddMember({
                    name: addName.trim(),
                    ...(addPassword ? { password: addPassword } : {}),
                    role: addRole,
                  });
                  setAddName('');
                  setAddPassword('');
                  setAddRole('member');
                })
              }
            >
              {t('tenantMembers.addSubmit')}
            </button>
          </div>
        </div>
      )}

      {actionError && <div className="small status-error">{actionError}</div>}
    </div>
  );
}
