/**
 * 模型目录管理（arch/enterprise-platform.md §6 E1，平台治理面）：
 * offering 增改停（停用 = enabled false，无删除——审计锚留存）。
 * 全操作平台 admin 闸（fork 2a：平台管供给）；租户/用户面序列化随 E2。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RegistryOfferingDto } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { errorMessage, isForbiddenError, makeRegistryClient } from './registry-admin';
import { RegistryIdentityGate } from './RegistryIdentityGate';

interface CatalogState {
  loading: boolean;
  error: string;
  forbidden: boolean;
  offerings: RegistryOfferingDto[];
  /** L1 供给清单（models.providers）：offering 的 providerRef/modelId 必须命中它 */
  suppliers: SupplierOption[];
  /** L1 配置读取失败（降级显式回执，不静默） */
  suppliersError: string;
}

/** 下拉用的 L1 provider/model 项 */
interface SupplierOption {
  name: string;
  models: Array<{ id: string; label: string }>;
}

export function ModelCatalogPanel(): JSX.Element {
  const t = useT();
  return (
    <RegistryIdentityGate title={t('modelCatalog.title')}>
      <ModelCatalogPanelBody />
    </RegistryIdentityGate>
  );
}

function ModelCatalogPanelBody(): JSX.Element {
  const t = useT();
  const client = useMemo(makeRegistryClient, []);
  const [state, setState] = useState<CatalogState>({
    loading: true,
    error: '',
    forbidden: false,
    offerings: [],
    suppliers: [],
    suppliersError: '',
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  // 新建表单
  const [newName, setNewName] = useState('');
  const [newProviderRef, setNewProviderRef] = useState('');
  const [newModelId, setNewModelId] = useState('');
  // 行内编辑（displayName）
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '', forbidden: false }));
    try {
      const offerings = await client.registryListOfferings();
      // L1 供给清单（models.providers）：下拉来源与写入端校验同一单源（flattenModels）
      let suppliers: SupplierOption[] = [];
      let suppliersError = '';
      try {
        const modelsView = await client.getConfigModels();
        suppliers = modelsView.providers.map((p) => {
          const seen = new Set<string>();
          const models: Array<{ id: string; label: string }> = [];
          for (const m of p.models as Array<Record<string, unknown>>) {
            const id = String(m.id ?? '');
            if (!id || seen.has(id)) continue; // 同一 provider 重复 id 去重（schema 未强制唯一）
            seen.add(id);
            models.push({ id, label: String(m.name ?? id) });
          }
          return { name: p.name, models };
        });
      } catch (err) {
        suppliersError = t('modelCatalog.suppliersLoadFailed', { error: errorMessage(err) });
      }
      setState({ loading: false, error: '', forbidden: false, offerings, suppliers, suppliersError });
      // F14：L1 刷新后旧选择可能失效（provider/model 被删改）——清空失效选择
      setNewProviderRef((prev) => (prev === '' || suppliers.some((p) => p.name === prev) ? prev : ''));
      setNewModelId((prev) =>
        prev === '' || suppliers.some((p) => p.models.some((m) => m.id === prev)) ? prev : '',
      );
    } catch (err) {
      // offerings 拉取失败：清空 suppliers（不留陈旧下拉），显式错误文案
      setState((s) => ({
        ...s,
        loading: false,
        forbidden: isForbiddenError(err),
        suppliers: [],
        suppliersError: '',
        error: isForbiddenError(err) ? '' : t('modelCatalog.loadFailed', { error: errorMessage(err) }),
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
        // 降级回执纪律：动作失败必须显式保留，不许静默；forbidden 转专属文案（同族面板对称性）
        setActionError(
          isForbiddenError(err)
            ? t('modelCatalog.forbidden')
            : t('modelCatalog.actionFailed', { error: errorMessage(err) }),
        );
      } finally {
        setBusy(false);
      }
    },
    [load, t],
  );

  const fmtDate = (ts: number): string => new Date(ts).toLocaleString();

  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{t('modelCatalog.title')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('modelCatalog.titleDesc')}
      </p>

      {!state.forbidden && (
        <div style={{ display: 'grid', gap: 8 }}>
          <strong className="small">{t('modelCatalog.newTitle')}</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <input
              aria-label={t('modelCatalog.newName')}
              placeholder={t('modelCatalog.newName')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <select
              aria-label={t('modelCatalog.newProviderRef')}
              value={newProviderRef}
              onChange={(e) => {
                setNewProviderRef(e.target.value);
                setNewModelId('');
              }}
            >
              <option value="">{t('modelCatalog.selectProvider')}</option>
              {state.suppliers.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
            <select
              aria-label={t('modelCatalog.newModelId')}
              value={newModelId}
              disabled={!newProviderRef}
              onChange={(e) => setNewModelId(e.target.value)}
            >
              <option value="">{t('modelCatalog.selectModel')}</option>
              {(state.suppliers.find((p) => p.name === newProviderRef)?.models ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label === m.id ? m.id : `${m.label} (${m.id})`}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={
                busy ||
                !newName ||
                !newProviderRef ||
                !newModelId ||
                !state.suppliers.some((p) => p.name === newProviderRef && p.models.some((m) => m.id === newModelId))
              }
              onClick={() =>
                void runAction(async () => {
                  await client.registryCreateOffering({
                    displayName: newName,
                    providerRef: newProviderRef,
                    modelId: newModelId,
                  });
                  setNewName('');
                  setNewProviderRef('');
                  setNewModelId('');
                })
              }
            >
              {t('modelCatalog.newSubmit')}
            </button>
          </div>
          {state.suppliersError && (
            <div className="small" style={{ color: 'var(--danger, #c0392b)' }}>
              {state.suppliersError}
            </div>
          )}
          {!state.suppliersError && state.suppliers.length === 0 && (
            <div className="small muted">{t('modelCatalog.suppliersEmpty')}</div>
          )}
        </div>
      )}

      {state.loading && <div className="small muted">{t('modelCatalog.loading')}</div>}
      {!state.loading && state.forbidden && (
        <div className="small" style={{ color: 'var(--danger, #c0392b)' }}>
          {t('modelCatalog.forbidden')}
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

      {!state.loading && !state.error && !state.forbidden && state.offerings.length === 0 && (
        <div className="small muted">{t('modelCatalog.empty')}</div>
      )}

      <div style={{ display: 'grid', gap: 8 }}>
        {state.offerings.map((o) => (
          <div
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
            {editingId === o.offeringId ? (
              <>
                <input
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  aria-label={t('modelCatalog.newName')}
                />
                <button
                  type="button"
                  disabled={busy || !editName}
                  onClick={() =>
                    void runAction(async () => {
                      await client.registryUpdateOffering(o.offeringId, { displayName: editName });
                      setEditingId(null);
                    })
                  }
                >
                  {t('modelCatalog.save')}
                </button>
                <button type="button" disabled={busy} onClick={() => setEditingId(null)}>
                  {t('modelCatalog.cancel')}
                </button>
              </>
            ) : (
              <>
                <strong>{o.displayName}</strong>
                <code className="small">
                  {o.providerRef}/{o.modelId}
                </code>
                <span
                  className="small"
                  style={{ color: o.enabled ? 'var(--ok, #2e7d32)' : 'var(--muted, #888)' }}
                >
                  {o.enabled ? t('modelCatalog.enabled') : t('modelCatalog.disabled')}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditingId(o.offeringId);
                    setEditName(o.displayName);
                  }}
                >
                  {t('modelCatalog.edit')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runAction(() =>
                      client.registryUpdateOffering(o.offeringId, { enabled: !o.enabled }),
                    )
                  }
                >
                  {o.enabled ? t('modelCatalog.disable') : t('modelCatalog.enable')}
                </button>
                <span className="small muted">{fmtDate(o.updatedAt)}</span>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
