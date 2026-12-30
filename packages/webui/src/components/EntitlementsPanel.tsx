/**
 * 权益面板（arch/enterprise-platform.md §6 E2，fork 2a 两级）：租户集勾选——
 * 租户 admin 在平台可见目录（toTenantOfferingView，不变量 6：无 providerRef/modelId）
 * 内勾选/撤销。集收敛单源执法在服务端（账号集 ⊆ 租户集 ⊆ 目录）；UI 只如实呈现。
 * 面板管「自己所在租户」；跨租户指派走 API（平台 admin，fork 2a）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryEntitlementsViewDto,
  RegistryTenantDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

interface EntitlementsState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  tenant: RegistryTenantDto | null;
  view: RegistryEntitlementsViewDto | null;
}

export function EntitlementsPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('entitlements.title')}>
      <EntitlementsPanelBody />
    </RegistryIdentityGate>
  );
}

function EntitlementsPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<EntitlementsState>({
    loading: true,
    error: '',
    forbidden: false,
    tenant: null,
    view: null,
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      const self = await client.registryTenantSelf();
      const view = await client.registryListTenantEntitlements(self.tenant.tenantId);
      setState({ loading: false, error: '', forbidden: false, tenant: self.tenant, view });
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        error: isForbiddenError(err)
          ? ''
          : t('entitlements.loadFailed', { error: errorMessage(err) }),
      }));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const runAction = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setActionError('');
      try {
        await fn();
        await load();
      } catch (err) {
        setActionError(
          isForbiddenError(err)
            ? t('entitlements.forbidden')
            : t('entitlements.actionFailed', { error: errorMessage(err) }),
        );
      } finally {
        setBusy(false);
      }
    },
    [load, t],
  );

  const isChecked = (offeringId: string): boolean =>
    (state.view?.entitlements ?? []).some((e) => e.offeringId === offeringId && e.enabled);

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('entitlements.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('entitlements.titleDesc')}
      </p>

      {state.loading && <div className="small muted">{t('entitlements.loading')}</div>}
      {!state.loading && state.forbidden && (
        <div className="small" style={{ color: 'var(--danger, #c0392b)' }}>
          {t('entitlements.forbidden')}
        </div>
      )}
      {!state.loading && state.error && (
        <div className="small" style={{ color: 'var(--danger, #c0392b)' }}>
          {state.error}
        </div>
      )}
      {actionError && (
        <div className="small" style={{ color: 'var(--danger, #c0392b)' }}>
          {actionError}
        </div>
      )}

      {!state.loading &&
        !state.error &&
        !state.forbidden &&
        (state.view?.catalog.length ?? 0) === 0 && (
          <div className="small muted">{t('entitlements.emptyCatalog')}</div>
        )}

      <div style={{ display: 'grid', gap: 8 }}>
        {(state.view?.catalog ?? []).map((o) => (
          <label
            key={o.offeringId}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 8,
              alignItems: 'center',
              borderTop: '1px solid var(--border, #ddd)',
              paddingTop: 8,
            }}
          >
            <input
              type="checkbox"
              checked={isChecked(o.offeringId)}
              disabled={busy}
              onChange={() =>
                void runAction(async () => {
                  if (!state.tenant) return;
                  if (isChecked(o.offeringId)) {
                    await client.registryRevokeTenantEntitlement(state.tenant.tenantId, o.offeringId);
                  } else {
                    await client.registrySetTenantEntitlement(state.tenant.tenantId, {
                      offeringId: o.offeringId,
                      enabled: true,
                    });
                  }
                })
              }
            />
            <strong>{o.displayName}</strong>
            <span
              className="small"
              style={{ color: o.enabled ? 'var(--ok, #2e7d32)' : 'var(--muted, #888)' }}
            >
              {o.enabled ? t('entitlements.catalogEnabled') : t('entitlements.catalogDisabled')}
            </span>
            {o.contextWindow !== null && (
              <span className="small muted">{t('entitlements.contextWindow', { n: o.contextWindow })}</span>
            )}
          </label>
        ))}
      </div>
    </div>
  );
}
