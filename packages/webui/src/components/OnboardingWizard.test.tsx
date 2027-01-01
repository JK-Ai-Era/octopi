// @vitest-environment jsdom
/**
 * OnboardingWizard — Web 向导交互回归锚（真机报告的三个 bug）。
 *
 * 这些 bug 都是「UI 不给反馈」型，纯服务端测试覆盖不到，因此在此锁住：
 * 1. 部署模式：点第二项必须有选中态，且必须真的把选中项提交上去（不是服务端旧值）。
 * 2. 部署模式非个人时，admin 密码输入框必须随之出现（否则用户无从填写，
 *    会走到第 7 步才被 onboarding_admin_password_required 打断）。
 * 3. 模型步：有预设时必须给出可点选项，且允许切到手填。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { OnboardingWizard } from './OnboardingWizard';
import { setLang, getLang } from '../i18n/core';

type Render = Record<string, unknown>;

const DEPLOYMENT_MODES = [
  { id: 'personal', label: '个人使用', description: '本机单人' },
  { id: 'organization', label: '单组织多用户', description: '一个组织' },
  { id: 'multi-organization', label: '多组织多租户', description: '多个组织' },
];

/**
 * 构造服务端 render 的最小替身（字段与 OnboardingRender 一致）。
 *
 * @param over - 覆盖项（step / stepIndex / choices / options）
 * @returns render 对象
 */
function makeRender(over: Render = {}): Render {
  return {
    step: 'deployment-mode',
    completed: false,
    aborted: false,
    stepIndex: 3,
    stepCount: 9,
    choices: { lang: 'zh', initMode: 'cli', deploymentMode: 'personal' },
    options: {
      languages: [{ id: 'zh', label: '中文' }],
      deploymentModes: DEPLOYMENT_MODES,
      providers: [
        { id: 'deepseek', label: 'DeepSeek', keyHint: '', api: 'openai-completions', defaultBaseUrl: '' },
      ],
      models: [],
    },
    ...over,
  };
}

/** 每次 /session/event 的请求体（断言「提交了什么」） */
let submitted: Array<{ event: { kind: string }; stepData: Record<string, unknown> }> = [];
/** `/session`（开会话）返回的 render，也是测试的起点 */
let initial: Render = makeRender();
/** `/session/event` 返回的 render（推进后） */
let after: Render = makeRender();
/** `/session` 的请求体（断言开会话时上送的语言偏好） */
let sessionBody: { lang?: string } | undefined;

/**
 * 桩掉 fetch：`/session` 返回 initial，`/session/event` 记录请求体并返回 after。
 *
 * @returns 无
 */
function stubFetch(): void {
  submitted = [];
  sessionBody = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      const isEvent = String(url).endsWith('/session/event');
      if (isEvent) submitted.push(body);
      else sessionBody = body;
      return {
        ok: true,
        json: async () => ({ ok: true, data: isEvent ? after : initial }),
      } as unknown as Response;
    }),
  );
}

beforeEach(() => {
  initial = makeRender();
  after = makeRender();
  stubFetch();
  setLang('zh'); // 语言是模块级单例：用例间必须复位，否则先跑英文用例会污染后续
  window.history.replaceState({}, '', '/?setup=tok-fixed');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('部署模式步', () => {
  it('点第二项后该项显示为选中（aria-pressed=true），而不是毫无反应', async () => {
    render(<OnboardingWizard onDone={() => {}} />);
    const org = await screen.findByRole('button', { name: /单组织多用户/ });
    expect(org.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(org);
    await waitFor(() => expect(org.getAttribute('aria-pressed')).toBe('true'));
  });

  it('选中组织模式后出现 admin 密码输入框（否则用户不知道要填）', async () => {
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    await screen.findByRole('button', { name: /单组织多用户/ });
    expect(container.querySelectorAll('input[type="password"]').length).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: /单组织多用户/ }));
    await waitFor(() => expect(container.querySelectorAll('input[type="password"]').length).toBe(2));
  });

  it('提交的是用户选中的模式（不是服务端旧值 personal），并带上密码', async () => {
    after = makeRender({ step: 'provider' });
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /单组织多用户/ }));
    const pw = container.querySelectorAll('input[type="password"]');
    fireEvent.change(pw[0]!, { target: { value: 'S3cret!pw' } });
    fireEvent.change(pw[1]!, { target: { value: 'S3cret!pw' } });
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.deploymentMode).toBe('organization');
    expect(submitted[0]!.stepData.adminPassword).toBe('S3cret!pw');
  });

  it('两次密码不一致时拦住，不发请求', async () => {
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /单组织多用户/ }));
    const pw = container.querySelectorAll('input[type="password"]');
    fireEvent.change(pw[0]!, { target: { value: 'aaa' } });
    fireEvent.change(pw[1]!, { target: { value: 'bbb' } });
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(screen.getByText(/两次输入的密码不一致/)).toBeTruthy());
    expect(submitted.length).toBe(0);
  });
});

