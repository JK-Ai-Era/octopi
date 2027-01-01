import { useEffect, useState } from 'react';
import { useT } from './i18n/react';
import ChatWorkspace from './components/ChatWorkspace';
import { KnowledgeAdminPanel } from './components/KnowledgeAdminPanel';
import { ArchivesWorkspace } from './components/ArchivesWorkspace';
import { JobsWorkspace } from './components/JobsWorkspace';
import { NotificationsBell } from './components/NotificationsBell';
import { AccountMenu } from './components/AccountMenu';
import { PrivilegedBadge } from './components/PrivilegedBadge';
import { KnowledgeServiceStatus } from './components/KnowledgeServiceStatus';
import { SettingsWorkspace } from './components/SettingsWorkspace';
import { ThemeToggle, initTheme } from './components/ThemeToggle';
import { LanguageToggle } from './components/LanguageToggle';
import { OnboardingWizard } from './components/OnboardingWizard';
import { resolveDefaultBase } from './gateway-base';
import { LoginPage } from './components/LoginPage';
import { AccessKeyGate } from './components/AccessKeyGate';
import { requiresLogin } from './runtime-config';
import { getConsoleKey, getRegistryToken, setRegistryToken } from './console-key';
import {
  type CredentialGate,
  getCredentialGate,
  installAuthFailureHandler,
  onCredentialGateChange,
  resetCredentialGate,
  submitConsoleKey,
} from './auth-guard';

initTheme(); // 恢复持久化主题偏好（§5d：prefers-color-scheme 跟随 + 手动切换）

type Surface = 'playground' | 'jobs' | 'knowledge' | 'archives' | 'settings';

