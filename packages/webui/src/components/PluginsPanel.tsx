/**
 * PluginsPanel — 设置页「插件」tab（arch/plugin-management-webui.md §3）。
 *
 * P1 只读盘点：列表（运行态 + 启停判定 + 贡献摘要 + 反向引用）→ 详情侧板
 * （manifest 投影 + 脱敏配置 + 全量诊断）。启停/配置写在 P2。
 * 启停判定展示 engine `resolvePluginEnableState` 的原样结论，本组件不复制规则。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  OctopiClient,
  type PluginAdminRowDto,
  type PluginAdminDetailEnvelope,
  type PluginAdminListDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey } from '../console-key';
import { useT } from '../i18n/react';
import type { MessageKey } from '../i18n/core';

/** decidedBy → 展示文案键（判定值来自 engine 单源，此处只做翻译映射） */
const DECIDED_BY_LABELS: Record<string, MessageKey> = {
  blockList: 'pluginsPanel.decidedByBlockList',
  allowList: 'pluginsPanel.decidedByAllowList',
  entries: 'pluginsPanel.decidedByEntries',
  manifest: 'pluginsPanel.decidedByManifest',
  default: 'pluginsPanel.decidedByDefault',
};

/** 贡献计数的契约名（代码标识符，不翻译） */
const CONTRIBUTION_KINDS = ['providers', 'tools', 'commands', 'hooks', 'services', 'channels'] as const;

