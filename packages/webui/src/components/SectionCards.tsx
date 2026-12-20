/**
 * SectionCards — 设置页卡片规格（arch/settings-face.md §2「卡片三种规格」）。
 *
 * - `SectionCard`：统一卡外壳（标题 + 状态徽标 + 危险标 + 回执 + 文档链接），
 *   三种规格共用——门面统一感来自外壳语言，卡内空间按复杂度自适应。
 * - `SchemaSectionCard`：标准卡（通用段卡）——段注册表白名单段的
 *   「读 → SchemaForm 渲染 → 写回」闭环。字段定义以 Zod schema 为单一真相源
 *   （服务端 `getSectionJsonSchema` 现场生成），前端不手抄字段。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  OctopiClient,
  type ConfigApplyResultDto,
  type ConfigSectionViewDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { isSecretConfigKey } from '@octopi-agent/engine/config-admin/secret-keys.js';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { SchemaForm, schemaFormFields, type SchemaFieldCopy, type SchemaFormField } from './SchemaForm';
import { useT } from '../i18n/react';
import { tryT, type MessageKey } from '../i18n/core';

/** 保存回执文案键（hot / next-run / restart-required）——只在保存动作后显示 */
const APPLY_LABEL_KEYS: Record<ConfigApplyResultDto['applied'], MessageKey> = {
  hot: 'settingsFace.applyHot',
  'next-run': 'settingsFace.applyNextRun',
  'restart-required': 'settingsFace.applyRestart',
};

/**
 * 生效级徽标（卡标题旁）只描述「什么时候生效」，绝不冒充保存回执——
 * 「✓ 已保存」语义只属于保存动作后的回执（大哥 2026-12-20）。
 */
export const APPLY_BADGE_KEYS: Record<ConfigApplyResultDto['applied'], MessageKey> = {
  hot: 'settingsFace.badgeHot',
  'next-run': 'settingsFace.badgeNextRun',
  'restart-required': 'settingsFace.badgeRestart',
};