describe('模型步', () => {
  it('有预设时给出可点选项，点击即提交该模型 id', async () => {
    initial = makeRender({
      step: 'model',
      stepIndex: 6,
      choices: { lang: 'zh', initMode: 'cli', deploymentMode: 'personal', providerId: 'deepseek' },
      options: {
        ...(makeRender().options as Record<string, unknown>),
        models: [
          { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', contextWindow: 1050000 },
          { id: 'deepseek-v4-pro', label: 'DeepSeek-V4.1-Pro', contextWindow: 1050000 },
        ],
      },
    });
    after = makeRender({ step: 'probe', stepIndex: 7 });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    const flash = await screen.findByRole('button', { name: /DeepSeek-V4\.1-Flash/ });
    fireEvent.click(flash);
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.modelId).toBe('deepseek-flash');
  });

  it('可切到手填模型 id 并真正提交该值（预设有缺失时不被锁死）', async () => {
    initial = makeRender({
      step: 'model',
      stepIndex: 6,
      choices: { lang: 'zh', initMode: 'cli', deploymentMode: 'personal', providerId: 'deepseek' },
      options: {
        ...(makeRender().options as Record<string, unknown>),
        models: [{ id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' }],
      },
    });
    after = makeRender({ step: 'probe', stepIndex: 7 });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /手动输入模型 id/ }));
    const input = await screen.findByLabelText(/模型 id/);
    fireEvent.change(input, { target: { value: 'my-custom-model' } });
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.modelId).toBe('my-custom-model');
  });

  it('provider 变更后旧 provider 的模型不被自动锁进"手填"（预设仍可选）', async () => {
    // 服务端在 provider 变化时清空 modelId（merge 原语已保证），因此这里 current 为空、
    // 应当直接展示新 provider 的预设卡片，而不是进入手填模式。
    initial = makeRender({
      step: 'model',
      stepIndex: 6,
      choices: { lang: 'zh', initMode: 'cli', deploymentMode: 'personal', providerId: 'deepseek', modelId: '' },
      options: {
        ...(makeRender().options as Record<string, unknown>),
        models: [
          { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
          { id: 'deepseek-v4-pro', label: 'DeepSeek-V4.1-Pro' },
        ],
      },
    });
    after = makeRender({ step: 'probe', stepIndex: 7 });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByRole('button', { name: /DeepSeek-V4\.1-Flash/ })).toBeTruthy();
    expect(screen.queryByLabelText(/模型 id/)).toBeNull();
  });
});

