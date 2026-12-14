/**
 * 「集成」页（arch/integrations-ux.md）：按渠道实例分组的通知端点管理。
 *
 * 渠道实例（channels[] / 邮箱账号）是用户心智单位；每个实例挂「通知端点」
 * （出站「往哪发」，配对码授权 + 启停 + 限速）。驱动区（入站）随连接中心
 * （arch/connections.md）P2/P3 接入。写路径走认证闸（匿名 503，A2 口径），
 * 编辑走 hash 乐观锁；配对码只回填、绝不在此展示（明文码只随渠道消息送达目标）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  OctopiClient,
  type ChannelInstanceSummaryDto,
  type EndpointInputDto,
  type EndpointSummaryDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';

interface ChannelRow {
  name: string;
  state?: string;
  detail?: string;
}

type PairingForm = Record<string, string>;
type EditForm = Record<string, EndpointInputDto>;

export function IntegrationsWorkspace({ onOpenJobs }: { onOpenJobs?: () => void }) {
  const t = useT();
  const client = useMemo(
    () =>
      new OctopiClient({
        baseUrl: resolveDefaultBase(),
        apiKey: getConsoleKey() || undefined,
        registryToken: getRegistryToken() || undefined,
      }),
    [],
  );

  const [endpoints, setEndpoints] = useState<EndpointSummaryDto[]>([]);
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadErrors, setLoadErrors] = useState<Array<{ path: string; error: string }>>([]);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<EndpointInputDto>({
    name: '',
    channel: '',
    target: '',
    template: 'brief',
  });
  const [pairingCodes, setPairingCodes] = useState<PairingForm>({});
  const [instances, setInstances] = useState<ChannelInstanceSummaryDto[]>([]);
  const [instancesHash, setInstancesHash] = useState('');
  const [showInstanceForm, setShowInstanceForm] = useState(false);
  const [instanceDraft, setInstanceDraft] = useState({
    plugin: 'email',
    name: '',
    address: '',
    smtpUser: '',
    smtpHost: '',
    smtpPort: '587',
    smtpSecure: false,
    password: '',
  });
  const [checkResults, setCheckResults] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({});
  const [flash, setFlash] = useState<string | null>(null);
  const formRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async () => {
    try {
      setError(null);
      const [list, channelsView, instanceView] = await Promise.all([
        client.listNotificationEndpoints(),
        client.listJobChannels().catch(() => [] as ChannelRow[]),
        client.listChannelInstances().catch(() => ({ channels: [], hash: '' })),
      ]);
      setEndpoints(list.endpoints);
      setLoadErrors(
        (list as unknown as { errors?: Array<{ path: string; error: string }> }).errors ?? [],
      );
      setChannels(channelsView as ChannelRow[]);
      setInstances(instanceView.channels);
      setInstancesHash(instanceView.hash);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const grouped = useMemo(() => {
    const map = new Map<string, EndpointSummaryDto[]>();
    for (const ep of endpoints) {
      const rows = map.get(ep.channel) ?? [];
      rows.push(ep);
      map.set(ep.channel, rows);
    }
    return map;
  }, [endpoints]);

  const channelNames = useMemo(() => {
    const names = new Set<string>();
    for (const c of channels) names.add(c.name);
    for (const ep of endpoints) names.add(ep.channel);
    return [...names];
  }, [channels, endpoints]);

  async function run(op: () => Promise<unknown>, okMessage?: string): Promise<void> {
    try {
      setError(null);
      await op();
      if (okMessage) setFlash(okMessage);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const createEndpoint = () =>
    run(async () => {
      if (!draft.name.trim() || !draft.channel.trim() || !draft.target.trim()) {
        throw new Error(t('integrations.form.required'));
      }
      await client.createNotificationEndpoint({
        ...draft,
        name: draft.name.trim(),
        target: draft.target.trim(),
      });
      setCreating(false);
      setDraft({ name: '', channel: '', target: '', template: 'brief' });
    });

  // ── 渠道实例管理（arch/integrations-ux.md）：email 向导首发；feishu/weixin 后置手动 ──
  const createInstance = () =>
    run(async () => {
      const d = instanceDraft;
      if (!d.name.trim() || !d.address.trim() || !d.smtpHost.trim()) {
        throw new Error(t('integrations.form.required'));
      }
      await client.createChannelInstance({
        plugin: 'email',
        name: d.name.trim(),
        options: {
          address: d.address.trim(),
          ...(d.smtpUser.trim() ? { smtpUser: d.smtpUser.trim() } : {}),
          smtp: {
            host: d.smtpHost.trim(),
            port: Number(d.smtpPort) || 587,
            secure: d.smtpSecure,
          },
        },
        ...(d.password ? { secret: d.password } : {}),
        expectedHash: instancesHash || undefined,
      });
      setShowInstanceForm(false);
      setInstanceDraft({
        plugin: 'email',
        name: '',
        address: '',
        smtpUser: '',
        smtpHost: '',
        smtpPort: '587',
        smtpSecure: false,
        password: '',
      });
      setFlash(t('integrations.instance.restartRequired'));
    });

  const deleteInstance = (name: string) =>
    run(async () => {
      if (!window.confirm(t('integrations.instance.deleteConfirm', { name }))) return;
      await client.deleteChannelInstance(name);
      setFlash(t('integrations.instance.restartRequired'));
    });

  const checkInstance = (name: string) =>
    run(async () => {
      const result = await client.checkChannelInstance(name);
      const labels: Record<string, string> = {
        running: t('integrations.instance.check.ok'),
        degraded: t('integrations.instance.check.degraded'),
        dormant: t('integrations.instance.check.degraded'),
        retiring: t('integrations.instance.check.degraded'),
        not_active: t('integrations.instance.check.notActive'),
        not_supported: t('integrations.instance.check.notSupported'),
      };
      const label = labels[result.state] ?? result.state;
      setCheckResults((prev) => ({
        ...prev,
        [name]: result.detail ? `${label} · ${result.detail}` : label,
      }));
    });

  const stateLabel = (ep: EndpointSummaryDto): string => {
    if (!ep.enabled) return t('integrations.state.disabled');
    if (ep.pairing.state === 'paired') return t('integrations.state.paired');
    if (ep.pairing.state === 'pending') {
      // 过期/冷却如实标注（review #7）：状态机语义不藏在服务端字符串里
      const now = Date.now();
      if (ep.pairing.lockedUntil && ep.pairing.lockedUntil > now) {
        return t('integrations.pairing.locked');
      }
      if (ep.pairing.expiresAt && ep.pairing.expiresAt <= now) {
        return t('integrations.pairing.expired');
      }
      return t('integrations.state.pending');
    }
    return t('integrations.state.unpaired');
  };

  return (
    <div className="workspace jobs-workspace">
      <div className="jobs-header">
        <div>
          <h2>{t('integrations.title')}</h2>
          <p className="jobs-hint">{t('integrations.subtitle')}</p>
        </div>
        <div className="jobs-actions">
          {onOpenJobs && (
            <button type="button" className="btn-ghost" onClick={onOpenJobs}>
              {t('app.navJobs')}
            </button>
          )}
          <button type="button" className="btn-primary" onClick={() => setCreating((v) => !v)}>
            {t('integrations.newEndpoint')}
          </button>
        </div>
      </div>

      {flash && <div className="jobs-hint">{flash}</div>}
      {error && <div className="jobs-error">{error}</div>}
      {loadErrors.length > 0 && (
        <div className="jobs-error">
          {loadErrors.map((e) => (
            <div key={e.path}>
              {e.path}: {e.error}
            </div>
          ))}
        </div>
      )}

      {/* ── 渠道实例：出站/入站渠道的配置与管理（本页第一公民）── */}
      <div className="jobs-list">
        <h3>{t('integrations.channelsTitle')}</h3>
        <div className="jobs-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setShowInstanceForm((v) => !v)}
          >
            {t('integrations.instance.new')}
          </button>
        </div>
        {showInstanceForm && (
          <div className="jobs-form-panel">
            <label>
              {t('integrations.instance.form.plugin')}
              <select
                value={instanceDraft.plugin}
                onChange={(e) => setInstanceDraft({ ...instanceDraft, plugin: e.target.value })}
              >
                <option value="email">{t('integrations.instance.form.pluginEmail')}</option>
                <option value="feishu" disabled>
                  {t('integrations.instance.form.pluginManual')}
                </option>
                <option value="weixin" disabled>
                  {t('integrations.instance.form.pluginManual')}
                </option>
              </select>
            </label>
            <label>
              {t('integrations.instance.form.name')}
              <input
                value={instanceDraft.name}
                placeholder="email-work"
                onChange={(e) => setInstanceDraft({ ...instanceDraft, name: e.target.value })}
              />
            </label>
            <label>
              {t('integrations.instance.form.address')}
              <input
                value={instanceDraft.address}
                placeholder="me@corp.com"
                onChange={(e) => setInstanceDraft({ ...instanceDraft, address: e.target.value })}
              />
            </label>
            <label>
              {t('integrations.instance.form.smtpUser')}
              <input
                value={instanceDraft.smtpUser}
                onChange={(e) => setInstanceDraft({ ...instanceDraft, smtpUser: e.target.value })}
              />
            </label>
            <label>
              {t('integrations.instance.form.smtpHost')}
              <input
                value={instanceDraft.smtpHost}
                placeholder="smtp.corp.com"
                onChange={(e) => setInstanceDraft({ ...instanceDraft, smtpHost: e.target.value })}
              />
            </label>
            <label>
              {t('integrations.instance.form.smtpPort')}
              <input
                value={instanceDraft.smtpPort}
                onChange={(e) => setInstanceDraft({ ...instanceDraft, smtpPort: e.target.value })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={instanceDraft.smtpSecure}
                onChange={(e) =>
                  setInstanceDraft({ ...instanceDraft, smtpSecure: e.target.checked })
                }
              />
              {t('integrations.instance.form.smtpSecure')}
            </label>
            <label>
              {t('integrations.instance.form.password')}
              <input
                type="password"
                value={instanceDraft.password}
                onChange={(e) => setInstanceDraft({ ...instanceDraft, password: e.target.value })}
              />
            </label>
            <p className="jobs-hint">{t('integrations.instance.secretHint')}</p>
            <div className="jobs-actions">
              <button type="button" className="btn-primary" onClick={() => void createInstance()}>
                {t('integrations.form.save')}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowInstanceForm(false)}
              >
                {t('integrations.form.cancel')}
              </button>
            </div>
          </div>
        )}
        {instances.map((inst) => (
          <div key={inst.name} className="jobs-row">
            <div className="jobs-row-main">
              <strong>{inst.name}</strong>
              <span className="jobs-hint">{inst.plugin}</span>
              <span className={inst.state === 'running' ? 'jobs-status-ok' : 'jobs-hint'}>
                {inst.state === 'running'
                  ? t('integrations.instance.stateRunning')
                  : t('integrations.instance.stateInactive')}
              </span>
              <span className="jobs-hint">
                {inst.secret.set
                  ? t('integrations.instance.secretSet')
                  : t('integrations.instance.secretUnset')}
              </span>
              {checkResults[inst.name] && (
                <span className="jobs-hint">{checkResults[inst.name]}</span>
              )}
            </div>
            <div className="jobs-actions">
              <button
                type="button"
                className="btn-secondary small"
                onClick={() => void checkInstance(inst.name)}
              >
                {t('integrations.instance.check')}
              </button>
              <button
                type="button"
                className="btn-ghost small"
                onClick={() => void deleteInstance(inst.name)}
              >
                {t('integrations.instance.delete')}
              </button>
            </div>
          </div>
        ))}
      </div>

      {creating && (
        <div className="jobs-form-panel" ref={formRef}>
          <label>
            {t('integrations.form.name')}
            <input
              value={draft.name}
              placeholder={t('integrations.form.namePlaceholder')}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <label>
            {t('integrations.form.channel')}
            <select
              value={draft.channel}
              onChange={(e) => setDraft({ ...draft, channel: e.target.value })}
            >
              <option value="">—</option>
              {channelNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('integrations.form.target')}
            <input
              value={draft.target}
              onChange={(e) => setDraft({ ...draft, target: e.target.value })}
            />
          </label>
          <label>
            {t('integrations.form.template')}
            <select
              value={draft.template ?? 'brief'}
              onChange={(e) =>
                setDraft({ ...draft, template: e.target.value as 'brief' | 'full' })
              }
            >
              <option value="brief">{t('integrations.form.templateBrief')}</option>
              <option value="full">{t('integrations.form.templateFull')}</option>
            </select>
          </label>
          <div className="jobs-actions">
            <button type="button" className="btn-primary" onClick={() => void createEndpoint()}>
              {t('integrations.form.save')}
            </button>
            <button type="button" className="btn-ghost" onClick={() => setCreating(false)}>
              {t('integrations.form.cancel')}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className="jobs-hint">…</p>
      ) : (
        <div className="jobs-list">
          <h3>{t('integrations.endpointsTitle')}</h3>
          {/* 渠道实例是本页第一公民（出站/入站渠道管理）：分组无条件渲染，
              不因"暂无端点/表单未开"而消失——端点只是渠道下的出站目标 */}
          {endpoints.length === 0 && !creating && (
            <div className="jobs-empty">
              <p>{t('integrations.empty')}</p>
              <p className="jobs-hint">{t('integrations.emptyHint')}</p>
            </div>
          )}
          {channelNames.map((channelName) => {
            const rows = grouped.get(channelName) ?? [];
            const channel = channels.find((c) => c.name === channelName);
            return (
              <section key={channelName} className="jobs-card">
                <header className="jobs-card-header">
                  <strong>{channelName}</strong>
                  {channel?.state && (
                    <span className="jobs-hint">
                      {channel.state}
                      {channel.detail ? ` · ${channel.detail}` : ''}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn-ghost small"
                    onClick={() => {
                      setDraft({ ...draft, channel: channelName });
                      setCreating(true);
                      // 点击必有可见反应：flash 说明带入了哪个实例 + 滚到表单（"没反应"修复）
                      setFlash(t('integrations.channel.addTargetFlash', { channel: channelName }));
                      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    }}
                  >
                    {t('integrations.channel.addTarget')}
                  </button>
                </header>
                {rows.length === 0 ? (
                  <p className="jobs-hint">{t('integrations.channel.noEndpoints')}</p>
                ) : (
                  rows.map((ep) => {
                    const editing = editingId === ep.id;
                    const form = editForm[ep.id];
                    return (
                      <div key={ep.id} className="jobs-row">
                        <div className="jobs-row-main">
                          <strong>{ep.name}</strong>
                          <span className="jobs-hint">→ {ep.target}</span>
                          <span
                            className={
                              ep.enabled && ep.pairing.state === 'paired'
                                ? 'jobs-status-ok'
                                : 'jobs-hint'
                            }
                          >
                            {stateLabel(ep)}
                          </span>
                          <span className="jobs-hint">
                            {t('integrations.usage', {
                              day: String(ep.usage.dayCount),
                              hour: String(ep.usage.hourCount),
                            })}
                          </span>
                        </div>
                        <div className="jobs-actions">
                          {ep.pairing.state !== 'paired' && (
                            <>
                              <button
                                type="button"
                                className="btn-secondary small"
                                onClick={() =>
                                  void run(() => client.requestNotificationEndpointPairing(ep.id))
                                }
                              >
                                {ep.pairing.state === 'pending'
                                  ? t('integrations.pairing.resend')
                                  : t('integrations.pairing.send')}
                              </button>
                              <input
                                className="jobs-code-input"
                                inputMode="numeric"
                                maxLength={6}
                                value={pairingCodes[ep.id] ?? ''}
                                placeholder={t('integrations.pairing.codePlaceholder')}
                                onChange={(e) =>
                                  setPairingCodes({
                                    ...pairingCodes,
                                    [ep.id]: e.target.value.replace(/\D/g, '').slice(0, 6),
                                  })
                                }
                              />
                              <button
                                type="button"
                                className="btn-primary small"
                                disabled={(pairingCodes[ep.id] ?? '').trim().length !== 6}
                                onClick={() =>
                                  void run(async () => {
                                    await client.verifyNotificationEndpointPairing(
                                      ep.id,
                                      (pairingCodes[ep.id] ?? '').trim(),
                                    );
                                    setPairingCodes({ ...pairingCodes, [ep.id]: '' });
                                  })
                                }
                              >
                                {t('integrations.pairing.verify')}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn-secondary small"
                            onClick={() =>
                              void run(
                                () => client.testNotificationEndpoint(ep.id),
                                t('integrations.test.ok'),
                              )
                            }
                          >
                            {t('integrations.actions.test')}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost small"
                            onClick={() =>
                              void run(() =>
                                client.updateNotificationEndpoint(
                                  ep.id,
                                  { enabled: !ep.enabled },
                                  ep.hash,
                                ),
                              )
                            }
                          >
                            {ep.enabled
                              ? t('integrations.actions.pause')
                              : t('integrations.actions.enable')}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost small"
                            onClick={() => {
                              setEditingId(editing ? null : ep.id);
                              setEditForm({
                                ...editForm,
                                [ep.id]: {
                                  name: ep.name,
                                  channel: ep.channel,
                                  target: ep.target,
                                  template: ep.template,
                                  rateLimit: ep.rateLimit ?? undefined,
                                },
                              });
                            }}
                          >
                            {t('integrations.actions.edit')}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost small"
                            onClick={() => {
                              if (
                                !window.confirm(
                                  t('integrations.actions.confirmDelete', { name: ep.name }),
                                )
                              )
                                return;
                              void run(() => client.deleteNotificationEndpoint(ep.id, ep.hash));
                            }}
                          >
                            {t('integrations.actions.delete')}
                          </button>
                        </div>
                        {editing && form && (
                          <div className="jobs-form-panel">
                            <label>
                              {t('integrations.form.name')}
                              <input
                                value={form.name}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, [ep.id]: { ...form, name: e.target.value } })
                                }
                              />
                            </label>
                            <label>
                              {t('integrations.form.target')}
                              <input
                                value={form.target}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, [ep.id]: { ...form, target: e.target.value } })
                                }
                              />
                            </label>
                            <label>
                              {t('integrations.form.perHour')}
                              <input
                                type="number"
                                value={form.rateLimit?.perHour ?? ''}
                                placeholder={t('integrations.form.unlimited')}
                                onChange={(e) =>
                                  setEditForm({
                                    ...editForm,
                                    [ep.id]: {
                                      ...form,
                                      rateLimit: {
                                        ...form.rateLimit,
                                        perHour: e.target.value ? Number(e.target.value) : undefined,
                                      },
                                    },
                                  })
                                }
                              />
                            </label>
                            <label>
                              {t('integrations.form.perDay')}
                              <input
                                type="number"
                                value={form.rateLimit?.perDay ?? ''}
                                placeholder={t('integrations.form.unlimited')}
                                onChange={(e) =>
                                  setEditForm({
                                    ...editForm,
                                    [ep.id]: {
                                      ...form,
                                      rateLimit: {
                                        ...form.rateLimit,
                                        perDay: e.target.value ? Number(e.target.value) : undefined,
                                      },
                                    },
                                  })
                                }
                              />
                            </label>
                            <div className="jobs-actions">
                              <button
                                type="button"
                                className="btn-primary small"
                                onClick={() =>
                                  void run(async () => {
                                    await client.updateNotificationEndpoint(ep.id, form, ep.hash);
                                    setEditingId(null);
                                  })
                                }
                              >
                                {t('integrations.form.save')}
                              </button>
                              <button
                                type="button"
                                className="btn-ghost small"
                                onClick={() => setEditingId(null)}
                              >
                                {t('integrations.form.cancel')}
                              </button>
                            </div>
                            {ep.pairing.state !== 'paired' && (
                              <p className="jobs-hint">{t('integrations.pairing.hint')}</p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
