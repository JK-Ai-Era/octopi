/**
 * 个人账户管理（⑤ WebUI 账户面）：当前账户 / 角色 / 所属组织展示 + 自改密码 + 退出登录。
 *
 * 授权语义在 RegistryService 单源——UI 只如实呈现错误：自改密码旧密码错 401
 * invalid_credentials 与登录同语义（防枚举），前端不复制判定；退出登录先尽力撤销
 * 服务端 token，失败也清本地凭据（不把用户锁在门外）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RegistryTenantDto, RegistryUserDto } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';
import { setRegistryToken } from '../console-key';

/** 与服务端 MIN_ADMIN_PASSWORD_LENGTH 同步的展示层预检（服务端 checkAdminPassword 才是闸） */
const MIN_PASSWORD_LENGTH = 8;

export function AccountPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('account.title')}>
      <AccountPanelBody />
    </RegistryIdentityGate>
  );
}

function AccountPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [user, setUser] = useState<RegistryUserDto | null>(null);
  const [tenant, setTenant] = useState<RegistryTenantDto | null>(null);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionDone, setActionDone] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const me = await client.registryMe();
      setUser(me);
      try {
        const self = await client.registryTenantSelf();
        setTenant(self.tenant);
      } catch {
        // 组织详情对普通成员可能无权限：组织名缺省不阻断账户面（展示层降级为 tenantId）
      }
    } catch (err) {
      setLoadError(t('account.loadFailed', { error: errorMessage(err) }));
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const changePassword = async (): Promise<void> => {
    setActionError('');
    setActionDone('');
    // 展示层预检与 TenantMembersPanel 同款（服务端 checkAdminPassword 才是闸）
    if (newPw !== newPw2) {
      setActionError(t('account.passwordMismatch'));
      return;
    }
    if (newPw.length < MIN_PASSWORD_LENGTH) {
      setActionError(t('account.passwordTooShort'));
      return;
    }
    setBusy(true);
    try {
      const r = await client.registryChangeOwnPassword({ currentPassword: currentPw, newPassword: newPw });
      setActionDone(t('account.passwordChanged', { count: r.tokensRevoked }));
      setCurrentPw('');
      setNewPw('');
      setNewPw2('');
    } catch (err) {
      setActionError(t('account.changeFailed', { error: errorMessage(err) }));
    } finally {
      setBusy(false);
    }
  };

  const logout = async (): Promise<void> => {
    setBusy(true);
    try {
      await client.registryLogout();
    } catch {
      // 撤销失败也继续本地登出：token 可能已过期/失效，本地凭据必清（不把用户锁在门外）
    } finally {
      setRegistryToken('');
      // 回登录页：App 重新判定登录态（旧 token 已清，requiresLogin 模式落 LoginPage）
      window.location.reload();
    }
  };

  return (
    <div className="panel">
      <div className="panel-title">{t('account.title')}</div>
      <div className="panel-desc">{t('account.titleDesc')}</div>
      {loading ? <div className="small muted">{t('account.loading')}</div> : null}
      {loadError ? <div className="error-text">{loadError}</div> : null}
      {user ? (
        <div className="status-card" role="status">
          <div className="status-card-title">
            {user.name}
            {user.isPlatformAdmin ? <span className="small muted">{t('account.platformAdminBadge')}</span> : null}
          </div>
          <div className="status-card-detail">
            <div>
              {t('account.roleLabel')}
              {user.role === 'admin' ? t('account.roleAdmin') : t('account.roleMember')}
            </div>
            <div>
              {t('account.tenantLabel')}
              {tenant?.name ?? user.tenantId}
            </div>
          </div>
        </div>
      ) : null}

      <div className="panel-title">{t('account.changePasswordTitle')}</div>
      <div className="panel-desc">{t('account.passwordPolicyHint')}</div>
      <label className="small">
        {t('account.currentPassword')}
        <input type="password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} autoComplete="current-password" />
      </label>
      <label className="small">
        {t('account.newPassword')}
        <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" />
      </label>
      <label className="small">
        {t('account.confirmPassword')}
        <input type="password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} autoComplete="new-password" />
      </label>
      {actionError ? <div className="error-text">{actionError}</div> : null}
      {actionDone ? <div className="small muted">{actionDone}</div> : null}
      <button className="btn-primary" disabled={busy || !currentPw || !newPw || !newPw2} onClick={() => void changePassword()}>
        {t('account.changeSubmit')}
      </button>

      <div className="panel-title">{t('account.logout')}</div>
      <div className="panel-desc">{t('account.logoutHint')}</div>
      <button className="btn-secondary" disabled={busy} onClick={() => void logout()}>
        {t('account.logoutSubmit')}
      </button>
    </div>
  );
}
