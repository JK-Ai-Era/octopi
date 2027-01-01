/**
 * SettingsSearchBox — 设置页左导航的搜索过滤框（受控）。
 *
 * 为什么默认 `readOnly`：浏览器密码管理器在页面存在 password 字段时，会把同源
 * 已保存的用户名灌进它误判为「用户名字段」的最近文本框——设置页「个人账户」
 * 子页有改密表单，登录名是 admin，于是搜索框被写成
 * `<input type="search" value="admin">`（真机复现）。`autoComplete="off"` 对
 * 密码管理器不生效；密码管理器**不填 `readOnly` 字段**，故本框默认只读，聚焦
 * （点击 / Tab）才放开编辑，失焦收回只读。受控 `value` 仍是唯一真相。
 */

import { useEffect, useRef, useState, type JSX } from 'react';
import { NavIcon } from './SettingsNavIcons';

export interface SettingsSearchBoxProps {
  /** 受控值（唯一真相；空串 = 未搜索） */
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  /** 清除按钮的无障碍标签 */
  clearLabel: string;
}

export function SettingsSearchBox({ value, onChange, placeholder, clearLabel }: SettingsSearchBoxProps): JSX.Element {
  const [editable, setEditable] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // 兜底：若浏览器无视只读仍写入 DOM 值（或在首帧前就填了），渲染后对齐回受控值
  useEffect(() => {
    const el = inputRef.current;
    if (el && el.value !== value) el.value = value;
  }, [value]);

  return (
    <div className="settings-nav-search">
      <NavIcon name="search" size={16} />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        autoComplete="off"
        name="settings-search"
        readOnly={!editable}
        onFocus={() => setEditable(true)}
        onBlur={() => setEditable(false)}
      />
      {value && (
        <button type="button" className="settings-nav-clear" onClick={() => onChange('')} aria-label={clearLabel}>
          ×
        </button>
      )}
    </div>
  );
}