export interface SectionCardProps {
  /** 卡标题 */
  title: string;
  /** 状态徽标文本（如「● 运行中」） */
  badge?: string;
  /** 徽标色调 */
  badgeTone?: 'ok' | 'warn' | 'muted' | 'info';
  /** 危险卡（红线 + 危险标） */
  danger?: boolean;
  /** 能力文档链接 */
  docUrl?: string;
  /** 保存回执（生效级 + 提示） */
  receipt?: { applied: ConfigApplyResultDto['applied']; note?: string } | null;
  /** 脏态：有未保存修改——此时回执不显示（状态必须反映「改了没存」） */
  dirty?: boolean;
  /** 卡内错误 */
  error?: string | null;
  /** 写回告警（未知键等；不静默丢——评审 M3） */
  warnings?: string[];
  /** 页脚（保存按钮区） */
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/** 统一卡外壳（全宽复合卡与标准卡共用的门面语言） */
export function SectionCard({
  title,
  badge,
  badgeTone = 'muted',
  danger = false,
  docUrl,
  receipt,
  dirty = false,
  error,
  warnings,
  footer,
  children,
}: SectionCardProps): JSX.Element {
  const t = useT();
  return (
    <div
      className={danger ? 'panel settings-card settings-card-danger' : 'panel settings-card'}
      style={{ display: 'grid', gap: 10 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>{title}</h3>
        {badge ? (
          <span
            className={
              badgeTone === 'warn'
                ? 'ctx-badge badge-warn'
                : badgeTone === 'muted'
                  ? 'ctx-badge badge-idle'
                  : badgeTone === 'ok'
                    ? 'ctx-badge badge-included'
                    : 'ctx-badge badge-included'
            }
          >
            {badge}
          </span>
        ) : null}
        {danger ? <span className="ctx-badge badge-error">{t('settingsFace.dangerBadge')}</span> : null}
        {docUrl ? (
          <a className="small" href={docUrl} target="_blank" rel="noreferrer" style={{ marginLeft: 'auto' }}>
            {t('settingsFace.docLink')}
          </a>
        ) : null}
      </div>
      {children}
      {error ? <div className="small status-error">{error}</div> : null}
      {warnings && warnings.length > 0 ? (
        <div className="small status-warn">
          {t('settingsFace.writeWarnings')}
          {warnings.map((w) => (
            <div key={w}>· {w}</div>
          ))}
        </div>
      ) : null}
      {footer ? <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{footer}</div> : null}
      {dirty ? (
        // 状态随脏态走（大哥 2026-12-20）：改了没存绝不显示「已保存」
        <div className="small status-warn">● {t('settingsFace.unsavedChanges')}</div>
      ) : receipt ? (
        <div className="small status-ok">
          {t(APPLY_LABEL_KEYS[receipt.applied])}
          {receipt.note ? ` · ${receipt.note}` : ''}
        </div>
      ) : null}
    </div>
  );
}

/** 按段级 JSON Schema 抽表单字段（敏感键单源判据 → 密码框；i18n 文案注入标签/说明） */
export function sectionFormFields(
  schema: Record<string, unknown> | undefined,
  section?: string,
): SchemaFormField[] {
  const s = schema as { properties?: Record<string, unknown> } | undefined;
  const secretKeys = Object.keys(s?.properties ?? {}).filter(isSecretConfigKey);
  if (!section) return schemaFormFields(schema, secretKeys);
  // 标签/说明解析链：settingsFace.fields.<段>.<键>.label/.desc → humanize/schema 兜底
  const fieldCopy: Record<string, SchemaFieldCopy> = {};
  for (const key of Object.keys(s?.properties ?? {})) {
    const label = tryT(`settingsFace.fields.${section}.${key}.label`);
    const description = tryT(`settingsFace.fields.${section}.${key}.desc`);
    if (label !== undefined || description !== undefined) fieldCopy[key] = { label, description };
  }
  return schemaFormFields(schema, secretKeys, fieldCopy);
}

export interface SchemaSectionCardProps {
  /** octopi.json 顶层键（段注册表白名单） */
  section: string;
  /** 卡标题（调用方给 i18n 文案） */
  title: string;
  /** 覆盖徽标（缺省按生效级） */
  badge?: string;
  docUrl?: string;
}

/**
 * 标准卡：通用段读写闭环。
 *
 * 写回语义：`[redacted]` 占位叶子保持现值（服务端 resolveSectionEchoes）；
 * 校验失败盘上不变（fail-safe）；危险段保存前二次确认。
 */
export function SchemaSectionCard({ section, title, badge, docUrl }: SchemaSectionCardProps): JSX.Element {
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

  const [view, setView] = useState<ConfigSectionViewDto | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [baseline, setBaseline] = useState<Record<string, unknown>>({});
  const [invalidDrafts, setInvalidDrafts] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ applied: ConfigApplyResultDto['applied']; note?: string } | null>(null);
  const [formDirty, setFormDirty] = useState(false);
  // 保存成功后递增：SchemaForm 整体重挂载，草稿归零（否则保存后旧草稿仍报脏）
  const [formKey, setFormKey] = useState(0);

  const reload = useCallback(async () => {
    try {
      const v = await client.getConfigSection(section);
      if (!v) {
        setError(t('settingsFace.sectionMissing', { section }));
        return;
      }
      setView(v);
      const obj = v.value && typeof v.value === 'object' ? { ...(v.value as Record<string, unknown>) } : {};
      setValues(obj);
      setBaseline(obj);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, section, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = async (): Promise<void> => {
    if (!view) return;
    // 提交侧 fail-loud（评审 M4）：非法 JSON 草稿绝不静默提交旧值
    if (invalidDrafts.length > 0) {
      setError(t('settingsFace.invalidJsonDraft', { keys: invalidDrafts.join(', ') }));
      return;
    }
    if (view.spec.risk === 'danger') {
      const ok = window.confirm(t('settingsFace.dangerConfirm', { section }));
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setReceipt(null);
    setWarnings([]);
    try {
      const scalar = view.value !== null && typeof view.value !== 'object';
      const result = await client.updateConfigSection(section, scalar ? values.__scalar : values, view.hash);
      setReceipt({
        applied: result.applied,
        note: result.applied === 'restart-required' ? t('settingsFace.restartHint') : undefined,
      });
      // 未知键等告警不静默丢（评审 M3）：显示在卡内
      setWarnings(result.warnings ?? []);
      await reload();
      // 草稿归零：保存后所见=盘上值，脏态必须回到「已保存」
      setFormKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const fields = sectionFormFields(view?.schema, section);
  const applyBadge = view ? t(APPLY_BADGE_KEYS[view.spec.apply]) : undefined;
  // 标量段（toolIsolation/language 等 enum 或标量值）：直接控件而非对象表单（评审 M1）
  const scalarSchema = view?.schema && view.schema.type !== 'object' ? view.schema : null;
  // 标量段显示值跟草稿走（只读 view.value 会让控件改完即弹回旧值）
  const scalarValue = scalarSchema ? ('__scalar' in values ? values.__scalar : (view?.value ?? null)) : null;
  // 脏态：对象段由 SchemaForm 按「所见 ≠ 基线」上报（草稿文本级，含非法 JSON 中间态）；
  // 标量段按草稿值比较。状态区据此在「未保存修改 / 已保存」间切换
  const dirty = scalarSchema
    ? '__scalar' in values && !Object.is(values.__scalar, view?.value ?? null)
    : formDirty;

  return (
    <SectionCard
      title={title}
      badge={badge ?? applyBadge}
      badgeTone={view?.spec.apply === 'restart-required' ? 'warn' : 'muted'}
      danger={view?.spec.risk === 'danger'}
      docUrl={docUrl}
      receipt={receipt}
      dirty={dirty}
      error={error}
      warnings={warnings}
      footer={
        view?.spec.ui === 'readonly' ? (
          <span className="small muted">{t('settingsFace.readonlySectionHint')}</span>
        ) : (
          <>
            <button className="btn-primary small" disabled={busy || !view} onClick={() => void save()}>
              {busy ? t('settingsFace.saving') : t('settingsFace.save')}
            </button>
            <span className="small muted">{t('settingsFace.optimisticLockHint')}</span>
          </>
        )
      }
    >
      {scalarSchema ? (
        <ScalarSectionField
          schema={scalarSchema}
          value={scalarValue}
          onChange={(v) => setValues({ __scalar: v })}
        />
      ) : view ? (
        <SchemaForm
          key={formKey}
          fields={fields}
          values={values}
          baseline={baseline}
          onInvalidDraftsChange={setInvalidDrafts}
          onDirtyChange={setFormDirty}
          onChange={(key, value) => setValues((prev) => ({ ...prev, [key]: value }))}
        />
      ) : null}
    </SectionCard>
  );
}

/** 标量段控件（enum → 下拉；其余 → 文本/数字输入）——toolIsolation 等 enum 段可写（评审 M1） */
function ScalarSectionField({
  schema,
  value,
  onChange,
}: {
  schema: Record<string, unknown>;
  value: unknown;
  onChange: (v: unknown) => void;
}): JSX.Element {
  const enumValues = Array.isArray(schema.enum) ? (schema.enum as unknown[]).map(String) : null;
  if (enumValues) {
    return (
      <select value={value === null || value === undefined ? '' : String(value)} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {enumValues.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      type={schema.type === 'number' || schema.type === 'integer' ? 'number' : 'text'}
      value={value === null || value === undefined ? '' : String(value)}
      onChange={(e) =>
        onChange(schema.type === 'number' || schema.type === 'integer' ? (e.target.value === '' ? undefined : Number(e.target.value)) : e.target.value)
      }
    />
  );
}
