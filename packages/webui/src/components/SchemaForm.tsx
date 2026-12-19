/**
 * SchemaForm — manifest configSchema 驱动的通用配置表单
 * （arch/plugins-distribution.md §3：部署插件标准配置面）。
 *
 * 渲染器是产品代码，schema 只是数据——部署插件永不向前端注入代码（红线）。
 * 支持平铺标量（string/number/integer/boolean/enum）与 string[]（多行列表）；
 * 嵌套对象降级为 JSON 子编辑框（「高级」语义），无 properties 的节点同样 JSON 兜底。
 *
 * 交互契约：
 * - **多行/JSON 字段用本地草稿态**（drafts）：textarea 显示用户原始输入，不回弹
 *   规范化结果——否则末尾换行被吞、无法输入第二行（review H2/H3）。
 * - **secretOptions 声明的键恒渲染密码框**（优先于类型分派，review L1），且
 *   **不回显明文**：现值用 `'[redacted]'` 占位表达（review H1——密码框只是 UI
 *   遮挡，明文不该离开服务端）。显示为空框 + 「留空保持」；输入新值才替换。
 * - **schema default 只作提示不填充值**（placeholder「默认：X」）：显示与提交
 *   不骗人——未设置就是未设置，不把默认值伪装成已设值（review M2）。
 */
import { useState, useEffect } from 'react';
import { useT } from '../i18n/react';

/** 脱敏占位：服务端投影用它表达「已设置，值不下发」；提交原样回传=保持现值 */
export const REDACTED = '[redacted]';

export interface SchemaFormField {
  key: string;
  kind: 'string' | 'password' | 'number' | 'boolean' | 'enum' | 'stringArray' | 'json';
  description?: string;
  enumValues?: unknown[];
  defaultValue?: unknown;
}

interface JsonSchemaLike {
  type?: string;
  properties?: Record<string, JsonSchemaLike>;
  items?: JsonSchemaLike;
  enum?: unknown[];
  default?: unknown;
  description?: string;
  [k: string]: unknown;
}

/** 从 configSchema 抽取表单字段（平铺 properties；无 schema/非 object → 空 = 调用方降级 JSON 表单） */
export function schemaFormFields(
  schema: unknown,
  secretOptions: readonly string[] | undefined,
): SchemaFormField[] {
  const s = schema as JsonSchemaLike | undefined;
  if (!s || s.type !== 'object' || !s.properties) return [];
  const secret = new Set(secretOptions ?? []);
  const fields: SchemaFormField[] = [];
  for (const [key, prop] of Object.entries(s.properties)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const base = { key, description: prop.description, defaultValue: prop.default };
    // secretOptions 优先于类型分派：敏感键恒密码框（review L1）
    if (secret.has(key)) {
      fields.push({ ...base, kind: 'password' });
    } else if (prop.enum && prop.enum.length > 0) {
      fields.push({ ...base, kind: 'enum', enumValues: prop.enum });
    } else if (prop.type === 'boolean') {
      fields.push({ ...base, kind: 'boolean' });
    } else if (prop.type === 'number' || prop.type === 'integer') {
      fields.push({ ...base, kind: 'number' });
    } else if (prop.type === 'array') {
      // 对象数组不是行文本——降级 JSON 编辑（String(obj) 会毁数据，评审 M4）
      const items = prop.items as { type?: string } | undefined;
      fields.push({ ...base, kind: items && items.type === 'object' ? 'json' : 'stringArray' });
    } else if (prop.type === 'object') {
      fields.push({ ...base, kind: 'json' });
    } else {
      fields.push({ ...base, kind: 'string' });
    }
  }
  return fields;
}

