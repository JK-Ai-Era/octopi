/**
 * 用量看板 + 自助用量（arch/enterprise-platform.md §6-E3 判据 2）。
 *
 * 看板数字来自 usage_records 聚合（可重建投影）；配额状态走 registry.quotaStateFor 单源。
 * member 见「我的用量」（只读）；平台/租户 admin 额外见按人/模型聚合看板。UI 只如实呈现，
 * 执法在服务端（准入 quota_exceeded + run 内 policy_stopped）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  RegistryUserDto,
  UsageSelfDto,
  UsageSummaryDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

interface UsageState {
  loading: boolean;
  error: string;
  self: UsageSelfDto | null;
  summary: UsageSummaryDto | null;
  canSeeSummary: boolean;
}

export function UsageDashboardPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('usage.title')}>
      <UsageDashboardPanelBody />
    </RegistryIdentityGate>
  );
}

function UsageDashboardPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<UsageState>({
    loading: true,
    error: '',
    self: null,
    summary: null,
    canSeeSummary: false,
  });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const self = await client.usageSelf();
      // 看板（admin）：非 admin 服务端 403 → 只显自助用量
      let summary: UsageSummaryDto | null = null;
      let canSeeSummary = false;
      try {
        summary = await client.usageSummary();
        canSeeSummary = true;
      } catch (err) {
        if (!isForbiddenError(err)) throw err;
      }
      setState({ loading: false, error: '', self, summary, canSeeSummary });
    } catch (err) {
      setState((s) => ({ ...s, loading: false, error: t('usage.loadFailed', { error: errorMessage(err) }) }));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const quotaLine = (u: UsageSelfDto['quota'] | UsageSummaryDto['byUser'][number]['quota']): string => {
    if (!u || u.units.length === 0) return t('usage.noQuota');
    return u.units
      .map((x) => `${x.unit}: ${x.used}/${x.limit}${x.exhausted ? ` (${t('usage.quotaExhausted')})` : ''}`)
      .join(' · ');
  };

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('usage.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('usage.titleDesc')}
      </p>
      {state.loading ? <div className="small muted">{t('usage.loading')}</div> : null}
      {state.error ? <div className="small error">{state.error}</div> : null}

      {state.self ? (
        <section>
          <h4 style={{ margin: '8px 0 4px' }}>{t('usage.selfTitle')}</h4>
          <div className="small">
            <div>
              {t('usage.outputTokens')}: {state.self.usage.output_tokens ?? 0} · {t('usage.inputTokens')}:{' '}
              {state.self.usage.uncached_input_tokens ?? 0} · {t('usage.llmCalls')}: {state.self.usage.llm_calls ?? 0}
            </div>
            <div>{quotaLine(state.self.quota)}</div>
          </div>
        </section>
      ) : null}

      {state.canSeeSummary && state.summary ? (
        <section>
          <h4 style={{ margin: '8px 0 4px' }}>{t('usage.title')}</h4>
          <div className="small muted">{t('usage.period', { period: state.summary.periodKey })}</div>
          {(state.summary.byUser ?? []).length === 0 ? (
            <div className="small muted">{t('usage.empty')}</div>
          ) : (
            <table className="small" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th align="left">{t('usage.user')}</th>
                  <th align="right">{t('usage.outputTokens')}</th>
                  <th align="right">{t('usage.llmCalls')}</th>
                  <th align="left">{t('usage.quota')}</th>
                </tr>
              </thead>
              <tbody>
                {state.summary.byUser.map((row, i) => (
                  <tr key={`${row.userId ?? 'system'}-${i}`}>
                    <td>{row.userId ?? '—'}</td>
                    <td align="right">{row.usage.output_tokens ?? 0}</td>
                    <td align="right">{row.usage.llm_calls ?? 0}</td>
                    <td>{quotaLine(row.quota)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {(state.summary.byOffering ?? []).length > 0 ? (
            <div className="small muted" style={{ marginTop: 6 }}>
              {state.summary.byOffering
                .map((o) => `${o.offeringId ?? '—'}: ${o.outputTokens}`)
                .join(' · ')}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
