/**
 * 「集成」页（arch/integrations-ux.md §2/§8）：Master-Detail 布局。
 *
 * 渠道实例（channels[] / 邮箱账号）是用户心智单位——左栏实例列表（稳定/少量），
 * 右栏是选中实例的两个页签：配置（通知端点出站 + 驱动占位）与活动（发送记录 +
 * 回复收件箱，默认按当前实例归属过滤）。表单一律模态化，不内联展开（列表长度稳定）。
 *
 * 写路径走认证闸（匿名 503，A2 口径），编辑走 hash 乐观锁；配对码只回填、
 * 绝不在此展示（明文码只随渠道消息送达目标）。活动为只读运行视图，不承载配置。
 */

import QRCode from 'qrcode';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  OctopiClient,
  type ChannelConversationDto,
  type ChannelInstanceSummaryDto,
  type EndpointInputDto,
  type EndpointSummaryDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';
import { IntegrationActivityPanel } from './IntegrationActivityPanel';
import { SchemaForm, schemaFormFields } from './SchemaForm';

type InstanceFilter = 'all' | 'email' | 'im' | 'other';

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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadErrors, setLoadErrors] = useState<Array<{ path: string; error: string }>>([]);
  const [instances, setInstances] = useState<ChannelInstanceSummaryDto[]>([]);
  const [instancesHash, setInstancesHash] = useState('');
  const [flash, setFlash] = useState<string | null>(null);

  // ── Master-Detail：选中实例 + 筛选 + 右栏页签（配置 / 活动）──
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [filter, setFilter] = useState<InstanceFilter>('all');
  const [detailTab, setDetailTab] = useState<'config' | 'activity'>('config');

  // ── 模态状态（新建实例 / 新建·编辑端点 / 配对）──
  const [showInstanceForm, setShowInstanceForm] = useState(false);
  const [instanceDraft, setInstanceDraft] = useState({
    plugin: 'email',
    name: '',
    address: '',
    smtpUser: '',
    smtpHost: '',
    smtpPort: '587',
    smtpSecure: false,
    imapUser: '',
    imapHost: '',
    imapPort: '993',
    imapSecure: true,
    contactsAllow: '',
    password: '',
    feishuAppId: '',
    feishuAppSecret: '',
  });
  const [endpointModal, setEndpointModal] = useState<
    | null
    | { mode: 'create'; channel: string }
    | { mode: 'edit'; endpoint: EndpointSummaryDto }
  >(null);
  const [draft, setDraft] = useState<EndpointInputDto>({
    name: '',
    channel: '',
    target: '',
    targetMode: 'self',
    allowUnattended: false,
    rateLimit: undefined,
    replyPolicy: 'inbox',
    acceptReplyFrom: 'target-only',
  });
  // ── 端点 target 选择器数据源：渠道最近入站会话（无 SPI/无数据 → 回落手动填写；
  // 查询失败与「无数据」必须可区分——显示失败提示，不冒充空列表）（review F3）──
  const [targetCandidates, setTargetCandidates] = useState<ChannelConversationDto[] | null>(null);
  const [targetCandidatesError, setTargetCandidatesError] = useState(false);
  const [pairingModal, setPairingModal] = useState<EndpointSummaryDto | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [checkResults, setCheckResults] = useState<Record<string, string>>({});

  // 打开端点模态即拉最近会话候选（异步；查询失败按空降级——手动填写永远可行）
  useEffect(() => {
    if (!endpointModal) {
      setTargetCandidates(null);
      return;
    }
    const channel = endpointModal.mode === 'create' ? endpointModal.channel : endpointModal.endpoint.channel;
    let cancelled = false;
    setTargetCandidates(null);
    setTargetCandidatesError(false);
    void client
      .listChannelConversations(channel)
      .then((conversations) => {
        if (!cancelled) setTargetCandidates(conversations);
      })
      .catch(() => {
        if (!cancelled) {
          setTargetCandidates([]);
          setTargetCandidatesError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [endpointModal]);

  // ── 渠道实例编辑（「编辑」按钮 → 向导同款字段回显；builtin=网络面，其余=JSON+密钥）──
  const [editing, setEditing] = useState<ChannelInstanceSummaryDto | null>(null);
  const [httpDraft, setHttpDraft] = useState({ host: '', port: '', path: '', corsOrigins: '', apiKey: '' });
  const [genericDraft, setGenericDraft] = useState({ optionsJson: '{}', password: '' });
  // ── schema 驱动表单（arch/plugins-distribution.md §3）：有 configSchema 的
  // 贡献默认渲染字段表单（useSchemaForm），「高级」可切回 JSON；无 schema 恒 JSON ──
  const [schemaValues, setSchemaValues] = useState<Record<string, unknown>>({});
  const [useSchemaForm, setUseSchemaForm] = useState(true);
  const [schemaSwitchError, setSchemaSwitchError] = useState<string | null>(null);

  // ── 实例配对（weixin 等 SPI pair() 渠道；拍板 2026-12-15：配对=管理面操作）──
  const [instancePairModal, setInstancePairModal] = useState<{
    instance: string;
    result?: { status: string; qrContent?: string; message?: string };
    qrDataUrl: string;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setError(null);
      // 两个源独立取数：单个失败不牵连另一个（fail-loud 到各自错误位，不静默当空）
      const [listResult, instanceResult] = await Promise.allSettled([
        client.listNotificationEndpoints(),
        client.listChannelInstances(),
      ]);
      if (listResult.status === 'fulfilled') {
        setEndpoints(listResult.value.endpoints);
        setLoadErrors(listResult.value.errors);
      } else {
        setError(listResult.reason instanceof Error ? listResult.reason.message : String(listResult.reason));
        setFlash(null); // 避免"成功"与错误并存互相矛盾（#27）
      }
      if (instanceResult.status === 'fulfilled') {
        setInstances(instanceResult.value.channels);
        setInstancesHash(instanceResult.value.hash);
      } else {
        // 加载失败不降级成"无实例"（#4）：显式报错，保留上一份实例数据（不丢乐观锁 hash）
        setError(
          instanceResult.reason instanceof Error
            ? instanceResult.reason.message
            : String(instanceResult.reason),
        );
        setFlash(null);
      }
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

  const visibleInstances = useMemo(() => {
    if (filter === 'all') return instances;
    return instances.filter((i) => {
      const p = (i.plugin || '').toLowerCase();
      if (filter === 'email') return p.includes('email') || p.includes('smtp');
      if (filter === 'im') return p.includes('feishu') || p.includes('weixin') || p.includes('slack');
      return !(
        p.includes('email') ||
        p.includes('smtp') ||
        p.includes('feishu') ||
        p.includes('weixin') ||
        p.includes('slack')
      );
    });
  }, [instances, filter]);

  // 选中态兜底：选中项在可见列表消失（删除/筛选）→ 回退第一个可见项；无可视实例则置空（#17）
  useEffect(() => {
    if (visibleInstances.length === 0) {
      if (selectedName !== null) setSelectedName(null);
      return;
    }
    if (!selectedName || !visibleInstances.some((i) => i.name === selectedName)) {
      setSelectedName(visibleInstances[0].name);
    }
  }, [visibleInstances, selectedName]);

  const overview = useMemo(() => {
    let ok = 0;
    let warn = 0;
    for (const i of instances) {
      if (i.state === 'running') ok += 1;
      else warn += 1;
    }
    return { ok, warn };
  }, [instances]);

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

  // ── 端点：新建 / 编辑（经模态）──
  const submitEndpoint = (form: EndpointInputDto, id?: string, hash?: string) =>
    run(async () => {
      if (!form.name.trim() || !form.channel.trim() || !form.target.trim()) {
        throw new Error(t('integrations.form.required'));
      }
      const payload: EndpointInputDto = {
        ...form,
        name: form.name.trim(),
        target: form.target.trim(),
        // 归属语义单源提交（arch/notification-endpoints.md §3.1）：peer 显式带勾选态；
        // self 恒 false（allowUnattended 是 peer 专属，无意义组合由服务端校验层拒）
        targetMode: form.targetMode === 'peer' ? 'peer' : 'self',
        allowUnattended: form.targetMode === 'peer' ? form.allowUnattended === true : false,
      };
      if (id) {
        await client.updateNotificationEndpoint(id, payload, hash);
      } else {
        await client.createNotificationEndpoint(payload);
      }
      setEndpointModal(null);
    });

  // ── 渠道实例管理（arch/integrations-ux.md）：email 向导首发；feishu/weixin 后置手动 ──
  const resetInstanceDraft = () =>
    setInstanceDraft({
      plugin: 'email',
      name: '',
      address: '',
      smtpUser: '',
      smtpHost: '',
      smtpPort: '587',
      smtpSecure: false,
      imapUser: '',
      imapHost: '',
      imapPort: '993',
      imapSecure: true,
      contactsAllow: '',
      password: '',
      feishuAppId: '',
      feishuAppSecret: '',
    });

  // 关闭实例模态即清草稿（#20）：取消后重开不回显上次的密码/表单值
  const closeInstanceModal = () => {
    resetInstanceDraft();
    setShowInstanceForm(false);
  };

  const createInstance = () =>
    run(async () => {
      const d = instanceDraft;
      const name = d.name.trim();
      if (!name) {
        throw new Error(t('integrations.instance.form.required'));
      }
      if (d.plugin === 'weixin') {
        // weixin 零配置创建：凭据随「扫码配对」落库（bot_token），实例只要名字
        await client.createChannelInstance({
          plugin: 'weixin',
          name,
          options: {},
          expectedHash: instancesHash || undefined,
        });
      } else if (d.plugin === 'feishu') {
        const appId = d.feishuAppId.trim();
        if (!appId || !d.feishuAppSecret.trim()) {
          throw new Error(t('integrations.instance.form.required'));
        }
        await client.createChannelInstance({
          plugin: 'feishu',
          name,
          options: { appId },
          secret: d.feishuAppSecret.trim(),
          expectedHash: instancesHash || undefined,
        });
      } else {
        // email 向导：SMTP 必填 + IMAP 可选（只发不收）
        if (!d.address.trim() || !d.smtpHost.trim()) {
          throw new Error(t('integrations.instance.form.required'));
        }
        // 端口必须是 1–65535 的整数（#19：非法输入 fail-loud，不静默改写 587）
        const port = Number(d.smtpPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(t('integrations.instance.form.portInvalid'));
        }
        // IMAP 可选：留空服务器 = 只发不收；填了就把端口一并校验（fail-loud，不静默改写 993）
        const imapHost = d.imapHost.trim();
        const imapPort = Number(d.imapPort);
        if (imapHost && (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535)) {
          throw new Error(t('integrations.instance.form.portInvalid'));
        }
        await client.createChannelInstance({
          plugin: d.plugin,
          name,
          options: {
            address: d.address.trim(),
            ...(d.smtpUser.trim() ? { smtpUser: d.smtpUser.trim() } : {}),
            smtp: {
              host: d.smtpHost.trim(),
              port,
              secure: d.smtpSecure,
            },
            ...(d.imapUser.trim() ? { imapUser: d.imapUser.trim() } : {}),
            ...(imapHost ? { imap: { host: imapHost, port: imapPort, secure: d.imapSecure } } : {}),
            // 收件人白名单：textarea 按行拆（容空行/首尾空白）；留空不产生键（历史积累兜底）
            ...(() => {
              const allow = d.contactsAllow
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => line !== '');
              return allow.length > 0 ? { contacts: { allow } } : {};
            })(),
          },
          ...(d.password ? { secret: d.password } : {}),
          expectedHash: instancesHash || undefined,
        });
      }
      setShowInstanceForm(false);
      resetInstanceDraft();
      setFlash(t('integrations.instance.restartRequired'));
    });

  const deleteInstance = (name: string) =>
    run(async () => {
      if (!window.confirm(t('integrations.instance.deleteConfirm', { name }))) return;
      await client.deleteChannelInstance(name);
      setFlash(t('integrations.instance.restartRequired'));
    });

  // ── 打开编辑模态：按实例形态回显（email=向导字段 / builtin=网络面 / 其余=JSON）──
  const openInstanceEditor = (inst: ChannelInstanceSummaryDto) => {
    if (inst.plugin === 'email') {
      const opts = inst.options as {
        address?: string;
        smtpUser?: string;
        smtp?: { host?: string; port?: number; secure?: boolean };
        imapUser?: string;
        imap?: { host?: string; port?: number; secure?: boolean };
        contacts?: { allow?: string[] };
      };
      setInstanceDraft({
        plugin: 'email',
        name: inst.name,
        address: opts.address ?? '',
        smtpUser: opts.smtpUser ?? '',
        smtpHost: opts.smtp?.host ?? '',
        smtpPort: String(opts.smtp?.port ?? '587'),
        smtpSecure: opts.smtp?.secure ?? false,
        imapUser: opts.imapUser ?? '',
        imapHost: opts.imap?.host ?? '',
        imapPort: String(opts.imap?.port ?? '993'),
        imapSecure: opts.imap?.secure ?? true,
        contactsAllow: (opts.contacts?.allow ?? []).join('\n'),
        password: '',
        feishuAppId: '',
        feishuAppSecret: '',
      });
    } else if (inst.builtin) {
      setHttpDraft({
        host: inst.host ?? '',
        port: inst.port !== undefined ? String(inst.port) : '',
        path: inst.path ?? '',
        corsOrigins: (inst.corsOrigins ?? []).join('\n'),
        apiKey: '',
      });
    } else {
      setGenericDraft({
        optionsJson: JSON.stringify(inst.options ?? {}, null, 2),
        password: '',
      });
      setSchemaValues({ ...(inst.options ?? {}) });
      setUseSchemaForm(true);
    }
    setEditing(inst);
  };

  // ── 实例配对（管理面操作）：SPI pair() 经 gateway 主进程直达活实例——
  // agent 工具侧跨进程取不到实例（weixin_pair 病灶），配对只走这条路径。
  const startPairing = (inst: ChannelInstanceSummaryDto) =>
    run(async () => {
      const res = await client.pairChannelInstance(inst.name);
      let qrDataUrl = instancePairModal?.instance === inst.name ? instancePairModal.qrDataUrl : '';
      if (res.result?.qrContent) {
        qrDataUrl = await QRCode.toDataURL(res.result.qrContent, { width: 260, margin: 1 });
      }
      // pairing_in_progress 时 qrContent 不回传——保留上一张 QR 供继续扫码（review m4）
      setInstancePairModal({ instance: inst.name, result: res.result, qrDataUrl });
    });

  // ── 编辑提交：三形态各自组装变更集（省略字段不动；密钥留空=不改）──
  // 编辑模态关闭即清全部草稿（#20 同源红线）：与新建表单共享 instanceDraft，
  // 编辑框里的明文密码/表单值绝不能串入新建模态
  const closeInstanceEditor = () => {
    resetInstanceDraft();
    setHttpDraft({ host: '', port: '', path: '', corsOrigins: '', apiKey: '' });
    setGenericDraft({ optionsJson: '{}', password: '' });
    // schema 表单态同属草稿（review M4）：secret 字段可能带占位/新值，绝不清不掉
    setSchemaValues({});
    setUseSchemaForm(true);
    setSchemaSwitchError(null);
    setEditing(null);
  };

  const updateInstance = () =>
    run(async () => {
      if (!editing) return;
      if (editing.plugin === 'email') {
        const d = instanceDraft;
        if (!d.address.trim() || !d.smtpHost.trim()) {
          throw new Error(t('integrations.form.required'));
        }
        const port = Number(d.smtpPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(t('integrations.instance.form.portInvalid'));
        }
        const imapHost = d.imapHost.trim();
        const imapPort = Number(d.imapPort);
        if (imapHost && (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535)) {
          throw new Error(t('integrations.instance.form.portInvalid'));
        }
        const allow = d.contactsAllow
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '');
        // 基底合并（review #2）：向导没有的键（sendConfirm/sendGuardrails/未知键）一律
        // 保留；表单拥有的键显式覆盖/删除，不整体重建 options 造成静默丢字段
        const opts: Record<string, unknown> = { ...(editing.options ?? {}) };
        opts.address = d.address.trim();
        opts.smtp = { host: d.smtpHost.trim(), port, secure: d.smtpSecure };
        if (d.smtpUser.trim()) opts.smtpUser = d.smtpUser.trim();
        else delete opts.smtpUser;
        if (imapHost) opts.imap = { host: imapHost, port: imapPort, secure: d.imapSecure };
        else delete opts.imap;
        if (d.imapUser.trim()) opts.imapUser = d.imapUser.trim();
        else delete opts.imapUser;
        if (allow.length > 0) {
          opts.contacts = { ...(opts.contacts as Record<string, unknown> | undefined), allow };
        } else {
          delete opts.contacts;
        }
        await client.updateChannelInstance(editing.name, {
          options: opts,
          ...(d.password ? { secret: d.password } : {}),
          expectedHash: instancesHash || undefined,
        });
      } else if (editing.builtin) {
        const d = httpDraft;
        const port = d.port.trim() === '' ? undefined : Number(d.port);
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
          throw new Error(t('integrations.instance.form.portInvalid'));
        }
        const origins = d.corsOrigins
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '');
        // 密钥双形态：${…} 引用原样落文件；其余按明文入凭证库（与创建面 planChannelApiKey 同语义）
        const key = d.apiKey.trim();
        await client.updateChannelInstance(editing.name, {
          // host/path 空 = 不变（后端要求非空串，空值不发；清空请手改 channels/ 文件）
          ...(d.host.trim() !== '' ? { host: d.host.trim() } : {}),
          ...(d.path.trim() !== '' ? { path: d.path.trim() } : {}),
          ...(port !== undefined ? { port } : {}),
          // corsOrigins 整面提交（空数组=清空可表达；留空不再被误读成"不变"）
          corsOrigins: origins,
          ...(key ? (key.startsWith('${') ? { apiKey: key } : { secret: key }) : {}),
          expectedHash: instancesHash || undefined,
        });
      } else {
        let options: Record<string, unknown>;
        // schema 表单态 = 真源：合成 options（undefined 键剔除=显式「未设」语义）；
        // 「高级」JSON 模式走手写解析（逃生舱，用户对自己负责）
        if (useSchemaForm && schemaFormFields(editing.configSchema, editing.secretOptions).length > 0) {
          options = {};
          for (const [key, value] of Object.entries(schemaValues)) {
            // 危险键跳过（review L2）：manifest 不可信，__proto__ 等键会经赋值触发原型污染
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            if (value !== undefined) options[key] = value;
          }
        } else {
          try {
            options = JSON.parse(genericDraft.optionsJson) as Record<string, unknown>;
          } catch {
            throw new Error(t('integrations.instance.form.optionsJsonInvalid'));
          }
        }
        if (typeof options !== 'object' || options === null || Array.isArray(options)) {
          throw new Error(t('integrations.instance.form.optionsJsonInvalid'));
        }
        await client.updateChannelInstance(editing.name, {
          options,
          ...(genericDraft.password ? { secret: genericDraft.password } : {}),
          expectedHash: instancesHash || undefined,
        });
      }
      setEditing(null);
      resetInstanceDraft();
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
    // peer 目标不走配对（创建即授权）：状态只体现无人值守勾选（§3.1）
    if (ep.targetMode === 'peer') {
      return ep.allowUnattended
        ? t('integrations.state.peerAuthorized')
        : t('integrations.state.peerManualOnly');
    }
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

  const stateClass = (ep: EndpointSummaryDto): string => {
    if (!ep.enabled) return 'integration-badge muted';
    if (ep.targetMode === 'peer') return 'integration-badge ok';
    if (ep.pairing.state === 'paired') return 'integration-badge ok';
    return 'integration-badge warn';
  };

  const selected = instances.find((i) => i.name === selectedName) ?? null;
  const selectedEndpoints = selectedName ? (grouped.get(selectedName) ?? []) : [];

  return (
    <div className="workspace integration-workspace">
      {/* ── 页头：标题 + 动作收口右上 ── */}
      <div className="integration-head">
        <div>
          <h2>{t('integrations.title')}</h2>
          <p className="integration-item-sub">{t('integrations.subtitle')}</p>
        </div>
        <div className="integration-head-actions">
          {onOpenJobs && (
            <button type="button" className="btn-ghost" onClick={onOpenJobs}>
              {t('app.navJobs')}
            </button>
          )}
          <button type="button" className="btn-primary" onClick={() => setShowInstanceForm(true)}>
            {t('integrations.instance.new')}
          </button>
        </div>
      </div>

      {/* ── 错误/flash 收敛页头下方单条 ── */}
      {flash && <div className="integration-badge ok">{flash}</div>}
      {error && <div className="dialog-note">{error}</div>}
      {loadErrors.length > 0 && (
        <div className="dialog-note">
          {loadErrors.map((e) => (
            <div key={e.path}>
              {e.path}: {e.error}
            </div>
          ))}
        </div>
      )}

      {/* ── 健康总览 + 筛选 ── */}
      <div className="integration-overview">
        {instances.length === 0 ? (
          <span>{t('integrations.overview.none')}</span>
        ) : (
          <>
            <span className="integration-badge ok">
              {t('integrations.overview.ok', { n: String(overview.ok) })}
            </span>
            {overview.warn > 0 && (
              <span className="integration-badge warn">
                {t('integrations.overview.warn', { n: String(overview.warn) })}
              </span>
            )}
          </>
        )}
        <div className="integration-filters">
          {(['all', 'email', 'im', 'other'] as const).map((f) => (
            <button
              key={f}
              type="button"
              className={filter === f ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => setFilter(f)}
            >
              {t(`integrations.filter.${f}` as never)}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <p className="integration-item-sub">…</p>
      ) : instances.length === 0 ? (
        /* ── 空态引导卡 ── */
        <div className="integration-section">
          <p>{t('integrations.empty')}</p>
          <p className="integration-item-sub">{t('integrations.emptyHint')}</p>
          <div>
            <button type="button" className="btn-primary" onClick={() => setShowInstanceForm(true)}>
              {t('integrations.instance.new')}
            </button>
          </div>
        </div>
      ) : (
        /* ── Master-Detail 双栏：左=实例，右=选中实例的用法 ── */
        <div className="integration-split">
          <div className="integration-list">
            {visibleInstances.map((inst) => (
              <button
                key={inst.name}
                type="button"
                className={
                  inst.name === selectedName
                    ? 'integration-list-item selected'
                    : 'integration-list-item'
                }
                onClick={() => setSelectedName(inst.name)}
              >
                <span className="integration-item-name">
                  <span aria-hidden>{inst.plugin === 'email' ? '📧' : '🤖'}</span>
                  {inst.name}
                </span>
                <span className="integration-item-sub">
                  {inst.state === 'running'
                    ? t('integrations.statusDot.running')
                    : t('integrations.statusDot.inactive')}
                  {' · '}
                  {inst.secret.set
                    ? t('integrations.instance.secretSet')
                    : t('integrations.instance.secretUnset')}
                </span>
              </button>
            ))}
          </div>

          <div className="integration-detail">
            {!selected ? (
              <div className="integration-detail">
                <p className="integration-item-sub">{t('integrations.detail.empty')}</p>
              </div>
            ) : (
              <>
                {/* ── 实例详情头：身份 + 体检/删除 ── */}
                <div className="integration-detail-head">
                  <div>
                    <h3>
                      <span aria-hidden>{selected.plugin === 'email' ? '📧' : '🤖'}</span>{' '}
                      {selected.name}
                    </h3>
                    <p className="integration-item-sub">
                      {selected.plugin} ·{' '}
                      {selected.state === 'running'
                        ? t('integrations.instance.stateRunning')
                        : t('integrations.instance.stateInactive')}
                    </p>
                    {checkResults[selected.name] && (
                      <p className="integration-item-sub">{checkResults[selected.name]}</p>
                    )}
                  </div>
                  <div className="integration-row-actions">
                    <button
                      type="button"
                      className="btn-secondary small"
                      onClick={() => void checkInstance(selected.name)}
                    >
                      {t('integrations.instance.check')}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary small"
                      onClick={() => openInstanceEditor(selected)}
                    >
                      {t('integrations.actions.edit')}
                    </button>
                    {/* 配对（SPI pair() 渠道，如 weixin）：管理面直达主进程活实例 */}
                    {selected.pairable && (
                      <button
                        type="button"
                        className="btn-secondary small"
                        onClick={() => void startPairing(selected)}
                      >
                        {t('integrations.pair.button')}
                      </button>
                    )}
                    {/* 内置控制台渠道不可删除（删除=鉴权静默降级）——按钮不渲染，明示原因 */}
                    {selected.builtin ? (
                      <span className="integration-item-sub">{t('integrations.instance.builtinNote')}</span>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost small"
                        onClick={() => void deleteInstance(selected.name)}
                      >
                        {t('integrations.instance.delete')}
                      </button>
                    )}
                  </div>
                </div>

                {/* ── 右栏页签：配置（端点/驱动） vs 活动（发送记录/回复收件箱）── */}
                <div className="integration-detail-tabs" role="tablist" aria-label={selected.name}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'config'}
                    className={detailTab === 'config' ? 'btn-tab btn-tab-active' : 'btn-tab'}
                    onClick={() => setDetailTab('config')}
                  >
                    {t('integrations.detailTab.config')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'activity'}
                    className={detailTab === 'activity' ? 'btn-tab btn-tab-active' : 'btn-tab'}
                    onClick={() => setDetailTab('activity')}
                  >
                    {t('integrations.detailTab.activity')}
                  </button>
                </div>

                {detailTab === 'config' && (
                  <>
                {/* ── 通知端点（出站）── */}
                <section className="integration-section">
                  <div className="integration-section-head">
                    <strong>{t('integrations.endpointsSection')}</strong>
                    {/* 控制台渠道（builtin）不是外发渠道：不建端点（推送无人订阅即丢） */}
                    {selected.builtin ? (
                      <span className="integration-item-sub">
                        {t('integrations.instance.endpointsBuiltinHint')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn-secondary small"
                        onClick={() => {
                          setDraft({
                            name: '',
                            channel: selected.name,
                            target: '',
                            targetMode: 'self',
                            allowUnattended: false,
                            rateLimit: undefined,
                            replyPolicy: 'inbox',
                            acceptReplyFrom: 'target-only',
                          });
                          setEndpointModal({ mode: 'create', channel: selected.name });
                        }}
                      >
                        {t('integrations.addEndpoint')}
                      </button>
                    )}
                  </div>
                  {selectedEndpoints.length === 0 ? (
                    <p className="integration-item-sub">{t('integrations.endpointsEmpty')}</p>
                  ) : (
                    selectedEndpoints.map((ep) => (
                      <div key={ep.id} className="integration-row">
                        <div className="integration-row-main">
                          <strong>{ep.name}</strong>
                          <span className="integration-item-sub">→ {ep.target}</span>
                          <span className={stateClass(ep)}>{stateLabel(ep)}</span>
                          <span className="integration-item-sub">
                            {t('integrations.usage', {
                              day: String(ep.usage.dayCount),
                              hour: String(ep.usage.hourCount),
                            })}
                          </span>
                        </div>
                        <div className="integration-row-actions">
                          {/* 配对只服务 self 目标（§3.1）：peer 创建即授权，无码可发 */}
                          {ep.targetMode === 'self' && ep.pairing.state !== 'paired' && (
                            <button
                              type="button"
                              className="btn-secondary small"
                              onClick={() => {
                                setPairingCode('');
                                setPairingModal(ep);
                              }}
                            >
                              {ep.pairing.state === 'pending'
                                ? t('integrations.pairing.resend')
                                : t('integrations.pairing.send')}
                            </button>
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
                              setDraft({
                                name: ep.name,
                                channel: ep.channel,
                                target: ep.target,
                                targetMode: ep.targetMode,
                                allowUnattended: ep.allowUnattended,
                                rateLimit: ep.rateLimit ?? undefined,
                                replyPolicy: ep.replyPolicy,
                                acceptReplyFrom: ep.acceptReplyFrom,
                              });
                              setEndpointModal({ mode: 'edit', endpoint: ep });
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
                      </div>
                    ))
                  )}
                </section>

                {/* ── 驱动（入站）：P2/P3 占位 ── */}
                <section className="integration-section">
                  <div className="integration-section-head">
                    <strong>{t('integrations.driversSection')}</strong>
                  </div>
                  <div className="integration-drivers-placeholder">
                    {t('integrations.driversPlaceholder')}
                  </div>
                </section>
                  </>
                )}

                {detailTab === 'activity' && (
                  <IntegrationActivityPanel
                    client={client}
                    instanceName={selected.name}
                    endpoints={endpoints}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ── 模态：新建渠道实例 ── */}
      {showInstanceForm && (
        <div className="dialog-backdrop" onClick={closeInstanceModal}>
          <div
            className="dialog-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('integrations.dialog.instanceTitle')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title">{t('integrations.dialog.instanceTitle')}</div>
            <div className="dialog-body integration-form">
              {error && <div className="dialog-note">{error}</div>}
              <label>
                {t('integrations.instance.form.plugin')}
                <select
                  value={instanceDraft.plugin}
                  onChange={(e) => setInstanceDraft({ ...instanceDraft, plugin: e.target.value })}
                >
                  <option value="email">{t('integrations.instance.form.pluginEmail')}</option>
                  <option value="weixin">{t('integrations.instance.form.pluginWeixin')}</option>
                  <option value="feishu">{t('integrations.instance.form.pluginFeishu')}</option>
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
              {instanceDraft.plugin === 'email' && (
                <>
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
                <span>
                  <input
                    type="checkbox"
                    checked={instanceDraft.smtpSecure}
                    onChange={(e) =>
                      setInstanceDraft({ ...instanceDraft, smtpSecure: e.target.checked })
                    }
                  />{' '}
                  {t('integrations.instance.form.smtpSecure')}
                </span>
              </label>
              <label>
                {t('integrations.instance.form.imapUser')}
                <input
                  value={instanceDraft.imapUser}
                  onChange={(e) => setInstanceDraft({ ...instanceDraft, imapUser: e.target.value })}
                />
              </label>
              <label>
                {t('integrations.instance.form.imapHost')}
                <input
                  value={instanceDraft.imapHost}
                  placeholder="imap.qq.com"
                  onChange={(e) => setInstanceDraft({ ...instanceDraft, imapHost: e.target.value })}
                />
              </label>
              <label>
                {t('integrations.instance.form.imapPort')}
                <input
                  value={instanceDraft.imapPort}
                  onChange={(e) => setInstanceDraft({ ...instanceDraft, imapPort: e.target.value })}
                />
              </label>
              <label>
                <span>
                  <input
                    type="checkbox"
                    checked={instanceDraft.imapSecure}
                    onChange={(e) =>
                      setInstanceDraft({ ...instanceDraft, imapSecure: e.target.checked })
                    }
                  />{' '}
                  {t('integrations.instance.form.imapSecure')}
                </span>
              </label>
              <label>
                {t('integrations.instance.form.contactsAllow')}
                <textarea
                  value={instanceDraft.contactsAllow}
                  rows={3}
                  placeholder="you@gmail.com&#10;@corp.com"
                  onChange={(e) =>
                    setInstanceDraft({ ...instanceDraft, contactsAllow: e.target.value })
                  }
                />
                <small>{t('integrations.instance.form.contactsAllowHint')}</small>
              </label>
              <label>
                {t('integrations.instance.form.password')}
                <input
                  type="password"
                  value={instanceDraft.password}
                  onChange={(e) => setInstanceDraft({ ...instanceDraft, password: e.target.value })}
                />
              </label>
              <p className="integration-item-sub">{t('integrations.instance.secretHint')}</p>
                </>
              )}
              {instanceDraft.plugin === 'feishu' && (
                <>
                  <label>
                    {t('integrations.instance.form.feishuAppId')}
                    <input
                      value={instanceDraft.feishuAppId}
                      placeholder="cli_a0xxxxxxxxxxxxxx"
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, feishuAppId: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.feishuAppSecret')}
                    <input
                      type="password"
                      value={instanceDraft.feishuAppSecret}
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, feishuAppSecret: e.target.value })}
                    />
                  </label>
                  <p className="integration-item-sub">{t('integrations.instance.secretHint')}</p>
                </>
              )}
              {instanceDraft.plugin === 'weixin' && (
                <p className="dialog-note">{t('integrations.instance.form.weixinHint')}</p>
              )}
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn-ghost" onClick={closeInstanceModal}>
                {t('integrations.form.cancel')}
              </button>
              <button type="button" className="btn-primary" onClick={() => void createInstance()}>
                {t('integrations.form.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 模态：编辑渠道实例（email=向导字段回显 / builtin=网络面 / 其余=JSON+密钥）── */}
      {editing && (
        <div className="dialog-backdrop" onClick={closeInstanceEditor}>
          <div
            className="dialog-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('integrations.dialog.instanceEditTitle')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title">
              {t('integrations.dialog.instanceEditTitle')} · {editing.name}
            </div>
            <div className="dialog-body integration-form">
              {error && <div className="dialog-note">{error}</div>}
              {editing.plugin === 'email' ? (
                <>
                  <label>
                    {t('integrations.instance.form.address')}
                    <input
                      value={instanceDraft.address}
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
                    <span>
                      <input
                        type="checkbox"
                        checked={instanceDraft.smtpSecure}
                        onChange={(e) =>
                          setInstanceDraft({ ...instanceDraft, smtpSecure: e.target.checked })
                        }
                      />{' '}
                      {t('integrations.instance.form.smtpSecure')}
                    </span>
                  </label>
                  <label>
                    {t('integrations.instance.form.imapUser')}
                    <input
                      value={instanceDraft.imapUser}
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, imapUser: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.imapHost')}
                    <input
                      value={instanceDraft.imapHost}
                      placeholder="imap.qq.com"
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, imapHost: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.imapPort')}
                    <input
                      value={instanceDraft.imapPort}
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, imapPort: e.target.value })}
                    />
                  </label>
                  <label>
                    <span>
                      <input
                        type="checkbox"
                        checked={instanceDraft.imapSecure}
                        onChange={(e) =>
                          setInstanceDraft({ ...instanceDraft, imapSecure: e.target.checked })
                        }
                      />{' '}
                      {t('integrations.instance.form.imapSecure')}
                    </span>
                  </label>
                  <label>
                    {t('integrations.instance.form.contactsAllow')}
                    <textarea
                      value={instanceDraft.contactsAllow}
                      rows={3}
                      placeholder="you@gmail.com&#10;@corp.com"
                      onChange={(e) =>
                        setInstanceDraft({ ...instanceDraft, contactsAllow: e.target.value })
                      }
                    />
                    <small>{t('integrations.instance.form.contactsAllowHint')}</small>
                  </label>
                  <label>
                    {t('integrations.instance.form.passwordKeep')}
                    <input
                      type="password"
                      value={instanceDraft.password}
                      onChange={(e) => setInstanceDraft({ ...instanceDraft, password: e.target.value })}
                    />
                    <small>{t('integrations.instance.secretHint')}</small>
                  </label>
                </>
              ) : editing.builtin ? (
                <>
                  <p className="integration-item-sub">{t('integrations.instance.form.networkHint')}</p>
                  <label>
                    {t('integrations.instance.form.host')}
                    <input
                      value={httpDraft.host}
                      placeholder="lan"
                      onChange={(e) => setHttpDraft({ ...httpDraft, host: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.port')}
                    <input
                      value={httpDraft.port}
                      onChange={(e) => setHttpDraft({ ...httpDraft, port: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.path')}
                    <input
                      value={httpDraft.path}
                      placeholder="/messages"
                      onChange={(e) => setHttpDraft({ ...httpDraft, path: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.corsOrigins')}
                    <textarea
                      value={httpDraft.corsOrigins}
                      rows={3}
                      placeholder="https://app.example.com"
                      onChange={(e) => setHttpDraft({ ...httpDraft, corsOrigins: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('integrations.instance.form.apiKeyField')}
                    <input
                      type="password"
                      value={httpDraft.apiKey}
                      onChange={(e) => setHttpDraft({ ...httpDraft, apiKey: e.target.value })}
                    />
                    <small>{t('integrations.instance.form.apiKeyHint')}</small>
                  </label>
                </>
              ) : (
                <>
                  {schemaFormFields(editing.configSchema, editing.secretOptions).length > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => {
                          // 双向定格（不丢用户已填值）：表单→JSON 定格合成；JSON→表单 解析回填
                          if (useSchemaForm) {
                            const merged: Record<string, unknown> = {};
                            for (const [key, value] of Object.entries(schemaValues)) {
                              if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
                              if (value !== undefined) merged[key] = value;
                            }
                            setGenericDraft({
                              ...genericDraft,
                              optionsJson: JSON.stringify(merged, null, 2),
                            });
                            setSchemaSwitchError(null);
                          } else {
                            try {
                              const parsed = JSON.parse(genericDraft.optionsJson) as unknown;
                              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                                throw new Error('not an object');
                              }
                              setSchemaValues({ ...(parsed as Record<string, unknown>) });
                              setSchemaSwitchError(null);
                            } catch {
                              // 解析失败阻止切换（review M3）：留在 JSON 态保留用户编辑，
                              // 绝不静默回退成旧表单值再让人保存出错误结果
                              setSchemaSwitchError(
                                t('integrations.instance.form.optionsJsonInvalid'),
                              );
                              return;
                            }
                          }
                          setUseSchemaForm(!useSchemaForm);
                        }}
                      >
                        {useSchemaForm
                          ? t('integrations.instance.form.schemaAdvanced')
                          : t('integrations.instance.form.schemaBackToForm')}
                      </button>
                    </div>
                  )}
                  {schemaSwitchError !== null ? (
                    <div className="integration-item-sub" role="alert">
                      {schemaSwitchError}
                    </div>
                  ) : null}
                  {useSchemaForm &&
                  schemaFormFields(editing.configSchema, editing.secretOptions).length > 0 ? (
                    <SchemaForm
                      fields={schemaFormFields(editing.configSchema, editing.secretOptions)}
                      values={schemaValues}
                      onChange={(key, value) =>
                        setSchemaValues((prev) => ({ ...prev, [key]: value }))
                      }
                    />
                  ) : (
                    <label>
                      {t('integrations.instance.form.optionsJson')}
                      <textarea
                        value={genericDraft.optionsJson}
                        rows={10}
                        spellCheck={false}
                        onChange={(e) => setGenericDraft({ ...genericDraft, optionsJson: e.target.value })}
                      />
                    </label>
                  )}
                  <label>
                    {t('integrations.instance.form.passwordKeep')}
                    <input
                      type="password"
                      value={genericDraft.password}
                      onChange={(e) => setGenericDraft({ ...genericDraft, password: e.target.value })}
                    />
                    <small>{t('integrations.instance.secretHint')}</small>
                  </label>
                </>
              )}
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn-ghost" onClick={closeInstanceEditor}>
                {t('integrations.form.cancel')}
              </button>
              <button type="button" className="btn-primary" onClick={() => void updateInstance()}>
                {t('integrations.form.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 模态：实例配对（weixin 等 SPI pair() 渠道）：QR 渲染留本地（扫码目标不外泄）── */}
      {instancePairModal && (
        <div className="dialog-backdrop" onClick={() => setInstancePairModal(null)}>
          <div
            className="dialog-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('integrations.pair.title')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title">
              {t('integrations.pair.title')} · {instancePairModal.instance}
            </div>
            <div className="dialog-body">
              {instancePairModal.result?.status === 'awaiting_scan' && instancePairModal.qrDataUrl ? (
                <>
                  <img
                    src={instancePairModal.qrDataUrl}
                    alt={t('integrations.pair.qrAlt')}
                    width={260}
                    height={260}
                  />
                  <p>{instancePairModal.result.message ?? t('integrations.pair.scanHint')}</p>
                </>
              ) : (
                <p>{instancePairModal.result?.message ?? t('integrations.pair.doneHint')}</p>
              )}
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn-ghost" onClick={() => setInstancePairModal(null)}>
                {t('integrations.pair.close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 模态：新建 / 编辑端点 ── */}
      {endpointModal && (
        <div className="dialog-backdrop" onClick={() => setEndpointModal(null)}>
          <div
            className="dialog-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('integrations.dialog.endpointTitle')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title">{t('integrations.dialog.endpointTitle')}</div>
            <div className="dialog-body integration-form">
              {error && <div className="dialog-note">{error}</div>}
              <label>
                {t('integrations.form.name')}
                <input
                  value={draft.name}
                  placeholder={t('integrations.form.namePlaceholder')}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </label>
              {/* 目标归属（arch/notification-endpoints.md §3.1）：self=配对码授权，
                  peer=创建即授权——决定端点走哪套发送授权，不是展示偏好 */}
              <label>
                {t('integrations.form.targetMode')}
                <select
                  value={draft.targetMode === 'peer' ? 'peer' : 'self'}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      targetMode: e.target.value === 'peer' ? 'peer' : 'self',
                      ...(e.target.value === 'peer' ? {} : { allowUnattended: false }),
                    })
                  }
                >
                  <option value="self">{t('integrations.form.targetModeSelf')}</option>
                  <option value="peer">{t('integrations.form.targetModePeer')}</option>
                </select>
                <span className="integration-item-sub">{t('integrations.form.targetModeHint')}</span>
              </label>
              {draft.targetMode === 'peer' && (
                <label className="integration-checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.allowUnattended === true}
                    onChange={(e) => setDraft({ ...draft, allowUnattended: e.target.checked })}
                  />
                  {t('integrations.form.allowUnattended')}
                  <span className="integration-item-sub">
                    {t('integrations.form.allowUnattendedHint')}
                  </span>
                </label>
              )}
              <label>
                {t('integrations.form.target')}
                {targetCandidates && targetCandidates.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) setDraft({ ...draft, target: e.target.value });
                    }}
                  >
                    <option value="">{t('integrations.form.pickConversation')}</option>
                    {targetCandidates.map((c) => (
                      <option key={c.conversationId} value={c.conversationId}>
                        {c.conversationId} · {new Date(c.lastSeenMs).toLocaleString()}
                      </option>
                    ))}
                  </select>
                )}
                {targetCandidatesError && (
                  <small className="integration-item-sub">{t('integrations.form.conversationsUnavailable')}</small>
                )}
                <input
                  value={draft.target}
                  placeholder={t('integrations.form.targetPlaceholder')}
                  onChange={(e) => setDraft({ ...draft, target: e.target.value })}
                />
              </label>
              {endpointModal.mode === 'edit' && (
                <>
                  <label>
                    {t('integrations.form.perHour')}
                    <input
                      type="number"
                      value={draft.rateLimit?.perHour ?? ''}
                      placeholder={t('integrations.form.unlimited')}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          rateLimit: {
                            ...draft.rateLimit,
                            perHour: e.target.value ? Number(e.target.value) : undefined,
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    {t('integrations.form.perDay')}
                    <input
                      type="number"
                      value={draft.rateLimit?.perDay ?? ''}
                      placeholder={t('integrations.form.unlimited')}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          rateLimit: {
                            ...draft.rateLimit,
                            perDay: e.target.value ? Number(e.target.value) : undefined,
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    {t('integrations.form.replyPolicy')}
                    <select
                      value={draft.replyPolicy ?? 'inbox'}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          replyPolicy:
                            e.target.value === 'resume-origin'
                              ? 'resume-origin'
                              : e.target.value === 'trigger'
                                ? 'trigger'
                                : 'inbox',
                        })
                      }
                    >
                      <option value="inbox">{t('integrations.form.replyPolicyInbox')}</option>
                      <option value="trigger">{t('integrations.form.replyPolicyTrigger')}</option>
                      <option value="resume-origin">
                        {t('integrations.form.replyPolicyResume')}
                      </option>
                    </select>
                  </label>
                  <label>
                    {t('integrations.form.acceptReplyFrom')}
                    <select
                      value={draft.acceptReplyFrom ?? 'target-only'}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          acceptReplyFrom: e.target.value === 'anyone' ? 'anyone' : 'target-only',
                        })
                      }
                    >
                      <option value="target-only">{t('integrations.form.acceptReplyFromTarget')}</option>
                      <option value="anyone">{t('integrations.form.acceptReplyFromAnyone')}</option>
                    </select>
                  </label>
                  <p className="integration-item-sub">{t('integrations.form.replyPolicyHint')}</p>
                </>
              )}
              {endpointModal.mode === 'edit' &&
                endpointModal.endpoint.targetMode === 'self' &&
                endpointModal.endpoint.pairing.state !== 'paired' && (
                  <p className="integration-item-sub">{t('integrations.pairing.hint')}</p>
                )}
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn-ghost" onClick={() => setEndpointModal(null)}>
                {t('integrations.form.cancel')}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() =>
                  void submitEndpoint(
                    draft,
                    endpointModal.mode === 'edit' ? endpointModal.endpoint.id : undefined,
                    endpointModal.mode === 'edit' ? endpointModal.endpoint.hash : undefined,
                  )
                }
              >
                {t('integrations.form.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 模态：配对（发码 + 回填 6 位码）── */}
      {pairingModal && (
        <div className="dialog-backdrop" onClick={() => setPairingModal(null)}>
          <div
            className="dialog-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('integrations.dialog.pairingTitle')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-title">{t('integrations.dialog.pairingTitle')}</div>
            <div className="dialog-body integration-form">
              {/* 模态内错误（#5）：配对失败原因须可见，否则误烧锁定次数 */}
              {error && <div className="dialog-note">{error}</div>}
              <p className="integration-item-sub">{t('integrations.pairing.hint')}</p>
              <label>
                {t('integrations.pairing.codePlaceholder')}
                <input
                  className="integration-code-input"
                  inputMode="numeric"
                  maxLength={6}
                  value={pairingCode}
                  placeholder={t('integrations.pairing.codePlaceholder')}
                  onChange={(e) => setPairingCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                />
              </label>
            </div>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() =>
                  void run(async () => {
                    const res = await client.requestNotificationEndpointPairing(pairingModal.id);
                    // 发码成功后同步模态快照（#16）：按钮/过期态随新状态走，不留在旧快照
                    setPairingModal({
                      ...pairingModal,
                      pairing: { state: 'pending', expiresAt: res.expiresAt },
                    });
                  })
                }
              >
                {pairingModal.pairing.state === 'pending'
                  ? t('integrations.pairing.resend')
                  : t('integrations.pairing.send')}
              </button>
              <button type="button" className="btn-ghost" onClick={() => setPairingModal(null)}>
                {t('integrations.form.cancel')}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={pairingCode.trim().length !== 6}
                onClick={() =>
                  void run(async () => {
                    await client.verifyNotificationEndpointPairing(
                      pairingModal.id,
                      pairingCode.trim(),
                    );
                    setPairingModal(null);
                    setPairingCode('');
                  })
                }
              >
                {t('integrations.pairing.verify')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
