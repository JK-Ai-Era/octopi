// @vitest-environment jsdom
/**
 * SettingsSearchBox — 回归锚：搜索框不得被浏览器密码管理器灌成默认值（真机曾渲染成
 * value="admin"）。代码侧防线：默认 readOnly（密码管理器不填只读字段），聚焦才可编辑，
 * 受控 value 为唯一真相。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { SettingsSearchBox } from './SettingsSearchBox';

function Harness(): JSX.Element {
  const [q, setQ] = useState('');
  return (
    <SettingsSearchBox value={q} onChange={setQ} placeholder="搜索设置" clearLabel="清除搜索" />
  );
}

describe('SettingsSearchBox', () => {
  it('未聚焦时只读（密码管理器不填只读字段）且为空值，不是 admin 这类默认值', () => {
    const { container } = render(<Harness />);
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute('autocomplete')).toBe('off');
  });

  it('聚焦后放开编辑，输入可回写受控值；失焦收回只读', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SettingsSearchBox value="" onChange={onChange} placeholder="搜索设置" clearLabel="清除搜索" />,
    );
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    fireEvent.focus(input);
    expect(input.readOnly).toBe(false);
    fireEvent.change(input, { target: { value: '模型' } });
    expect(onChange).toHaveBeenCalledWith('模型');
    fireEvent.blur(input);
    expect(input.readOnly).toBe(true);
  });

  it('有值时显示清除按钮，点击回写空串', () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <SettingsSearchBox value="模型" onChange={onChange} placeholder="搜索设置" clearLabel="清除搜索" />,
    );
    fireEvent.click(getByRole('button', { name: '清除搜索' }));
    expect(onChange).toHaveBeenCalledWith('');
  });
});
