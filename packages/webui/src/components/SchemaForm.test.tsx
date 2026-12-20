// @vitest-environment jsdom
/**
 * SchemaForm — manifest configSchema 驱动的通用配置表单
 * （arch/plugins-distribution.md §3 schema 三消费①）。
 *
 * 覆盖：字段抽取（类型→控件、enum、secretOptions→密码框）、行列表编解码、
 * 渲染控件与取值、嵌套对象 JSON 兜底、无 schema 降级（空字段=调用方走 JSON）。
 */
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SchemaForm, schemaFormFields, humanizeFieldKey, linesToList, listToLines } from './SchemaForm';

vi.mock('../i18n/react', () => ({
  useT: () => (key: string) => key,
}));

describe('humanizeFieldKey / 文案解析链', () => {
  it('camelCase/snake_case/kebab-case 拆词首字母大写', () => {
    expect(humanizeFieldKey('maxEdge')).toBe('Max Edge');
    expect(humanizeFieldKey('dm_scope')).toBe('Dm scope');
    expect(humanizeFieldKey('hitl-webhook')).toBe('Hitl webhook');
    expect(humanizeFieldKey('port')).toBe('Port');
    expect(humanizeFieldKey('llmModel')).toBe('Llm Model');
  });

  it('fieldCopy 覆写 label/description；无覆写走 humanize + schema description 兜底', () => {
    const schema = {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'SMTP host' },
        maxEdge: { type: 'integer' },
      },
    };
    const fields = schemaFormFields(schema, [], {
      host: { label: '服务器地址', description: 'SMTP 服务器' },
    });
    const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
    expect(byKey.host.label).toBe('服务器地址');
    expect(byKey.host.description).toBe('SMTP 服务器');
    expect(byKey.maxEdge.label).toBe('Max Edge');
    expect(byKey.maxEdge.description).toBeUndefined();
  });

  it('渲染标签用 label 而非键名；说明显示为副文案', () => {
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields(
          { type: 'object', properties: { host: { type: 'string', description: 'SMTP host' } } },
          [],
          { host: { label: '服务器地址', description: 'SMTP 服务器' } },
        )}
        values={{}}
        onChange={() => {}}
      />,
    );
    expect(container.textContent).toContain('服务器地址');
    expect(container.textContent).not.toContain('host');
    expect(container.textContent).toContain('SMTP 服务器');
  });

  it('enum 未设显示默认小字提示；json 对象默认走占位模板（绝不 [object Object]）', () => {
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields(
          {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
              nested: { type: 'object', default: { allowPublic: false } },
            },
          },
          [],
        )}
        values={{}}
        onChange={() => {}}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('integrations.instance.form.schemaDefaultHint');
    expect(text).toContain('a');
    // 对象默认值 → JSON 编辑框占位模板（String(obj) 会渲染 [object Object] 误导用户）
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.placeholder).toContain('"allowPublic": false');
    expect(text).not.toContain('[object Object]');
    // 提示≠填值：select 仍停在「未设」项
    const select = container.querySelector('select') as HTMLSelectElement;
    expect(select.value).toBe('');
  });
});

describe('schemaFormFields', () => {
  it('平铺标量→控件映射；enum 优先；secretOptions→password', () => {
    const schema = {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'SMTP host' },
        port: { type: 'integer', default: 587 },
        secure: { type: 'boolean' },
        mode: { type: 'string', enum: ['plain', 'login'] },
        password: { type: 'string' },
        topics: { type: 'array', items: { type: 'string' } },
        nested: { type: 'object' },
      },
    };
    const fields = schemaFormFields(schema, ['password']);
    const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
    expect(byKey.host.kind).toBe('string');
    expect(byKey.host.description).toBe('SMTP host');
    expect(byKey.port.kind).toBe('number');
    expect(byKey.port.defaultValue).toBe(587);
    expect(byKey.secure.kind).toBe('boolean');
    expect(byKey.mode.kind).toBe('enum');
    expect(byKey.mode.enumValues).toEqual(['plain', 'login']);
    expect(byKey.password.kind).toBe('password');
    expect(byKey.topics.kind).toBe('stringArray');
    expect(byKey.nested.kind).toBe('json');
  });

  it('无 schema / 非 object / 无 properties → 空字段（调用方降级 JSON 表单）', () => {
    expect(schemaFormFields(undefined, [])).toEqual([]);
    expect(schemaFormFields({ type: 'object' }, [])).toEqual([]);
    expect(schemaFormFields({ type: 'string' }, [])).toEqual([]);
    expect(schemaFormFields({ properties: { a: { type: 'string' } } }, [])).toEqual([]);
  });
});