describe('界面语言（真机现象：选了 English，后面还是中文）', () => {
  /** welcome 步的 render（两种语言各一份选项 label，模拟服务端本地化产物） */
  function welcomeStep(selectedLang: string): Render {
    return makeRender({
      step: 'welcome',
      stepIndex: 1,
      choices: { lang: selectedLang },
      options: {
        ...(makeRender().options as Record<string, unknown>),
        languages: [
          { id: 'zh', label: '中文' },
          { id: 'en', label: 'English' },
        ],
      },
    });
  }

  it('点 English 后界面文案立即变英文，且把 en 提交给服务端', async () => {
    initial = welcomeStep('zh');
    after = makeRender({ step: 'init-mode', stepIndex: 2 });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    // 起点是中文
    expect(await screen.findByText('三分钟让你的助手跑起来 🐙')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    // 界面文案必须切到英文（此前只提交服务端、store 没动 → 仍是中文）
    await waitFor(() => expect(getLang()).toBe('en'));
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.lang).toBe('en');
  });

  it('点中文后切回中文（双向可逆，不是单向开关）', async () => {
    setLang('en');
    initial = welcomeStep('en');
    after = makeRender({ step: 'init-mode', stepIndex: 2 });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText(/Get your assistant running/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '中文' }));
    await waitFor(() => expect(getLang()).toBe('zh'));
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.lang).toBe('zh');
  });

  it('后续步骤跟随已选语言（init-mode 文案是英文）', async () => {
    setLang('en');
    initial = makeRender({
      step: 'init-mode',
      stepIndex: 2,
      choices: { lang: 'en' },
    });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText('Pick an initialization method')).toBeTruthy();
    // 反向锚：若仍是中文表，这句会命中
    expect(screen.queryByText('选一种初始化方式')).toBeNull();
  });

  it('开会话时把当前界面语言交给服务端（否则首个 render 的中文选项与界面语言矛盾）', async () => {
    setLang('en');
    initial = welcomeStep('zh');
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    await screen.findByText(/Get your assistant running/);
    expect(sessionBody?.lang).toBe('en');
  });

  it('探针错误卡片跟随界面语言（此前硬编码 zh）', async () => {
    setLang('en');
    initial = makeRender({
      step: 'probe',
      stepIndex: 8,
      choices: { lang: 'en' },
      probeError: { kind: 'auth', message: '401 Unauthorized' },
    });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    // 卡片标题来自 engine error-copy 的 en 表
    expect(await screen.findByText(/API key rejected/)).toBeTruthy();
    expect(screen.queryByText(/密钥没通过校验/)).toBeNull();
  });
});

describe('provider 步（接入方式 + API Key 同页）', () => {
  function providerStep(over: Render = {}): Render {
    return makeRender({
      step: 'provider',
      stepIndex: 4,
      choices: { lang: 'zh', initMode: 'cli', deploymentMode: 'personal' },
      options: {
        ...(makeRender().options as Record<string, unknown>),
        providers: [
          {
            id: 'mimo',
            label: 'MiMo',
            keyHint: '去 platform.xiaomimimo.com 拿 key',
            requiresApiKey: true,
            api: 'openai-completions',
            defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
            accessModes: [
              {
                id: 'standard',
                label: '标准 API（按量计费）',
                api: 'openai-completions',
                baseUrl: 'https://api.xiaomimimo.com/v1',
                requiresApiKey: true,
                keyHint: '标准 API 的 key 提示',
              },
              {
                id: 'token-plan',
                label: 'Token 套餐',
                api: 'openai-completions',
                baseUrl: 'https://token-plan.example/v1',
                requiresApiKey: true,
                keyHint: '套餐 key 提示',
                notes: '订阅制',
              },
            ],
          },
          { id: 'ollama', label: 'Ollama（本地）', keyHint: '', requiresApiKey: false, api: 'openai-completions', defaultBaseUrl: 'http://localhost:11434/v1' },
        ],
      },
      ...over,
    });
  }

  it('选服务后同页显示接入方式与 API Key 输入框（不再有单独的 key 页）', async () => {
    initial = providerStep();
    stubFetch();
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^MiMo$/ }));
    await waitFor(() => expect(container.querySelectorAll('input[type="password"]').length).toBe(1));
    // 接入方式以可点选项呈现（radiogroup，不是原生 select）
    const radios = screen.getAllByRole('radio');
    expect(radios.length).toBe(2);
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    // 选第二种接入方式 → 选中态切换，key 提示跟着换
    fireEvent.click(radios[1]!);
    await waitFor(() => expect(radios[1]!.getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByText(/套餐 key 提示/)).toBeTruthy();
  });

  it('详情区跟随选中卡片正下方渲染（不在卡片列表之后）', async () => {
    initial = providerStep();
    stubFetch();
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    // 选列表第一张卡片（MiMo）；若详情悬在列表底部，它就会落在 Ollama 卡片之后
    fireEvent.click(await screen.findByRole('button', { name: /^MiMo$/ }));
    await waitFor(() => expect(container.querySelector('.wizard-provider-detail')).toBeTruthy());
    const groups = Array.from(container.querySelectorAll('.wizard-card-group'));
    const selectedGroup = groups.find((g) => g.querySelector('.wizard-provider-detail'));
    expect(selectedGroup).toBeTruthy();
    // 选中组 = 第一组，且详情是该组的直接子元素（紧随卡片按钮）
    expect(groups.indexOf(selectedGroup!)).toBe(0);
    expect(selectedGroup!.children[0]!.tagName).toBe('BUTTON');
    expect(selectedGroup!.children[1]!.className).toBe('wizard-provider-detail');
  });

  it('提交把 providerId + accessModeId + apiKey 一起上送', async () => {
    initial = providerStep();
    after = makeRender({ step: 'model', stepIndex: 5 });
    stubFetch();
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^MiMo$/ }));
    const radios = await screen.findAllByRole('radio');
    fireEvent.click(radios[1]!);
    const pw = container.querySelector('input[type="password"]')!;
    fireEvent.change(pw, { target: { value: 'sk-mimo-test' } });
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(submitted.length).toBeGreaterThan(0));
    expect(submitted[0]!.stepData.providerId).toBe('mimo');
    expect(submitted[0]!.stepData.accessModeId).toBe('token-plan');
    expect(submitted[0]!.stepData.apiKey).toBe('sk-mimo-test');
  });

  it('免 key 预设（ollama）不显示 API Key 输入框', async () => {
    initial = providerStep();
    after = makeRender({ step: 'model', stepIndex: 5 });
    stubFetch();
    const { container } = render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Ollama/ }));
    await waitFor(() => expect(container.querySelector('input[type="password"]')).toBeNull());
  });
});