/** string[] ⇄ 多行文本（每行一项；容空行/首尾空白——解析侧用，不进显示回路） */
export function linesToList(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

export function listToLines(list: unknown): string {
  return Array.isArray(list) ? list.map((v) => String(v)).join('\n') : '';
}

interface SchemaFormProps {
  fields: SchemaFormField[];
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  /** 密钥「保持现值」的基线：输入后清空 = 回退基线值（而非保留草稿输入），评审 M4 */
  baseline?: Record<string, unknown>;
  /** JSON 草稿合法性上报：调用方保存前必须拒绝仍有非法草稿的提交（提交侧 fail-loud） */
  onInvalidDraftsChange?: (invalidKeys: string[]) => void;
}

export function SchemaForm({ fields, values, onChange, baseline, onInvalidDraftsChange }: SchemaFormProps): JSX.Element {
  const t = useT();
  // 多行/JSON 字段的本地草稿（用户原始输入）；缺省 = 从 values 派生显示
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const invalidKeys = Object.keys(drafts).filter((k) => {
    const f = fields.find((x) => x.key === k);
    if (f?.kind !== 'json') return false;
    const text = drafts[k];
    if (text === undefined || text.trim() === '') return false;
    try {
      JSON.parse(text);
      return false;
    } catch {
      return true;
    }
  });
  useEffect(() => {
    onInvalidDraftsChange?.(invalidKeys);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在非法键集合变化时上报
  }, [invalidKeys.join(',')]);
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {fields.map((f) => {
        const value = values[f.key];
        const isSet = value !== undefined;
        return (
          <label key={f.key}>
            {f.key}
            {f.description ? <span className="integration-item-sub"> {f.description}</span> : null}
            {f.kind === 'boolean' ? (
              <>
                <input
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => onChange(f.key, e.target.checked)}
                />
                {!isSet && f.defaultValue !== undefined ? (
                  <small className="integration-item-sub">
                    {' '}
                    {t('integrations.instance.form.schemaDefaultHint')}
                    {String(f.defaultValue)}
                  </small>
                ) : null}
              </>
            ) : f.kind === 'enum' ? (
              <select
                value={value === undefined ? '' : String(value)}
                onChange={(e) => {
                  const picked = f.enumValues?.find((v) => String(v) === e.target.value);
                  onChange(f.key, picked);
                }}
              >
                <option value="">{t('integrations.instance.form.schemaUnset')}</option>
                {(f.enumValues ?? []).map((v) => (
                  <option key={String(v)} value={String(v)}>
                    {String(v)}
                  </option>
                ))}
              </select>
            ) : f.kind === 'number' ? (
              <input
                type="number"
                value={value === undefined || value === null ? '' : String(value)}
                placeholder={
                  !isSet && f.defaultValue !== undefined ? String(f.defaultValue) : undefined
                }
                onChange={(e) => onChange(f.key, e.target.value === '' ? undefined : Number(e.target.value))}
              />
            ) : f.kind === 'stringArray' ? (
              <textarea
                rows={3}
                value={drafts[f.key] ?? listToLines(value)}
                placeholder={t('integrations.instance.form.schemaLinesPlaceholder')}
                onChange={(e) => {
                  const text = e.target.value;
                  // 草稿只进不回弹：显示永远是用户敲的原文（换行不被吞，review H2）
                  setDrafts((prev) => ({ ...prev, [f.key]: text }));
                  onChange(f.key, linesToList(text));
                }}
              />
            ) : f.kind === 'json' ? (
              <textarea
                rows={4}
                value={drafts[f.key] ?? (value === undefined ? '' : JSON.stringify(value, null, 2))}
                onChange={(e) => {
                  const text = e.target.value;
                  setDrafts((prev) => ({ ...prev, [f.key]: text }));
                  try {
                    // 中间态（不完整 JSON）不落值但草稿保留——输入过程不丢字（review H3）
                    onChange(f.key, text.trim() === '' ? undefined : JSON.parse(text));
                  } catch {
                    // 非法 JSON 保持草稿等修正；提交侧 fail-loud
                  }
                }}
              />
            ) : f.kind === 'password' ? (
              <input
                type="password"
                // 永不回显现值（明文不该在 DOM/HTTP 响应里，review H1）：
                // 显示=用户新输入的草稿；空框=留空保持（values[key] 原样保留提交）
                value={drafts[f.key] ?? ''}
                placeholder={isSet ? t('integrations.instance.form.schemaSecretKeep') : undefined}
                onChange={(e) => {
                  const text = e.target.value;
                  setDrafts((prev) => ({ ...prev, [f.key]: text }));
                  // 非空=新值替换；空=回退 baseline 现值（评审 M4：绝不把「输入又清空」
                  // 的草稿当现值提交）；无 baseline 的旧用法保持 review H1 语义：空=不改
                  if (text !== '') onChange(f.key, text);
                  else if (baseline) onChange(f.key, baseline[f.key]);
                }}
              />
            ) : (
              <input
                type="text"
                value={value === undefined || value === null ? '' : String(value)}
                placeholder={
                  !isSet && f.defaultValue !== undefined ? String(f.defaultValue) : undefined
                }
                onChange={(e) => onChange(f.key, e.target.value === '' ? undefined : e.target.value)}
              />
            )}
          </label>
        );
      })}
    </div>
  );
}
