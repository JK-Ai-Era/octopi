/**
 * 顶栏账户菜单（⑤ 延伸）：最右常驻用户名标识，点击弹出层显示账户信息 +
 * 修改密码 / 退出登录。无 registry 身份（personal/host 模式）零占位。
 *
 * 复用 AccountPanel 的 {@link ChangePasswordForm} 与 {@link signOut}——改密/登出
 * 语义一处实现；本组件只做弹层编排。
 */

import { useEffect, useMemo, useState } from 'react';
import type { RegistryTenantDto, RegistryUserDto } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { makeRegistryClient } from './registry-admin';
import { ChangePasswordForm, signOut } from './AccountPanel';

export function AccountMenu(): JSX.Element | null {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [user, setUser] = useState<RegistryUserDto | null>(null);
  const [tenant, setTenant] = useState<RegistryTenantDto | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const me = await client.registryMe();
        if (!alive) return;
        setUser(me);
        try {
          const self = await client.registryTenantSelf();
          if (alive) setTenant(self.tenant);
        } catch {
          // 组织详情对普通成员可能无权限：降级显示 tenantId
        }
      } catch {
        // 无 registry 身份（personal/host 模式无账户体系）：零占位
      }
    })();
    return () => {
      alive = false;
    };
  }, [client]);

  // 无身份不占位（对齐 NotificationsBell「零记录零占位」哲学）
  if (!user) return null;

  return (
    <div className="account-menu">
      <button
        type="button"
        className="btn-ghost small"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('account.menuLabel')}
        onClick={() => setOpen((o) => !o)}
      >
        {user.name}
        <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open ? (
        <>
          {/* 点外关闭：全屏透明遮罩（弹层以 .account-menu 为定位锚浮于其上） */}
          <div
            className="account-menu-overlay"
            onClick={() => {
              setOpen(false);
              setEditing(false);
            }}
          />
          <div className="account-menu-popover" role="dialog" aria-label={t('account.menuLabel')}>
            <div className="status-card-title">
              {user.name}
              {user.isPlatformAdmin ? <span className="small muted">{t('account.platformAdminBadge')}</span> : null}
            </div>
            <div className="small">
              {t('account.roleLabel')}
              {user.role === 'admin' ? t('account.roleAdmin') : t('account.roleMember')}
            </div>
            <div className="small">
              {t('account.tenantLabel')}
              {tenant?.name ?? user.tenantId}
            </div>
            <hr className="account-menu-sep" />
            {!editing ? (
              <>
                <button type="button" className="btn-secondary small" onClick={() => setEditing(true)}>
                  {t('account.changePasswordTitle')}
                </button>
                <button type="button" className="btn-secondary small" onClick={() => void signOut(client)}>
                  {t('account.logoutSubmit')}
                </button>
              </>
            ) : (
              <>
                <ChangePasswordForm />
                <button
                  type="button"
                  className="btn-ghost small"
                  onClick={() => {
                    setEditing(false);
                  }}
                >
                  {t('account.cancel')}
                </button>
              </>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
