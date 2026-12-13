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
import { ServiceRestartButton } from './ServiceRestartButton';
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
  // P2b 配置编辑（合并语义草稿）：密钥键留空 = 保持现值；删除键显式进 unset
  const [configEditing, setConfigEditing] = useState(false);
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [configRemoved, setConfigRemoved] = useState<string[]>([]);
  const [newConfigKey, setNewConfigKey] = useState('');
  const [newConfigValue, setNewConfigValue] = useState('');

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
      setConfigEditing(false);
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
      // 有引用的禁用是破坏性动作：先确认后果（UX 层防护；架构上不做「不可禁用」锁，
      // disable 保留为止血阀）——启用与无引用禁用不加步
      if (envelope.detail.enable.enabled && envelope.detail.referencedBy.length > 0) {
        const refs = envelope.detail.referencedBy.join('\n- ');
        // provider 类引用（models.providers.*；格式契约由 gateway attributedReferences
        // 输出、下方测试钉住）有通用协议退路 → 补降级指引。渠道类引用没有该退路，不给。
        const hint = envelope.detail.referencedBy.some((r) => r.startsWith('models.providers.'))
          ? t('pluginsPanel.degradeHint')
          : '';
        if (!window.confirm(t('pluginsPanel.disableReferencedConfirm', { refs, hint }))) return;
      }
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

  // ── P2b 配置编辑（合并语义）──
  const isSecretKey = (envelope: PluginAdminDetailEnvelope, key: string): boolean =>
    envelope.detail.secretOptions === null || envelope.detail.secretOptions.includes(key);
  /** manifest 不可读（secretOptions=null）或路径 id：服务端拒绝配置写，不给编辑入口 */
  const canEditConfig = (envelope: PluginAdminDetailEnvelope): boolean =>
    !envelope.detail.id.includes('/') && envelope.detail.secretOptions !== null;

  const startConfigEdit = (envelope: PluginAdminDetailEnvelope): void => {
    const draft: Record<string, string> = {};
    for (const [key, value] of Object.entries(envelope.detail.entryConfig.values)) {
      // 密钥键不回显现值：草稿留空 = 保存时保持
      draft[key] = isSecretKey(envelope, key) ? '' : JSON.stringify(value);
    }
    setConfigDraft(draft);
    setConfigRemoved([]);
    setNewConfigKey('');
    setNewConfigValue('');
    setConfigEditing(true);
  };

  const markConfigRemoved = (key: string): void => {
    setConfigRemoved((prev) => [...prev, key]);
    setConfigDraft((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  /** 值按 JSON 解析（如 "cn"、5000、true），解析失败按原字符串保存 */
  const parseJsonValue = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };

  /** 保存配置（PATCH 合并语义）：只传改动键；密钥留空不进 patch；删除显式进 unset */
  const saveConfig = useCallback(
    async (envelope: PluginAdminDetailEnvelope) => {
      setBusy(true);
      setWriteError(null);
      try {
        const patch: Record<string, unknown> = {};
        const original = envelope.detail.entryConfig.values;
        for (const [key, text] of Object.entries(configDraft)) {
          if (configRemoved.includes(key)) continue;
          if (isSecretKey(envelope, key) && text.trim() === '') continue;
          if (!isSecretKey(envelope, key) && text === JSON.stringify(original[key])) continue;
          patch[key] = parseJsonValue(text);
        }
        const addedKey = newConfigKey.trim();
        if (addedKey.length > 0) {
          patch[addedKey] = parseJsonValue(newConfigValue);
        }
        const result = await client.setPluginConfig(envelope.detail.id, {
          config: patch,
          unset: configRemoved,
          hash: envelope.hash,
        });
        if (result !== null) setPendingRestart(true);
        setConfigEditing(false);
        await reload();
        await select(envelope.detail.id);
      } catch (err) {
        setWriteError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [client, configDraft, configRemoved, newConfigKey, newConfigValue, reload, select],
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
          <ServiceRestartButton client={client} className="btn-primary small" />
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
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong className="small">{t('pluginsPanel.sectionConfig')}</strong>
                  {!configEditing && canEditConfig(detail) && (
                    <button className="btn-ghost small" onClick={() => startConfigEdit(detail)}>
                      {t('pluginsPanel.configEdit')}
                    </button>
                  )}
                </div>
                <div className="small">
                  {t('pluginsPanel.configKey')}: <code>{detail.detail.entryConfig.key ?? '—'}</code>
                </div>
                {!configEditing ? (
                  detail.detail.entryConfig.key === undefined ? (
                    <span className="small muted">{t('pluginsPanel.configNotSet')}</span>
                  ) : (
                    <pre className="small" style={{ margin: 0, overflow: 'auto' }}>
                      {JSON.stringify(detail.detail.entryConfig.values, null, 2)}
                    </pre>
                  )
                ) : (
                  <div data-testid="plugin-config-editor" style={{ display: 'grid', gap: 6 }}>
                    {Object.keys(configDraft).map((key) => (
                      <div key={key} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <code className="small" style={{ minWidth: 80 }}>
                          {key}
                        </code>
                        <input
                          className="small"
                          type={isSecretKey(detail, key) ? 'password' : 'text'}
                          style={{ flex: 1 }}
                          value={configDraft[key] ?? ''}
                          placeholder={isSecretKey(detail, key) ? t('pluginsPanel.secretKeepPlaceholder') : undefined}
                          onChange={(event) => setConfigDraft({ ...configDraft, [key]: event.target.value })}
                        />
                        <button className="btn-ghost small" onClick={() => markConfigRemoved(key)}>
                          {t('pluginsPanel.configRemoveKey')}
                        </button>
                      </div>
                    ))}
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input
                        className="small"
                        style={{ minWidth: 80 }}
                        value={newConfigKey}
                        placeholder={t('pluginsPanel.configNewKey')}
                        onChange={(event) => setNewConfigKey(event.target.value)}
                      />
                      <input
                        className="small"
                        style={{ flex: 1 }}
                        value={newConfigValue}
                        placeholder={t('pluginsPanel.configNewValue')}
                        onChange={(event) => setNewConfigValue(event.target.value)}
                      />
                    </div>
                    <span className="small muted">{t('pluginsPanel.configEditHint')}</span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="btn-primary small" disabled={busy} onClick={() => void saveConfig(detail)}>
                        {t('pluginsPanel.configSave')}
                      </button>
                      <button className="btn-ghost small" onClick={() => setConfigEditing(false)}>
                        {t('pluginsPanel.configCancel')}
                      </button>
                    </div>
                  </div>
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
                {detail.detail.doctor === null || detail.detail.doctor === undefined ? (
                  <span className="small muted">{t('pluginsPanel.doctorUnavailable')}</span>
                ) : (
                  <div style={{ display: 'grid', gap: 2 }} data-testid="plugin-doctor">
                    <span className="small muted">{t('pluginsPanel.doctorTitle')}</span>
                    {detail.detail.doctor.findings.map((finding) => (
                      <div
                        key={`${finding.id}-${finding.message}`}
                        className={`small${finding.severity === 'error' ? ' status-error' : ''}`}
                      >
                        <code>{finding.id}</code> · {finding.severity} · {finding.message}
                      </div>
                    ))}
                  </div>
                )}
                <span className="small muted">{t('pluginsPanel.sectionDiagnosticsLoader')}</span>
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
