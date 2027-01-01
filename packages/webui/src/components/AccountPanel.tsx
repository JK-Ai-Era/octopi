/**
 * 个人账户管理（⑤ WebUI 账户面）：当前账户 / 角色 / 所属组织展示 + 自改密码 + 退出登录。
 *
 * 授权语义在 RegistryService 单源——UI 只如实呈现错误：自改密码旧密码错 401
 * invalid_credentials 与登录同语义（防枚举），前端不复制判定；退出登录先尽力撤销
 * 服务端 token，失败也清本地凭据（不把用户锁在门外）。
 *
 * {@link ChangePasswordForm} 与 {@link signOut} 同时供顶栏账户菜单（AccountMenu）
 * 复用——一处实现，两处消费。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RegistryTenantDto, RegistryUserDto } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';
import { setRegistryToken } from '../console-key';

/** 与服务端 MIN_ADMIN_PASSWORD_LENGTH 同步的展示层预检（服务端 checkAdminPassword 才是闸） */
const MIN_PASSWORD_LENGTH = 8;

/**
 * 退出登录（账户面板与顶栏账户菜单共用）：尽力撤销服务端 token（失败也继续），
 * 清本地凭据并刷新回登录页——不把用户锁在门外。
 *
 * @param client - registry SDK 客户端
 */
export async function signOut(client: ReturnType<typeof makeRegistryClient>): Promise<void> {
  try {
    await client.registryLogout();
  } catch {
    // 撤销失败也继续本地登出：token 可能已过期/失效，本地凭据必清
  }
  setRegistryToken('');
  // 回登录页：App 重新判定登录态（旧 token 已清，requiresLogin 模式落 LoginPage）
  window.location.reload();
}

/**
 * 自改密码表单（账户面板与顶栏账户菜单共用）：预检 → POST /registry/me/password →
 * 回执「退出了几个其他会话」。
 */
export function ChangePasswordForm(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const submit = async (): Promise<void> => {
    setError('');
    setDone('');
    // 展示层预检与 TenantMembersPanel 同款（服务端 checkAdminPassword 才是闸）
    if (newPw !== newPw2) {
      setError(t('account.passwordMismatch'));
      return;
    }
    if (newPw.length < MIN_PASSWORD_LENGTH) {
      setError(t('account.passwordTooShort'));
      return;
    }
    setBusy(true);
    try {
      const r = await client.registryChangeOwnPassword({ currentPassword: currentPw, newPassword: newPw });
      setDone(t('account.passwordChanged', { count: r.tokensRevoked }));
      setCurrentPw('');
      setNewPw('');
      setNewPw2('');
    } catch (err) {
      setError(t('account.changeFailed', { error: errorMessage(err) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="account-change-password">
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
      {error ? <div className="error-text">{error}</div> : null}
      {done ? <div className="small muted">{done}</div> : null}
      <button
        type="button"
        className="btn-primary"
        disabled={busy || !currentPw || !newPw || !newPw2}
        onClick={() => void submit()}
      >
        {t('account.changeSubmit')}
      </button>
    </div>
  );
}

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
  const [busy, setBusy] = useState(false);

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
      <ChangePasswordForm />

      <div className="panel-title">{t('account.logout')}</div>
      <div className="panel-desc">{t('account.logoutHint')}</div>
      <button
        type="button"
        className="btn-secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void signOut(client);
        }}
      >
        {t('account.logoutSubmit')}
      </button>
    </div>
  );
}
