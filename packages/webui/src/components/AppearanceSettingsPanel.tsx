/**
 * AppearanceSettingsPanel —— 外观卡（arch/settings-face.md 组7）。
 *
 * 两个维度分开（不是一回事）：
 * - 主题与界面语言：个人 UI 偏好（localStorage，即时生效；顶栏 ThemeToggle 同源）
 * - 产品默认语言（language 段）：CLI/webui/tui 共读的部署级缺省——写回配置段，
 *   生效级如实标 restart-required（serve 启动读取；评审 H3 口径）。
 */

import { useCallback, useEffect, useState } from 'react';
import { OctopiClient, type ConfigApplyResultDto } from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { getLang, setLang, LANG_NAMES, type Lang } from '../i18n/core';
import { useT } from '../i18n/react';
import { ThemeToggle } from './ThemeToggle';

export function AppearanceSettingsPanel(): JSX.Element {
  const t = useT();
  const [client] = useState(
    () =>
      new OctopiClient({
        baseUrl: resolveDefaultBase(),
        apiKey: getConsoleKey() || undefined,
        registryToken: getRegistryToken() || undefined,
      }),
  );
  const [langValue, setLangValue] = useState<string | null>(null);
  const [langHash, setLangHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ConfigApplyResultDto | null>(null);

  const loadLanguage = useCallback(async () => {
    try {
      const view = await client.getConfigSection('language');
      if (view) {
        setLangValue(typeof view.value === 'string' ? view.value : null);
        setLangHash(view.hash);
        setError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  useEffect(() => {
    void loadLanguage();
  }, [loadLanguage]);

  // value: 字符串 = 设为该语言；null = 清段（回「未设置」，评审 M6——不再是必然失败的空串）
  const saveLanguage = async (value: string | null): Promise<void> => {
    setBusy(true);
    setError(null);
    setReceipt(null);
    try {
      const result = await client.updateConfigSection('language', value, langHash);
      setReceipt(result);
      await loadLanguage();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ display: 'grid', gap: 10, padding: '20px 24px' }}>
      <h3 style={{ margin: 0 }}>{t('appearanceSettingsPanel.title')}</h3>
      <label>
        {t('appearanceSettingsPanel.theme')}
        <span style={{ marginLeft: 8, verticalAlign: 'middle' }}>
          <ThemeToggle />
        </span>
        <span className="small muted"> {t('appearanceSettingsPanel.themeHint')}</span>
      </label>
      <label>
        {t('appearanceSettingsPanel.uiLanguage')}
        <select value={getLang()} onChange={(e) => setLang(e.target.value as Lang)}>
          {(Object.keys(LANG_NAMES) as Lang[]).map((l) => (
            <option key={l} value={l}>
              {LANG_NAMES[l]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('appearanceSettingsPanel.language')}
        <select
          value={langValue ?? ''}
          disabled={busy}
          onChange={(e) => {
            const v = e.target.value;
            void saveLanguage(v === '' ? null : v);
          }}
        >
          <option value="">{t('appearanceSettingsPanel.languageUnset')}</option>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
        <span className="small muted"> {t('appearanceSettingsPanel.languageHint')}</span>
      </label>
      {receipt ? (
        <div className="small status-ok">
          {receipt.applied === 'restart-required'
            ? `${t('appearanceSettingsPanel.languageSaved')} · ${t('settingsFace.restartHint')}`
            : t('appearanceSettingsPanel.languageSaved')}
          {(receipt.warnings ?? []).length > 0
            ? ` · ${t('settingsFace.writeWarnings')}${receipt.warnings!.join('; ')}`
            : ''}
        </div>
      ) : null}
      {error ? <div className="small status-error">{error}</div> : null}
    </div>
  );
}