describe('收尾步的访问密钥', () => {
  /**
   * 构造 first-chat 步的 render（可选带密钥四态之一）。
   *
   * @param accessKey - 服务端下发的密钥判定结果（缺省 = 不下发）
   * @returns render 替身
   */
  function firstChat(accessKey?: unknown): Render {
    return makeRender({
      step: 'first-chat',
      stepIndex: 9,
      ...(accessKey === undefined ? {} : { consoleAccessKey: accessKey }),
    });
  }

  it('展示密钥原文并提示填进登录页（用户不必去翻配置文件）', async () => {
    initial = firstChat({ kind: 'key', value: 'random-32-bytes', source: 'random-32-bytes' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText('random-32-bytes')).toBeTruthy();
    expect(screen.getByText('🔑 访问密钥（请复制保存）')).toBeTruthy();
    expect(screen.getByText(/填进「访问密钥」栏/)).toBeTruthy();
  });

  it('${VAR} 解析出的值同时标明来源（不让人以为配置里写着明文）', async () => {
    initial = firstChat({ kind: 'key', value: 'resolved-value', source: '${MY_KEY}' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText('resolved-value')).toBeTruthy();
    expect(screen.getByText(/已从环境变量解析：\$\{MY_KEY\}/)).toBeTruthy();
  });

  it('解析不出变量时只指变量名，不显示假钥', async () => {
    initial = firstChat({ kind: 'env-ref', ref: '${MY_MISSING_KEY}' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText('${MY_MISSING_KEY}')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制密钥/ })).toBeNull();
  });

  it('未设密钥/读不到时如实说明，不给复制按钮', async () => {
    initial = firstChat({ kind: 'none' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText(/无鉴权模式/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制密钥/ })).toBeNull();
    cleanup();

    initial = firstChat({ kind: 'unreadable' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByText(/读不到访问密钥/)).toBeTruthy();
  });

  it('点击复制把密钥写入剪贴板（并给出已复制反馈）', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    initial = firstChat({ kind: 'key', value: 'copy-me', source: 'copy-me' });
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /复制密钥/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('copy-me'));
    await waitFor(() => expect(screen.getByRole('button', { name: /已复制/ })).toBeTruthy());
  });

  it('服务端不下发密钥时不渲染该卡（不猜、不伪造）', async () => {
    initial = firstChat();
    stubFetch();
    render(<OnboardingWizard onDone={() => {}} />);
    expect(await screen.findByRole('button', { name: /开始第一句话/ })).toBeTruthy();
    expect(screen.queryByText(/访问密钥（请复制保存）/)).toBeNull();
  });
});