export function PluginsPanel(): JSX.Element {
  const t = useT();
  const client = useMemo(
    () =>
      new OctopiClient({
        baseUrl: resolveDefaultBase(),
        apiKey: getConsoleKey() || undefined,
      }),
    [],
  );
  const [list, setList] = useState<PluginAdminListDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PluginAdminDetailEnvelope | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  /** 竞态防护：快速切换行时丢弃过期详情回包（m5） */
  const selectedIdRef = useRef<string | null>(null);
  // P2 写面：启停（写盘恒 restart-required，安全字段不热生效）
  const [pendingRestart, setPendingRestart] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const data = await client.getPlugins();
      setList(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const select = useCallback(
    async (id: string) => {
      selectedIdRef.current = id;
      setSelectedId(id);
      setDetail(null);
      setDetailError(null);
      try {
        const data = await client.getPlugin(id);
        if (selectedIdRef.current !== id) return; // 过期回包，丢弃
        if (data === null) {
          setDetailError(t('pluginsPanel.detailLoadError', { error: `plugin "${id}" not found` }));
        } else {
          setDetail(data);
        }
      } catch (err) {
        if (selectedIdRef.current !== id) return;
        setDetailError(err instanceof Error ? err.message : String(err));
      }
    },
    [client, t],
  );

  /** 启停写盘（P2）：恒 restart-required；成功后刷新并亮横幅 */
  const toggleEnabled = useCallback(
    async (envelope: PluginAdminDetailEnvelope) => {
      setBusy(true);
      setWriteError(null);
      try {
        const result = await client.setPluginEnabled(
          envelope.detail.id,
          !envelope.detail.enable.enabled,
          envelope.hash,
        );
        if (result !== null) setPendingRestart(true);
        await reload();
        await select(envelope.detail.id);
      } catch (err) {
        setWriteError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [client, reload, select],
  );

  const contributionSummary = (row: PluginAdminRowDto): string => {
    const counts = row.contributions;
    if (counts === null) return t('pluginsPanel.contributionsUnknown');
    const parts = CONTRIBUTION_KINDS.filter((kind) => counts[kind] > 0).map((kind) => `${kind} ${counts[kind]}`);
    const refPart =
      row.referencedBy.length > 0 ? t('pluginsPanel.refCount', { count: String(row.referencedBy.length) }) : '';
    const text = parts.length > 0 ? parts.join(' · ') : t('pluginsPanel.noContributions');
    return refPart.length > 0 ? `${text} · ${refPart}` : text;
  };

  /** 六类贡献的名单展开（联合数组不直接 map：strict 下签名不兼容）；commands 带 sessionOps */
  const contributionGroups = (envelope: PluginAdminDetailEnvelope): Array<{ kind: string; entries: string[] }> => {
    const c = envelope.detail.contributes;
    return [
      { kind: 'providers', entries: c.providers },
      { kind: 'tools', entries: c.tools },
      {
        kind: 'commands',
        entries: c.commands.map((command) =>
          command.sessionOps !== undefined && command.sessionOps.length > 0
            ? `${command.name} [sessionOps: ${command.sessionOps.join(', ')}]`
            : command.name,
        ),
      },
      { kind: 'hooks', entries: c.hooks },
      { kind: 'services', entries: c.services },
      { kind: 'channels', entries: c.channels },
    ].filter((group) => group.entries.length > 0);
  };

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <div>
        <h3 style={{ margin: 0 }}>{t('pluginsPanel.title')}</h3>
        <p className="small muted" style={{ margin: '4px 0 0' }}>
          {t('pluginsPanel.subtitle')}
        </p>
      </div>

      {error !== null && (
        <div className="small status-error" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span>{t('pluginsPanel.loadError', { error })}</span>
          <button className="btn-ghost small" onClick={() => void reload()}>
            {t('pluginsPanel.retry')}
          </button>
        </div>
      )}
      {error !== null && list !== null && list.plugins.length > 0 && (
        <span className="small muted">{t('pluginsPanel.staleNote')}</span>
      )}
      {pendingRestart && (
        <div
          className="small"
          data-testid="plugin-restart-banner"
          style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 10px', borderRadius: 6, background: 'rgba(46, 160, 67, 0.12)' }}
        >
          <span>{t('pluginsPanel.restartBanner')}</span>
          <code>octopi serve restart</code>
          <button className="btn-ghost small" onClick={() => setPendingRestart(false)}>
            {t('pluginsPanel.dismiss')}
          </button>
        </div>
      )}
      {writeError !== null && (
        <div className="small status-error">{t('pluginsPanel.writeError', { error: writeError })}</div>
      )}

      {list !== null && list.issues.length > 0 && (
        <div className="small status-error" data-testid="plugin-global-issues">
          <div>{t('pluginsPanel.issuesTitle')}</div>
          {list.issues.map((issue, index) => (
            <div key={`${issue.id}-${index}`}>
              {issue.id} · {t('pluginsPanel.stageLabel')}={issue.stage} · {issue.reason}
            </div>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', minWidth: 0 }}>
        <div style={{ display: 'grid', gap: 6, minWidth: 280, flex: '0 0 auto' }}>
          {list === null && error === null && <span className="small muted">{t('pluginsPanel.loading')}</span>}
          {list !== null && list.plugins.length === 0 && (
            <span className="small muted">{t('pluginsPanel.empty')}</span>
          )}
          {list !== null &&
            list.plugins.map((row) => (
              <button
                key={row.id}
                className={selectedId === row.id ? 'btn-primary small' : 'btn-ghost small'}
                style={{ textAlign: 'left', display: 'grid', gap: 2 }}
                onClick={() => void select(row.id)}
                data-testid={`plugin-row-${row.id}`}
              >
                <span>
                  {row.name} <span className="small muted">{row.version ?? ''}</span>
                </span>
                <span className="small muted">
                  {row.id} · {contributionSummary(row)}
                </span>
                <span className="small">
                  {row.runtime.status === 'registered' && (
                    <span className="status-ok">{t('pluginsPanel.statusRegistered')}</span>
                  )}
                  {row.runtime.status === 'disabled' && (
                    <span className="muted">
                      {t('pluginsPanel.statusDisabled')}
                      {' · '}
                      {t(DECIDED_BY_LABELS[row.enable.decidedBy] ?? 'pluginsPanel.decidedByDefault')}
                    </span>
                  )}
                  {row.runtime.status === 'failed' && (
                    <span className="status-error" title={row.runtime.reason}>
                      {t('pluginsPanel.statusFailed')}@{row.runtime.stage}
                    </span>
                  )}
                </span>
              </button>
            ))}
        </div>

        <div style={{ flex: 1, minWidth: 0 }} data-testid="plugin-detail">
          {selectedId === null && <span className="small muted">{t('pluginsPanel.selectPrompt')}</span>}
          {detailError !== null && <span className="small status-error">{detailError}</span>}
          {detail !== null && (
            <div style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <h4 style={{ margin: 0 }}>{t('pluginsPanel.detailTitle')}</h4>
                {detail.detail.id.includes('/') ? (
                  <span className="small muted">{t('pluginsPanel.togglePathId')}</span>
                ) : detail.detail.enable.decidedBy === 'blockList' || detail.detail.enable.decidedBy === 'allowList' ? (
                  <span className="small muted">{t('pluginsPanel.toggleBlockedByPolicy')}</span>
                ) : (
                  <button
                    className="btn-primary small"
                    disabled={busy}
                    onClick={() => void toggleEnabled(detail)}
                  >
                    {detail.detail.enable.enabled ? t('pluginsPanel.toggleDisable') : t('pluginsPanel.toggleEnable')}
                  </button>
                )}
              </div>

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionBasic')}</strong>
                <div className="small">
                  {t('pluginsPanel.fieldName')}: {detail.detail.name}
                  {' · '}
                  {t('pluginsPanel.fieldId')}: <code>{detail.detail.id}</code>
                  {' · '}
                  {t('pluginsPanel.fieldVersion')}: {detail.detail.version ?? '—'}
                  {' · '}
                  {t('pluginsPanel.fieldApiVersion')}: {detail.detail.apiVersion ?? '—'}
                </div>
                <div className="small">
                  {t('pluginsPanel.fieldEngine')}:{' '}
                  {detail.detail.engine === undefined
                    ? '—'
                    : `${detail.detail.engine.octopi} · ${
                        detail.detail.engine.compatible
                          ? t('pluginsPanel.engineCompatible')
                          : t('pluginsPanel.engineIncompatible', { range: detail.detail.engine.octopi })
                      }`}
                </div>
                <div className="small">
                  {t('pluginsPanel.fieldEntry')}: <code>{detail.detail.entry ?? '—'}</code>
                  {' · '}
                  {t('pluginsPanel.fieldPath')}: <code>{detail.detail.source.path ?? '—'}</code>
                  {' · '}
                  {detail.detail.source.factory
                    ? t('pluginsPanel.sourceFactory')
                    : t('pluginsPanel.sourceLoadPath')}
                </div>
                <div className="small muted">{detail.detail.description ?? ''}</div>
              </section>

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionContributions')}</strong>
                {contributionGroups(detail).length === 0 ? (
                  <span className="small muted">{t('pluginsPanel.noContributions')}</span>
                ) : (
                  contributionGroups(detail).map((group) => (
                    <div key={group.kind} className="small">
                      <code>{group.kind}</code>: {group.entries.join(', ')}
                    </div>
                  ))
                )}
              </section>

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionDependencies')}</strong>
                <div className="small">
                  requiresPlugins: {detail.detail.requiresPlugins.join(', ') || t('pluginsPanel.noDependencies')}
                  {' · '}legacyPluginIds: {detail.detail.legacyPluginIds.join(', ') || t('pluginsPanel.noDependencies')}
                </div>
              </section>

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionConfig')}</strong>
                <div className="small">
                  {t('pluginsPanel.configKey')}: <code>{detail.detail.entryConfig.key ?? '—'}</code>
                </div>
                {detail.detail.entryConfig.key === undefined ? (
                  <span className="small muted">{t('pluginsPanel.configNotSet')}</span>
                ) : (
                  <pre className="small" style={{ margin: 0, overflow: 'auto' }}>
                    {JSON.stringify(detail.detail.entryConfig.values, null, 2)}
                  </pre>
                )}
                {detail.detail.secretOptions === null ? (
                  // B1 fail-closed：密钥面未知 → 已全量打码，如实说明
                  <span className="small status-error">{t('pluginsPanel.secretsMaskedUnknown')}</span>
                ) : (
                  detail.detail.secretOptions.some((key) => key in detail.detail.entryConfig.values) && (
                    <span className="small muted">{t('pluginsPanel.secretRedacted')}</span>
                  )
                )}
                {detail.detail.hookPolicy !== undefined && (
                  <div className="small">
                    {t('pluginsPanel.hookPolicy')}: <code>{JSON.stringify(detail.detail.hookPolicy)}</code>
                  </div>
                )}
              </section>

              {detail.detail.configSchema !== undefined && (
                <details style={{ display: 'grid', gap: 4 }}>
                  <summary className="small">{t('pluginsPanel.sectionConfigSchema')}</summary>
                  <pre className="small" style={{ margin: 0, overflow: 'auto' }}>
                    {JSON.stringify(detail.detail.configSchema, null, 2)}
                  </pre>
                </details>
              )}

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionReferences')}</strong>
                {detail.detail.referencedBy.length === 0 ? (
                  <span className="small muted">{t('pluginsPanel.noReferences')}</span>
                ) : (
                  detail.detail.referencedBy.map((ref) => (
                    <code key={ref} className="small">
                      {ref}
                    </code>
                  ))
                )}
              </section>

              <section style={{ display: 'grid', gap: 4 }}>
                <strong className="small">{t('pluginsPanel.sectionDiagnostics')}</strong>
                {detail.detail.diagnostics.length === 0 ? (
                  <span className="small muted">{t('pluginsPanel.noDiagnostics')}</span>
                ) : (
                  detail.detail.diagnostics.map((diag, index) => (
                    <div key={`${diag.stage}-${index}`} className="small">
                      {diag.status} · {t('pluginsPanel.stageLabel')}={diag.stage} · {t('pluginsPanel.reasonLabel')}:{' '}
                      {diag.reason}
                    </div>
                  ))
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