export default function App() {
  const t = useT();
  // §5b：Focus = 右边栏显隐（默认隐藏 = 产品面第一印象纯对话）
  const [rightPanelVisible, setRightPanelVisible] = useState(() => {
    try {
      return localStorage.getItem('octopi.rightPanel.visible') === '1';
    } catch {
      return false;
    }
  });
  const [surface, setSurface] = useState<Surface>('playground');
  // 设置深链切页请求（token 防重放，SettingsWorkspace 消费）：一次性语义
  const [openSubgroupRequest, setOpenSubgroupRequest] = useState<{ id: string; token: number } | null>(null);
  // 归档页「恢复→打开」请求：切 playground 并让 ChatWorkspace 选中该会话（token 防重放）
  const [openSessionRequest, setOpenSessionRequest] = useState<{ id: string; token: number } | null>(null);
  // 设置深链（#settings / #settings-services / #settings/<组>/<子页>）：左栏连接条
  // 「设置 →」入口；#settings-services 兼容旧深链（→ 服务与连接）；#settings/<组>/<子页>
  // 与 SUBGROUPS 子页 id 同构；裸 #settings 落上次访问子页。
  // hashchange 监听 + 消费后清 hash——已加载页点击即跳；点回 Playground 后刷新不回跳（收敛批 B2/NIT-9）。
  useEffect(() => {
    const apply = (): void => {
      const h = window.location.hash;
      if (!h.startsWith('#settings')) return;
      setSurface('settings');
      const m = /^#settings\/([a-z]+)\/([a-z0-9]+)$/.exec(h);
      const target = h === '#settings-services' ? 'system.services' : m ? `${m[1]}.${m[2]}` : null;
      if (target) setOpenSubgroupRequest({ id: target, token: Date.now() });
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    };
    apply();
    window.addEventListener('hashchange', apply);
    return () => window.removeEventListener('hashchange', apply);
  }, []);
  const [agentId, setAgentId] = useState('default');
  // §1/§7：Web 向导入口——URL 带 setup 参数（token 见 §7）或首启（providers 未配置）检测
  // m4：②③模式需 registry 登录（personal 免登录）
  const [loggedIn, setLoggedIn] = useState(() => !requiresLogin() || Boolean(getRegistryToken()));
  // 凭据闸：网关明确拒掉陈旧 apiKey/registryToken 后，auth-guard 切闸
  // —— ②③回登录页（login）、个人模式回填钥页（key），不再死循环「正在重连」
  const [credentialGate, setCredentialGate] = useState<CredentialGate>(getCredentialGate);
  useEffect(() => {
    const uninstall = installAuthFailureHandler();
    const offGate = onCredentialGateChange(setCredentialGate);
    return () => {
      offGate();
      uninstall();
    };
  }, []);
  const hasSetupParam = new URLSearchParams(window.location.search).has('setup');
  const [wizardDue, setWizardDue] = useState(hasSetupParam);
  useEffect(() => {
    if (hasSetupParam) return;
    // 向导面已取消 loopback 免闸（本机任意网页不得借 127.0.0.1 写配置），
    // 因此这条探测必须带令牌：控制台钥匙（本机由 serve-webui 自动下发）。
    // 无钥匙时探测 401，被 catch 吞掉 → 走正常控制台，不会误弹向导。
    const key = getConsoleKey();
    fetch(`${resolveDefaultBase()}/api/v1/onboarding/availability`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
    })
      .then((r) => r.json() as Promise<{ ok: boolean; data?: { available: boolean } }>)
      .then((b) => { if (b.data?.available) setWizardDue(true); })
      .catch(() => { /* gateway 未起/未装配向导面/无钥匙：走正常控制台 */ });
  }, [hasSetupParam]);
  if (!hasSetupParam && (!loggedIn || credentialGate === 'login')) {
    return (
      <div className="app-shell">
        <LoginPage
          onLoggedIn={() => {
            resetCredentialGate();
            setLoggedIn(true);
          }}
        />
      </div>
    );
  }
  if (!hasSetupParam && credentialGate === 'key') {
    return (
      <div className="app-shell">
        <AccessKeyGate onSubmit={submitConsoleKey} />
      </div>
    );
  }
  if (wizardDue) {
    return (
      // 向导页不套 app-shell（它是 height:100vh + overflow:hidden 的聊天外壳）：
      // 套上会把超长的第 3/4 步内容裁掉且无法滚动——用可滚动的 wizard-shell。
      <div className="wizard-shell">
        <OnboardingWizard
          onDone={() => {
            setWizardDue(false);
            // 清掉 URL 里的 setup token（一次性语义的前端收尾）
            window.history.replaceState({}, '', window.location.pathname);
            // 真机反馈修复（④二修）：向导完成 = 配置世界已换（deploymentMode 等已写盘），
            // 但本页的 injectedConfig 是**页面加载时注入的旧快照**——requiresLogin() 恒旧
            // 值，登录闸与账户菜单全部错位（真机：组织模式仍直进主界面报「需要租户身份」）。
            // 清旧 registryToken 后整页重载：runtime-config 重新注入、登录闸按新模式判定
            // （组织/多组织落登录页），账户菜单按新身份渲染。与 logout 的收尾同构。
            setRegistryToken('');
            window.location.reload();
          }}
        />
      </div>
    );
  }

  const toggleRightPanel = (): void => {
    setRightPanelVisible((v) => {
      try {
        localStorage.setItem('octopi.rightPanel.visible', v ? '0' : '1');
      } catch {
        // 存储不可用：本次会话生效
      }
      return !v;
    });
  };

  // 面间导航：深链切页请求一次性消费——离开设置即失效，防重挂载后重放旧请求
  const navigate = (s: Surface): void => {
    setSurface(s);
    if (s !== 'settings') setOpenSubgroupRequest(null);
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-title">
          <strong>Octopi Web</strong>
          <nav className="app-nav">
            <button
              type="button"
              className={surface === 'playground' ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => navigate('playground')}
            >
              {t('app.navPlayground')}
            </button>
            <button
              type="button"
              className={surface === 'jobs' ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => navigate('jobs')}
            >
              {t('app.navJobs')}
            </button>
            <button
              type="button"
              className={surface === 'knowledge' ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => navigate('knowledge')}
            >
              {t('app.navKnowledge')}
            </button>
            <button
              type="button"
              className={surface === 'archives' ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => navigate('archives')}
            >
              {t('app.navArchives')}
            </button>
            <button
              type="button"
              className={surface === 'settings' ? 'btn-tab btn-tab-active' : 'btn-ghost'}
              onClick={() => navigate('settings')}
            >
              {t('app.navSettings')}
            </button>
          </nav>
        </div>
        <div className="app-header-actions">
          {/* 通知中心铃铛（arch/jobs.md §4）：job_runs 派生视图；零记录时零占位 */}
          <NotificationsBell onOpenJobs={() => navigate('jobs')} />
          {/* ops P4 §8.1：常驻 PRIVILEGED 标记（非一次性 toast） */}
          <PrivilegedBadge />
          {/* 自愈可见性（v0.98.14）：知识服务生命周期常驻标记，正常时零占位 */}
          <KnowledgeServiceStatus />
          <LanguageToggle />
          <ThemeToggle />
          {/* ⑤ 延伸：顶栏最右账户标识（用户名）→ 弹层（账户信息/改密/退出）；无 registry 身份零占位 */}
          <AccountMenu />
          {surface === 'playground' && (
            <button
              type="button"
              className={rightPanelVisible ? 'btn-secondary small btn-focus-active' : 'btn-ghost small'}
              onClick={toggleRightPanel}
              title={t('app.panelToggleTitle')}
              aria-pressed={rightPanelVisible}
            >
              {t('app.panelToggle')}
            </button>
          )}
        </div>
      </header>
      {surface === 'playground' ? (
        <ChatWorkspace
          rightPanelVisible={rightPanelVisible}
          onAgentIdChange={setAgentId}
          onOpenArchives={() => navigate('archives')}
          openSessionRequest={openSessionRequest}
        />
      ) : surface === 'jobs' ? (
        <JobsWorkspace
          onOpenSession={(id) => {
            navigate('playground');
            setOpenSessionRequest({ id, token: Date.now() });
          }}
        />
      ) : surface === 'knowledge' ? (
        <KnowledgeAdminPanel agentId={agentId || 'default'} />
      ) : surface === 'archives' ? (
        <ArchivesWorkspace
          onOpenSession={(id) => {
            navigate('playground');
            setOpenSessionRequest({ id, token: Date.now() });
          }}
        />
      ) : (
        <SettingsWorkspace openSubgroupRequest={openSubgroupRequest} onNavigate={navigate} />
      )}
    </div>
  );
}
