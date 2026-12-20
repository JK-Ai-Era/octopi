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
 * - **schema default 只作提示不填充值**（placeholder/「默认：X」）：显示与提交
 *   不骗人——未设置就是未设置，不把默认值伪装成已设值（review M2）。
 * - **标签/说明解析链**：fieldCopy（i18n 文案）→ humanize 兜底；说明文案 →
 *   fieldCopy → schema description 兜底。字段语义文案不在此处手抄（设置页
 *   由 SectionCards 按段注入 i18n 文案，插件表单走 schema description）。
 */
import { useState, useEffect } from 'react';
import { useT } from '../i18n/react';

/** 脱敏占位：服务端投影用它表达「已设置，值不下发」；提交原样回传=保持现值 */
export const REDACTED = '[redacted]';

/** 字段文案覆写（调用方注入，如设置页 i18n；缺省走 humanize/schema 兜底） */
export interface SchemaFieldCopy {
  label?: string;
  description?: string;
}

export interface SchemaFormField {
  key: string;
  kind: 'string' | 'password' | 'number' | 'boolean' | 'enum' | 'stringArray' | 'json';
  /** 可读标签（fieldCopy.label ?? humanizeFieldKey(key)） */
  label: string;
  description?: string;
  enumValues?: unknown[];
  defaultValue?: unknown;
  /** json 字段空态占位：缺省模板（自身 default 或嵌套叶子默认拼出） */
  defaultTemplate?: unknown;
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

/**
 * 字段键 → 可读标签兜底：camelCase / snake_case / kebab-case 拆词，
 * 首字母大写（`maxEdge` → `Max Edge`，`dm_scope` → `Dm Scope`）。
 *
 * @param key - 字段键名
 * @returns 人类可读标签
 */
export function humanizeFieldKey(key: string): string {
  const words = key
    .replace(/[_\-.]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * 从 configSchema 抽取表单字段（平铺 properties；无 schema/非 object → 空 = 调用方降级 JSON 表单）。
 *
 * @param schema - JSON Schema（object 节点）
 * @param secretOptions - 敏感键清单（恒密码框）
 * @param fieldCopy - 文案覆写（可选；key → label/description）
 * @returns 表单字段列表
 */
export function schemaFormFields(
  schema: unknown,
  secretOptions: readonly string[] | undefined,
  fieldCopy?: Record<string, SchemaFieldCopy>,
): SchemaFormField[] {
  const s = schema as JsonSchemaLike | undefined;
  if (!s || s.type !== 'object' || !s.properties) return [];
  const secret = new Set(secretOptions ?? []);
  const fields: SchemaFormField[] = [];
  for (const [key, prop] of Object.entries(s.properties)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const copy = fieldCopy?.[key];
    const base = {
      key,
      label: copy?.label ?? humanizeFieldKey(key),
      description: copy?.description ?? prop.description,
      defaultValue: prop.default,
    };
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
      // 空框占位 = 缺省模板（嵌套叶子默认拼出）——对象字段的缺省形态在页面可见
      fields.push({ ...base, kind: 'json', defaultTemplate: defaultTemplateOf(prop) });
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

/**
 * 默认值 → 提示文本：对象/数组走紧凑 JSON（`String(obj)` 会渲染成
 * `[object Object]`，误导用户）；标量走字符串化。
 *
 * @param value - schema default 值
 * @returns 可显示的提示文本
 */
export function formatDefaultValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

/**
 * 对象字段的缺省模板：自身 default 优先；否则递归拼嵌套叶子的 default（全无 → undefined）。
 * JSON 编辑框空态占位用——对象字段的缺省形态在页面可见（大哥 2026-12-20「尽量拉出来」）。
 *
 * @param prop - JSON Schema 属性节点
 * @returns 缺省模板，或 undefined（无任何默认值）
 */
function defaultTemplateOf(prop: JsonSchemaLike): unknown {
  if (prop.default !== undefined) return prop.default;
  if (prop.type === 'object' && prop.properties) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(prop.properties)) {
      const t = defaultTemplateOf(v);
      if (t !== undefined) out[k] = t;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * 字段基线值 → 显示文本（与各控件的渲染一致；password 恒为空串——密钥永不渲染）。
 * 脏态的草稿文本比较用它做「基线侧」。
 */
export function renderFieldText(f: SchemaFormField, value: unknown): string {
  if (f.kind === 'password') return '';
  if (f.kind === 'json') return value === undefined ? '' : JSON.stringify(value, null, 2);
  if (f.kind === 'stringArray') return listToLines(value);
  return value === undefined || value === null ? '' : String(value);
}

/**
 * 键排序稳定序列化——值比较用：键序不同不算脏；`undefined` 叶子按缺席算
 * （清空=删除，与提交语义一致）。
 */
export function stableSerialize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      if (src[k] !== undefined) out[k] = sortDeep(src[k]);
    }
    return out;
  }
  return value;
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
  /** 脏态上报：所见（草稿文本 + 值）≠ baseline ——非法 JSON 中间态也算改了没存 */
  onDirtyChange?: (dirty: boolean) => void;
}

export function SchemaForm({
  fields,
  values,
  onChange,
  baseline,
  onInvalidDraftsChange,
  onDirtyChange,
}: SchemaFormProps): JSX.Element {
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
  // 脏态（大哥 2026-12-20）：所见 ≠ 基线。草稿按**文本**比较——JSON 半截/语法错
  // 的中间态值没落也要算「改了没存」；无草稿字段按值深比较（undefined 视为缺席）。
  const dirty = baseline
    ? fields.some((f) => {
        const draft = drafts[f.key];
        if (draft !== undefined) return draft !== renderFieldText(f, baseline[f.key]);
        return stableSerialize({ v: values[f.key] }) !== stableSerialize({ v: baseline[f.key] });
      })
    : false;
  useEffect(() => {
    onDirtyChange?.(dirty);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在脏态翻转时上报
  }, [dirty]);
  return (
    <div className="schema-form">
      {fields.map((f) => {
        const value = values[f.key];
        const isSet = value !== undefined;
        // 默认值提示（review M2：只提示不填值）；password 永不提示默认值
        const defaultHint =
          !isSet && f.defaultValue !== undefined && f.kind !== 'password' && f.kind !== 'json' ? (
            <small className="schema-field-default">
              {t('integrations.instance.form.schemaDefaultHint')}
              {formatDefaultValue(f.defaultValue)}
            </small>
          ) : null;
        return (
          <label key={f.key} className="schema-field">
            <span className="schema-field-label">{f.label}</span>
            {f.description ? <span className="schema-field-desc">{f.description}</span> : null}
            {f.kind === 'boolean' ? (
              <span className="schema-field-control">
                <input
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => onChange(f.key, e.target.checked)}
                />
                {defaultHint}
              </span>
            ) : f.kind === 'enum' ? (
              <>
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
                {defaultHint}
              </>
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
              <>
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
                {defaultHint}
              </>
            ) : f.kind === 'json' ? (
              <>
                <textarea
                  rows={4}
                  value={drafts[f.key] ?? (value === undefined ? '' : JSON.stringify(value, null, 2))}
                  placeholder={
                    f.defaultTemplate !== undefined
                      ? `${t('integrations.instance.form.schemaDefaultHint')}\n${JSON.stringify(f.defaultTemplate, null, 2)}`
                      : t('integrations.instance.form.schemaJsonPlaceholder')
                  }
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
                {defaultHint}
              </>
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
