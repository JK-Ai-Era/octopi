/**
 * 租户身份闸（delta 复审 F1）：无 registryToken 时渲染引导空态，且内层面板
 * 组件不挂载——其 hooks（load/useEffect）永不执行，「零请求」由组件结构保证，
 * 而非运行时检查（守卫写在 hooks 之后时 effect 仍会发 fetch）。
 */

import type { ReactNode } from 'react';
import { useT } from '../i18n/react';
import { needsRegistryIdentity } from './registry-admin';

export interface RegistryIdentityGateProps {
  /** 面板标题（各面板自带文案键） */
  title: string;
  /** 身份就绪时挂载的实面板（无身份时永不挂载） */
  children: ReactNode;
}

/**
 * 租户管理面板身份守卫。
 *
 * @param props - 标题 + 内层面板
 * @returns 无身份时空态；有身份时渲染内层
 */
export function RegistryIdentityGate({ title, children }: RegistryIdentityGateProps): JSX.Element {
  const t = useT();
  if (needsRegistryIdentity()) {
    return (
      <div className="panel settings-card" style={{ display: 'grid', gap: 8 }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        <div className="small status-error">{t('registryAdmin.needIdentityTitle')}</div>
        <p className="small muted" style={{ margin: 0 }}>
          {t('registryAdmin.needIdentityDesc')}
        </p>
      </div>
    );
  }
  return <>{children}</>;
}
