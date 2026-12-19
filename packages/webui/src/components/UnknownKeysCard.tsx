/**
 * UnknownKeysCard — 配置未知键告警 + 手动清理（恢复 P1：产品原型批重写设置容器时
 * 丢失的回退功能，API/SDK 一直在；arch/settings-face.md §8.2）。
 *
 * 语义（P3 拍板）：未知键启动只告警不阻断、写回 fail-loud；这里给黄条 +
 * 显式清理动作（删除前列出清单 + 自动备份，审计留痕）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { OctopiClient } from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { SectionCard } from './SectionCards';
import { useT } from '../i18n/react';

export function UnknownKeysCard(): JSX.Element {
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

  const [keys, setKeys] = useState<string[]>([]);
  const [hash, setHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const view = await client.getConfigUnknownKeys();
      setKeys(view.keys);
      setHash(view.hash);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const cleanup = async (): Promise<void> => {
    const ok = window.confirm(t('settingsFace.unknownKeysConfirm', { keys: keys.join('\n') }));
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.cleanupConfigUnknownKeys(hash);
      setNotice(t('settingsFace.unknownKeysCleaned', { count: keys.length }));
      if (result.warnings && result.warnings.length > 0) {
        setError(result.warnings.join(', '));
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (keys.length === 0 && !error && !notice) {
    // 无未知键：不占卡片流位置（干净配置保持干净视图）
    return <></>;
  }

  return (
    <SectionCard
      title={t('settingsFace.unknownKeysTitle')}
      badge={keys.length > 0 ? t('settingsFace.unknownKeysBadge', { count: keys.length }) : undefined}
      badgeTone="warn"
      error={error}
      footer={
        keys.length > 0 ? (
          <button className="btn-primary small" disabled={busy} onClick={() => void cleanup()}>
            {busy ? t('settingsFace.saving') : t('settingsFace.unknownKeysCleanup')}
          </button>
        ) : undefined
      }
    >
      {keys.length > 0 ? (
        <div className="small">
          {t('settingsFace.unknownKeysHint')}
          <ul style={{ margin: '6px 0 0 18px' }}>
            {keys.map((k) => (
              <li key={k} className="mono">
                {k}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notice ? <div className="small status-ok">{notice}</div> : null}
    </SectionCard>
  );
}