describe('linesToList / listToLines', () => {
  it('行列表 ⇄ 数组：容空行与首尾空白；非数组→空串', () => {
    expect(linesToList('a\n  b  \n\nc\n')).toEqual(['a', 'b', 'c']);
    expect(listToLines(['a', 'b'])).toBe('a\nb');
    expect(listToLines(undefined)).toBe('');
    expect(listToLines('not-a-list')).toBe('');
  });
});

describe('SchemaForm 渲染', () => {
  const fields = schemaFormFields(
    {
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer', default: 587 },
        secure: { type: 'boolean' },
        mode: { type: 'string', enum: ['plain', 'login'] },
        password: { type: 'string' },
        topics: { type: 'array', items: { type: 'string' } },
      },
    },
    ['password'],
  );

  it('渲染控件取值并 onChange 回传（含 enum/boolean/行列表）', () => {
    const onChange = vi.fn();
    const { container, getByDisplayValue } = render(
      <SchemaForm
        fields={fields}
        values={{ host: 'smtp.ex.com', topics: ['t1', 't2'] }}
        onChange={onChange}
      />,
    );
    // string 显示现值
    fireEvent.change(getByDisplayValue('smtp.ex.com'), { target: { value: 'smtp2.ex.com' } });
    expect(onChange).toHaveBeenCalledWith('host', 'smtp2.ex.com');
    // number 未设：显示空值 + 默认值 placeholder（review M2：显示≠提交，不伪装已设值）
    const portInput = container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(portInput.value).toBe('');
    expect(portInput.placeholder).toBe('587');
    fireEvent.change(portInput, { target: { value: '465' } });
    expect(onChange).toHaveBeenCalledWith('port', 465);
    // secretOptions 键渲染密码框
    const pwd = container.querySelector('input[type="password"]');
    expect(pwd).toBeTruthy();
    // stringArray 渲染行列表（getByDisplayValue 对 textarea 多行值按行拆分，走 DOM 查询）
    const topicsArea = Array.from(container.querySelectorAll('textarea')).find(
      (el) => el.value === 't1\nt2',
    );
    expect(topicsArea).toBeTruthy();
    fireEvent.change(topicsArea!, { target: { value: 't3' } });
    expect(onChange).toHaveBeenCalledWith('topics', ['t3']);
    // enum 渲染 select
    const select = container.querySelector('select');
    expect(select).toBeTruthy();
    fireEvent.change(select!, { target: { value: 'login' } });
    expect(onChange).toHaveBeenCalledWith('mode', 'login');
    // boolean 渲染 checkbox
    const checkbox = container.querySelector('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox!);
    expect(onChange).toHaveBeenCalledWith('secure', true);
  });

  it('嵌套对象→JSON 子编辑框：合法 JSON 回传对象，非法不落值（不做假成功）', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields(
          { type: 'object', properties: { nested: { type: 'object' } } },
          [],
        )}
        values={{}}
        onChange={onChange}
      />,
    );
    const textarea = container.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: '{"a":1}' } });
    expect(onChange).toHaveBeenCalledWith('nested', { a: 1 });
    onChange.mockClear();
    fireEvent.change(textarea, { target: { value: '{bad json' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('H1：密码框永不回显现值（含占位/明文）；输入新值才回传，清空=无 baseline 保持现值', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SchemaForm
        fields={fields}
        values={{ password: 'super-secret', host: 'h' }}
        onChange={onChange}
      />,
    );
    const pwd = container.querySelector('input[type="password"]') as HTMLInputElement;
    // 明文现值绝不进 DOM（review H1：密码框只是 UI 遮挡，明文不离开服务端）
    expect(pwd.value).toBe('');
    expect(container.innerHTML).not.toContain('super-secret');
    // 输入新值才替换
    fireEvent.change(pwd, { target: { value: 'new-pass' } });
    expect(onChange).toHaveBeenCalledWith('password', 'new-pass');
    // 无 baseline：清空输入 = 保持现值（不回传 undefined，不丢键；review H1）
    onChange.mockClear();
    fireEvent.change(pwd, { target: { value: '' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('M4：有 baseline 时清空=回退基线值（不把草稿输入当现值提交）', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SchemaForm
        fields={fields}
        values={{ password: '[redacted]', host: 'h' }}
        baseline={{ password: '[redacted]', host: 'h' }}
        onChange={onChange}
      />,
    );
    const pwd = container.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.change(pwd, { target: { value: 'typed-then-cleared' } });
    expect(onChange).toHaveBeenLastCalledWith('password', 'typed-then-cleared');
    onChange.mockClear();
    fireEvent.change(pwd, { target: { value: '' } });
    // 回退基线（保持现值的占位），而不是保留草稿输入
    expect(onChange).toHaveBeenCalledWith('password', '[redacted]');
  });

  it('H2：行列表可增量输入换行（草稿态不回弹，末尾换行不被吞）', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SchemaForm fields={fields} values={{ topics: ['t1'] }} onChange={onChange} />,
    );
    const area = container.querySelector('textarea') as HTMLTextAreaElement;
    // 输入「t1\n」——末尾换行保留（旧实现过滤空行后回弹，无法输入第二行）
    fireEvent.change(area, { target: { value: 't1\n' } });
    expect(area.value).toBe('t1\n');
    expect(onChange).toHaveBeenCalledWith('topics', ['t1']);
    onChange.mockClear();
    fireEvent.change(area, { target: { value: 't1\nt2' } });
    expect(area.value).toBe('t1\nt2');
    expect(onChange).toHaveBeenCalledWith('topics', ['t1', 't2']);
  });

  it('H3：JSON 子编辑框增量输入中间态保留在草稿（不回弹旧值丢字）', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields({ type: 'object', properties: { nested: { type: 'object' } } }, [])}
        values={{ nested: { a: 1 } }}
        onChange={onChange}
      />,
    );
    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe(JSON.stringify({ a: 1 }, null, 2));
    // 逐字输入中间态（不完整 JSON）：显示保留用户输入，不回弹旧值
    fireEvent.change(textarea, { target: { value: '{"a":1,"b"' } });
    expect(textarea.value).toBe('{"a":1,"b"');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('onDirtyChange 脏态上报（草稿文本级，含非法 JSON 中间态）', () => {
  const dirtySchema = { type: 'object', properties: { cfg: { type: 'object' } } };

  it('非法 JSON 中间态即报脏（值未落也算改了没存）；改回规范基线文本归净', () => {
    const states: boolean[] = [];
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields(dirtySchema, [])}
        values={{ cfg: { x: 1 } }}
        baseline={{ cfg: { x: 1 } }}
        onChange={() => {}}
        onDirtyChange={(d) => states.push(d)}
      />,
    );
    const textarea = container.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: '{"x": 2' } });
    expect(states[states.length - 1]).toBe(true);
    fireEvent.change(textarea, { target: { value: '{"x": 2}' } });
    expect(states[states.length - 1]).toBe(true);
    // 基线渲染 = JSON.stringify(v, null, 2)——文本与其一致才算归净
    fireEvent.change(textarea, { target: { value: JSON.stringify({ x: 1 }, null, 2) } });
    expect(states[states.length - 1]).toBe(false);
  });

  it('enum 改值报脏（无草稿字段按值比较；值经父级回流后翻转）', () => {
    const states: boolean[] = [];
    const props = {
      fields: schemaFormFields({ type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } }, []),
      baseline: { mode: 'a' },
      onChange: () => {},
      onDirtyChange: (d: boolean) => states.push(d),
    };
    const { rerender } = render(<SchemaForm {...props} values={{ mode: 'a' }} />);
    expect(states[states.length - 1]).toBe(false);
    // 受控语义：父级把新值回流进 values 后脏态翻转（与 SchemaSectionCard 的 onChange 一致）
    rerender(<SchemaForm {...props} values={{ mode: 'b' }} />);
    expect(states[states.length - 1]).toBe(true);
  });
});

describe('json 缺省模板占位', () => {
  it('空框占位 = 嵌套叶子默认拼出的模板；无默认叶子不进模板', () => {
    const { container } = render(
      <SchemaForm
        fields={schemaFormFields(
          {
            type: 'object',
            properties: {
              svc: {
                type: 'object',
                properties: {
                  manageLocal: { type: 'boolean', default: true },
                  port: { type: 'integer', default: 18280 },
                  baseUrl: { type: 'string' },
                },
              },
            },
          },
          [],
        )}
        values={{}}
        onChange={() => {}}
      />,
    );
    const ta = container.querySelector('textarea')!;
    expect(ta.placeholder).toContain('schemaDefaultHint');
    expect(ta.placeholder).toContain('"port": 18280');
    expect(ta.placeholder).toContain('"manageLocal": true');
    expect(ta.placeholder).not.toContain('baseUrl');
  });
});
