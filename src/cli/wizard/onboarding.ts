/**
 * Onboarding 向导 — CLI 渲染器（product-onboarding.md §3）。
 *
 * 渲染器只做呈现与输入采集；步骤图（nextStep 状态机）、校验、落盘/播种/探针
 * 都在 engine `config-admin/onboarding*.js`（单源，Web 渲染器共享——评审 M2）。
 *
 * 行为约定（评审处置）：
 * - B2：commit 时机由状态机 commit 标记驱动（测通后/services 前、exit save、走完）。
 * - `b` 回上一步只属于 choose() 列表语义；文本输入的 `b` 是字面值（n8）。
 * - 所有 secret 只进 .env/内存；OnboardingResult 不回带明文（m10）。
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  DEPLOYMENT_MODES,
  ONBOARDING_STEPS,
  apiKeyEnvVar,
  initialOnboardingState,
  nextStep,
  providerChoices,
  validateStep,
} from '@octopi-agent/engine/config-admin/onboarding.js';
import { probeErrorCopy, PROBE_ERROR_KINDS, type ProbeErrorKind } from '@octopi-agent/engine/config-admin/error-copy.js';
import type {
  DeploymentMode,
  OnboardingChoices,
  OnboardingEvent,
  OnboardingMachineState,
  OnboardingStepId,
} from '@octopi-agent/engine/config-admin/onboarding.js';
import { applyOnboarding, isRemoteBind, probeProvider } from '@octopi-agent/engine/config-admin/onboarding-apply.js';
import type { ApplyOnboardingDeps } from '@octopi-agent/engine/config-admin/onboarding-apply.js';
import type { ProductLang } from '@octopi-agent/engine/config-admin/i18n.js';
import { OctopiConfigSchema } from '../../config-schema/index.js';
import { readConsoleAccessKey } from '@octopi-agent/engine/config-admin/console-access-key.js';
import { join } from 'node:path';
import { listProviderAccessModes, resolvePresetMode } from '@octopi-agent/engine/config-admin/model-presets.js';
import { probeWebUiIdentity, resolveWebUiPort, resolveWebUiProbeHost } from '../webui.js';
import { askText, choose, closePrompts, confirm, stdinExhausted } from './prompt.js';
import { readTopLevelPrivilegedAck, writePrivilegedAckDeclaration } from '../privileged-ack.js';

/** 向导结果（不含任何 secret —— m10） */
export interface OnboardingResult {
  configPath: string;
  /** 试聊步确认直接开聊（调用方接力 chatCommand） */
  launchChat: boolean;
  /** 是否走完全部步骤（EOF/中止时 false——调用方不得谎报「完成」） */
  completed: boolean;
  /** 选择是否已落盘（commit 点发生过；中途退出但已保存时调用方不得谎报「配置未改」） */
  saved: boolean;
}

/** 运行选项 */
export interface RunOnboardingOptions {
  configPath: string;
  octopiHome: string;
  yes?: boolean;
  provider?: string;
  model?: string;
  webEnabled?: boolean;
  webRequested?: boolean;
  /** 管理员名（默认 admin；撞名时的可执行出路，M10） */
  adminName?: string;
}

/** 单步渲染执行的结果：用户动作翻译成状态机事件 */
interface StepOutcome {
  event: OnboardingEvent;
  /** 仅 first-chat 步设置（调用方接力 chatCommand） */
  launchChat?: boolean;
}

/** 落盘依赖（整文件 schema 校验由套件层 compose schema 注入——M2 deps 语义） */
function applyDeps(opts: RunOnboardingOptions): ApplyOnboardingDeps {
  return {
    configPath: opts.configPath,
    octopiHome: opts.octopiHome,
    adminName: opts.adminName,
    validateConfig: (raw) => {
      const parsed = OctopiConfigSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.map(String).join('.')}: ${i.message}`);
        throw new Error(`onboarding_config_invalid: 合并后配置未过 schema（${issues.join('; ')}）——未写盘`);
      }
    },
  };
}

/** 重入 CLI 自身跑子命令（serve/webui）；config 透传（B2 附） */
function spawnCli(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], { stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

/**
 * 初始化收尾：把随机生成的控制台访问密钥（channels/ http 记录 apiKeyRef 的生效值）亮出来。
 * 新用户未必知道密钥存在哪——密钥直接展示 + 指路 WebUI 登录页「访问密钥」栏。
 *
 * 幂等：同一配置路径只打印一次（first-chat 与向导早退出口都可能走到）。
 * 生效值与 daemon 同源展开 `${VAR}` 占位符（loadConfig 口径）；取不到钥时
 * 明说「无鉴权/环境变量未解析」，不指路一个不存在的密钥。
 *
 * @param octopiHome - OCTOPI_HOME（channels/ 与凭证库所在）
 * @param zh - 是否中文文案
 */
const accessInfoPrinted = new Set<string>();

export function printConsoleAccessInfo(octopiHome: string, zh: boolean): void {
  if (accessInfoPrinted.has(octopiHome)) return;
  accessInfoPrinted.add(octopiHome);
  // 判定单源在 engine `readConsoleAccessKey`（Web 向导完成页共用同一口径）
  const accessKey = readConsoleAccessKey(octopiHome);
  switch (accessKey.kind) {
    case 'key': {
      console.log('');
      console.log(zh ? '🔑 访问密钥（请复制保存）：' : '🔑 Access key (copy it now):');
      console.log(`   ${accessKey.value}`);
      if (accessKey.value !== accessKey.source) {
        console.log(
          zh
            ? `   （已从引用解析：${accessKey.source}）`
            : `   (resolved from reference: ${accessKey.source})`,
        );
      }
      console.log(
        zh
          ? '   打开 WebUI 登录页后，把它填进「访问密钥」栏（远程 / 局域网访问时必填）。'
          : '   Paste it into the "Access key" field on the WebUI login page (required for remote/LAN access).',
      );
      console.log(
        zh
          ? `   密钥以引用形态存于渠道文件 ${join(octopiHome, 'channels', 'http.json')}；明文值在凭证库 / .env / 环境变量（视引用而定）。`
          : `   The channel file ${join(octopiHome, 'channels', 'http.json')} stores only a reference; the secret lives in the credential vault, .env, or an environment variable (depending on the reference).`,
      );
      return;
    }
    case 'env-ref': {
      // 引用解析不出值（${VAR} 未设 / 凭证库缺名或主密钥未部署）：指名来源与处置，不打印假钥
      const isCred = accessKey.ref.startsWith('${cred:');
      console.log('');
      console.log(
        zh
          ? isCred
            ? `   ℹ️ 访问密钥在凭证库（${accessKey.ref}），当前解析不出——请确认凭证库主密钥已部署（OCTOPI_CREDENTIALS_KEY[_FILE]）且该凭证名存在；登录页填该凭证的实际值。`
            : `   ℹ️ 访问密钥由环境变量提供（${accessKey.ref}），当前环境未解析出值——登录页请填该变量的实际值。`
          : isCred
            ? `   ℹ️ The access key lives in the credential vault (${accessKey.ref}) but cannot be resolved — check the vault master key (OCTOPI_CREDENTIALS_KEY[_FILE]) and the credential name; enter the credential's actual value on the login page.`
            : `   ℹ️ The access key comes from an environment variable (${accessKey.ref}), unresolved in this environment — enter its actual value on the login page.`,
      );
      return;
    }
    case 'none': {
      console.log('');
      console.log(
        zh
          ? '   ℹ️ 未设访问密钥（channels/http.json 的 apiKeyRef）——无鉴权模式，登录页无需填写；如需准入控制请给 http 渠道配置 apiKeyRef 后重启服务。'
          : '   ℹ️ No access key configured (apiKeyRef in channels/http.json) — unauthenticated mode, nothing to enter on the login page; configure an apiKeyRef and restart for access control.',
      );
      return;
    }
    case 'unreadable': {
      console.log(
        zh
          ? `   ⚠️ 读不到访问密钥：${join(octopiHome, 'channels')} 下有渠道文件损坏/不可读——修复或删除后重试（不谎报「无密钥」）。`
          : `   ⚠️ Cannot read the access key: a channel file under ${join(octopiHome, 'channels')} is broken/unreadable — fix or remove it and retry (we will not pretend there is no key).`,
      );
      return;
    }
  }
}

type ProbeLabels = Record<ProbeErrorKind, string>;

function probeLabels(zh: boolean): ProbeLabels {
  // 文案单源在 engine error-copy（批 3-2 四份单源化）；码表由 PROBE_ERROR_KINDS 派生
  const lang = zh ? 'zh' : 'en';
  const labels = {} as Record<string, string>;
  for (const kind of PROBE_ERROR_KINDS) {
    const copy = probeErrorCopy(kind, lang);
    labels[kind] = `${copy.title} —— ${copy.detail}`;
  }
  return labels as ProbeLabels;
}

/** 交互向导主循环（状态机驱动——M2：步骤图真相在 engine nextStep） */
async function runInteractive(opts: RunOnboardingOptions): Promise<OnboardingResult> {
  const choices: OnboardingChoices = {
    lang: 'zh',
    initMode: 'cli',
    deploymentMode: 'personal',
    providerId: opts.provider ?? 'deepseek',
    modelId: opts.model ?? '',
  };
  // 决策 A（2026-12-23）：交互向导默认项恒为列表第一项、列表顺序固定——--provider/--model
  // 不再作预选（M14 已有配置语言预选随同废止；仅 --yes 非交互路径仍吃 flags/env）。旗标在
  // 交互模式退化为 no-op 是有意行为，明示一声，不让人对着无效旗标猜。
  if (opts.provider !== undefined || opts.model !== undefined) {
    console.log(
      'ℹ️ 交互向导默认项恒为列表第一项：--provider/--model 不再预选（--yes 非交互路径仍生效）。' +
        ' / Interactive wizard: the default is always the first option — --provider/--model no longer preselect (still honored with --yes).',
    );
  }

  let state: OnboardingMachineState = initialOnboardingState();
  let launchChat = false;
  let saved = false;
  const commit = async (): Promise<void> => {
    await applyOnboarding(choices, applyDeps(opts));
    saved = true;
  };

  while (state.current !== null) {
    if (stdinExhausted()) {
      console.log('\n输入已结束（EOF），中止向导——重跑 octopi init 继续。');
      state = nextStep(state, { kind: 'eof' }).state;
      break;
    }
    const outcome = await runStep(state.current, choices, opts);
    if (outcome.launchChat !== undefined) launchChat = outcome.launchChat;
    const transition = nextStep(state, outcome.event);
    state = transition.state;
    if (transition.notice === 'back-at-first') console.log('已经是第一步了。'); // m13：空栈回退给提示，不静默绕圈
    if (transition.commit !== 'none') await commit(); // B2/m5/防御落盘——时机由状态机决定
  }
  // 早退出口（probe 失败「保存并退出」/EOF/回退耗尽）同样亮钥——向导之前的脚手架
  // 已生成随机 apiKey，锁在配置文件里不亮出来正是本次要消灭的锁定场景。
  // first-chat 步已打印过时幂等跳过。
  printConsoleAccessInfo(opts.octopiHome, choices.lang === 'zh');
  return { configPath: opts.configPath, launchChat, completed: state.completed, saved };
}

/**
 * 单步渲染执行（渲染 + 采集；动作翻译成状态机事件）
 *
 * @param step - 步骤 id
 * @param choices - 选择集（本步直接写入采集结果）
 * @param opts - 运行选项
 * @returns 步骤结果（`.event` 为状态机事件：next / back / goto / exit）
 */
export async function runStep(
  step: OnboardingStepId,
  choices: OnboardingChoices,
  opts: RunOnboardingOptions,
): Promise<StepOutcome> {
  const zh = choices.lang === 'zh';
  switch (step) {
    case 'welcome': {
      // 第一步定界面语言（后续全部文案随它切双语）；此时语言未定，问题与 chrome 都给双语
      const picked = await choose(
        '三分钟让你的 agent 跑起来。先选界面语言 / Get your agent running in 3 minutes. Pick your language.',
        [
          { id: 'en', label: 'English' },
          { id: 'zh', label: '中文' },
        ],
        {
          hint: '选择 / pick (1-2，回车=1，b=回上一步 / back)',
          ttyHint: '↑/↓ 移动 / move，数字直选 / press a number，回车确认 / Enter，b=返回 / back',
          invalidHint: '请输入 1-2 之间的数字 / enter a number 1-2',
        },
      );
      if (picked === '__back__') return { event: { kind: 'back' } };
      choices.lang = picked === 'en' ? 'en' : 'zh';
      return { event: { kind: 'next' } };
    }
    case 'init-mode': {
      // CLI 先行期只有命令行一条道（Web 渲染器批 2 起打开）；--web 已在入口 fail-loud
      choices.initMode = 'cli';
      return { event: { kind: 'next' } };
    }
    case 'deployment-mode': {
      const picked = await choose(
        zh ? '怎么用这套部署？' : 'How will this deployment be used?',
        DEPLOYMENT_MODES.map((m) => ({ id: m.id, label: m.labels[choices.lang] ?? m.id, hint: m.descriptions[choices.lang] })),
      );
      if (picked === '__back__') return { event: { kind: 'back' } };
      choices.deploymentMode = picked as DeploymentMode;
      if (choices.deploymentMode === 'multi-organization') {
        const org = await askText(zh ? '首个组织的名字（如公司/团队名）' : 'Name of your first organization');
        if (!org.trim()) {
          console.log(zh ? '组织名不能为空。' : 'Organization name cannot be empty.');
          return { event: { kind: 'goto', step: 'deployment-mode' } };
        }
        choices.orgName = org.trim();
      }
      if (choices.deploymentMode !== 'personal') {
        for (;;) {
          if (stdinExhausted()) return { event: { kind: 'exit', save: false } };
          const pw = await askText(zh ? '给 admin 管理员设个密码' : 'Set a password for the admin account', { hidden: true });
          const pw2 = await askText(zh ? '再输一遍确认' : 'Type it again to confirm', { hidden: true });
          if (pw && pw === pw2) {
            choices.adminPassword = pw;
            break;
          }
          console.log(zh ? '两次输入不一致或为空，重来。' : 'Passwords differ or empty — try again.');
        }
      } else {
        // M12：personal 远程绑定不裸奔——检测 channels/web 的 host，非 local 强制设密码
        const remote = isRemoteBind(opts.octopiHome, opts.configPath);
        if (remote) {
          console.log(zh ? '⚠️ 检测到服务绑定非本机地址——个人模式远程暴露必须设密码。' : '⚠️ Remote bind detected — personal mode requires a password when exposed.');
          for (;;) {
            if (stdinExhausted()) return { event: { kind: 'exit', save: false } };
            const pw = await askText(zh ? '给本机用户设个密码' : 'Set a password for the local user', { hidden: true });
            const pw2 = await askText(zh ? '再输一遍确认' : 'Type it again to confirm', { hidden: true });
            if (pw && pw === pw2) {
              choices.adminPassword = pw;
              break;
            }
            console.log(zh ? '两次输入不一致或为空，重来。' : 'Passwords differ or empty — try again.');
          }
        }
      }
      return { event: { kind: 'next' } };
    }
    case 'provider': {
      // 本步两问：模型服务 →（多接入方式的厂商追问）接入方式。b 在第二问 = 回到第一问
      // 重选厂商；b 在第一问 = 回上一步（状态机语义不变）。
      for (;;) {
        const picked = await choose(
          zh ? '用哪个模型服务？' : 'Which model provider?',
          providerChoices().map((p) => ({ id: p.id, label: p.labels?.[choices.lang] ?? p.label, hint: p.keyHints?.[choices.lang] })),
        );
        if (picked === '__back__') return { event: { kind: 'back' } };
        const preset = providerChoices().find((p) => p.id === picked);
        const modes = preset ? listProviderAccessModes(preset) : [];
        let modeId: string | undefined;
        if (modes.length > 1) {
          // 接入方式（订阅制/网关/协议变体）：仅多方式厂商追问；默认项=第一项（标准 API），
          // 决策 A。notes 作选项注释（计费/限制/key 前缀等），与 Web 向导同源数据。
          const answer = await choose(
            zh ? '接入方式？' : 'Access mode?',
            modes.map((m) => ({
              id: m.id,
              label: (zh ? m.labels?.zh : m.labels?.en) ?? m.label,
              hint: zh ? (m.notes?.zh ?? m.notes?.en) : (m.notes?.en ?? m.notes?.zh),
            })),
            {
              ttyHint: zh
                ? '↑/↓ 移动，1-9 直选，回车确认，b=重选模型服务'
                : '↑/↓ move, press a number, Enter to confirm, b = pick provider again',
            },
          );
          if (answer === '__back__') continue; // 本步内上一问 = 重选模型服务
          modeId = answer;
        }
        choices.providerId = picked;
        // 换厂商即清覆盖值与接入方式：陈旧的 custom baseUrl 会随 overrides 覆盖到新厂商
        // 的端点上（此前唯一写点是 custom 分支、无任何清除点）；陈旧 accessModeId 同理
        // 会让 validateStep 以「所选接入方式不可用」拒绝新厂商。
        choices.providerOverrides = undefined;
        choices.accessModeId = modeId;
        if (picked === 'custom') {
          // M15：custom 必须采集 baseUrl（schema min(1)）
          const url = await askText(zh ? '服务的 Base URL（OpenAI 兼容接口地址）' : 'Service base URL (OpenAI-compatible endpoint)');
          try {
            new URL(url.trim());
            choices.providerOverrides = { ...(choices.providerOverrides ?? {}), baseUrl: url.trim() };
          } catch {
            console.log(zh ? 'URL 格式不对（例：https://api.example.com/v1）' : 'Invalid URL (e.g. https://api.example.com/v1)');
            return { event: { kind: 'goto', step: 'provider' } };
          }
        }
        return { event: { kind: 'next' } };
      }
    }
    case 'api-key': {
      const envVar = apiKeyEnvVar(choices.providerId, choices.accessModeId);
      if (!envVar) return { event: { kind: 'next' } };
      // 「去哪拿 key」提示按接入方式解析（订阅网关与标准 API 的 key 不通用；未给字段回落标准 API）
      const forHint = providerChoices().find((p) => p.id === choices.providerId);
      const zhHint = forHint ? resolvePresetMode(forHint, choices.accessModeId).keyHints?.[choices.lang] : undefined;
      if (zhHint) console.log(`💡 ${zhHint}`);
      const key = await askText(zh ? '粘贴 API Key' : 'Paste your API key', { hidden: true });
      if (!key.trim()) {
        console.log(zh ? 'key 不能为空（或回上一步换无需 key 的本地模型）。' : 'Key cannot be empty (or go back and pick a keyless local model).');
        return { event: { kind: 'goto', step: 'api-key' } };
      }
      choices.apiKey = key.trim();
      return { event: { kind: 'next' } };
    }
    case 'model': {
      const preset = providerChoices().find((p) => p.id === choices.providerId);
      // 模型清单按接入方式解析（订阅网关/代次路径可能给替换清单；未给回落标准 API，
      // 与 assembleOnboarding 落盘同一规则、同一实现点 resolvePresetMode）
      const models = preset ? resolvePresetMode(preset, choices.accessModeId).models : [];
      if (models.length === 0) {
        const typed = await askText(zh ? '填写模型名（服务方给的 id）' : 'Type the model id');
        if (!typed.trim()) return { event: { kind: 'goto', step: 'model' } };
        choices.modelId = typed.trim();
        return { event: { kind: 'next' } };
      }
      // 决策 A（2026-12-23）：交互向导默认项恒为列表第一项、列表顺序固定——--model 不再
      // 预选/排前（m3「--model 交互默认项」语义废止；--yes 非交互路径仍按 opts.model 生效）
      const picked = await choose(
        zh ? '用哪个模型？（可手填清单外的 id）' : 'Which model? (you can type an id outside the list)',
        models.map((m) => ({ id: m.id, label: m.name ?? m.id })),
      );
      if (picked === '__back__') return { event: { kind: 'back' } };
      choices.modelId = picked === '__other__' ? '' : picked;
      if (!choices.modelId) {
        const typed = await askText(zh ? '填写模型名' : 'Type the model id');
        if (!typed.trim()) return { event: { kind: 'goto', step: 'model' } };
        choices.modelId = typed.trim();
      }
      return { event: { kind: 'next' } };
    }
    case 'probe': {
      process.stdout.write(zh ? '\n🔌 测通中…\n' : '\n🔌 Testing the connection…\n');
      const outcome = await probeProvider(choices);
      if (outcome === 'ok') {
        console.log(zh ? '✅ 连接正常！' : '✅ Connection OK!');
        return { event: { kind: 'next' } };
      }
      const labels = probeLabels(zh);
      console.log(`\n❌ ${labels[outcome]}`);
      for (;;) {
        const action = await choose(
          zh ? '怎么办？' : 'What now?',
          [
            { id: 'retry', label: zh ? '重试' : 'Retry' },
            { id: 'rekey', label: zh ? '重新录 API Key' : 'Re-enter API key' },
            { id: 'reprovider', label: zh ? '换一个模型服务' : 'Switch provider' },
            { id: 'manual', label: zh ? '保存当前设置并退出向导（稍后手动编辑）' : 'Save and exit (edit manually later)' },
          ],
          {
            ttyHint: zh ? '↑/↓ 移动，1-9 直选，回车确认' : '↑/↓ move, press a number, Enter to confirm',
          },
        );
        // 失败菜单无「上一步」语义：b/Esc 重问本菜单，不得落进下方 exit 分支被当成「保存并退出」
        if (action === '__back__') continue;
        if (action === 'retry') return { event: { kind: 'goto', step: 'probe' } };
        if (action === 'rekey') {
          choices.apiKey = '';
          return { event: { kind: 'goto', step: 'api-key' } }; // M1：精确落点
        }
        if (action === 'reprovider') {
          choices.providerId = 'ollama';
          choices.modelId = '';
          choices.apiKey = '';
          return { event: { kind: 'goto', step: 'provider' } }; // M1：精确落点
        }
        return { event: { kind: 'exit', save: true } }; // m5：文案=行为
      }
    }
    case 'services': {
      // 高权限 init 的启动前知情确认（elevated 声明闸门的 UX 面）：与其启动后被
      // privileged_declaration_required 拒绝，不如先告知风险；确认启动即把声明写进
      // 顶层 effectPolicy.privilegedAck（值表达「用户 init 时确认」），拒绝则不启动。
      const { isProcessElevated } = await import(
        '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js'
      );
      const needsAck = (await isProcessElevated()) && !readTopLevelPrivilegedAck(opts.configPath);
      if (needsAck) {
        console.log(
          zh
            ? '\n⚠️  当前终端以系统管理员（root/admin）高权限运行——启动后 Octopi 将具备系统级权限。'
            : '\n⚠️  This terminal is elevated (root/admin) — Octopi would run with system-level privileges.',
        );
        console.log(
          zh
            ? '   选 y 启动即表示你明确知悉并接受特权部署；向导会把该声明写入配置顶层 effectPolicy.privilegedAck。'
            : '   Starting confirms you understand and accept a privileged deployment; the wizard records it as top-level effectPolicy.privilegedAck.',
        );
        console.log(
          zh
            ? '   不接受请选 n（稍后改用普通权限终端启动）。'
            : '   Decline with n to start later from a regular (non-elevated) terminal.',
        );
      }
      // needsAck 时默认答 n：特权部署的知情同意必须显式（与 serve 确认闸同口径，
      // 回车 ≠ 同意——上方文案也写明「选 y 启动即表示接受」）；非特权场景保留默认 y
      const go = await confirm(zh ? '现在启动服务？（gateway + webui）' : 'Start services now? (gateway + webui)', {
        defaultYes: !needsAck,
      });
      if (!go) {
        // serve start 会一并联动启动 Web UI——不再教用户重复起 webui
        console.log(zh ? '稍后手动启动：octopi serve start（会一并启动 Web UI）' : 'Start later with: octopi serve start (starts the Web UI as well)');
        if (needsAck) {
          console.log(
            zh
              ? '   注意：未写入 privilegedAck 时高权限直接启动会被拒——请改用普通权限终端，或手动在配置顶层 effectPolicy 加 privilegedAck。'
              : '   Note: elevated startup is refused without privilegedAck — use a non-elevated terminal, or add top-level effectPolicy.privilegedAck manually.',
          );
        }
        return { event: { kind: 'next' } };
      }
      if (needsAck) {
        const ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
        await writePrivilegedAckDeclaration(opts.configPath, `user-confirmed-at-init-${ts}`);
        console.log(
          zh
            ? '✅ 已写入 effectPolicy.privilegedAck（用户 init 时确认的特权声明）。'
            : '✅ effectPolicy.privilegedAck recorded (user confirmed the privileged deployment at init).',
        );
      }
      const cfg = opts.configPath ? ['--config', opts.configPath] : []; // B2 附：配置透传
      // serve start 收尾已 soft 联动启动 Web UI（daemon.serveStartCommand）——再 spawn 一次
      // webui start 只会打出误导性的「Web UI is already running」，故单入口启动。
      const rc = await spawnCli(['serve', 'start', ...cfg]);
      if (rc !== 0) {
        console.log(zh ? '⚠️ 服务启动有异常，可稍后用 octopi serve status 检查。' : '⚠️ Services reported an error — check with: octopi serve status');
      } else {
        // serve start 对 Web UI 失败是 soft（dist 缺失/端口被占只告警，退出码仍 0）——
        // 这里补一次实测，失败明说下一步，不把「Web UI 没起来」吞成「全部就绪」
        const webOk = await probeWebUiIdentity(resolveWebUiPort(opts.configPath), {
          waitMs: 8000,
          host: resolveWebUiProbeHost(opts.configPath),
        });
        if (!webOk) {
          console.log(
            zh
              ? '⚠️ Web UI 未启动成功（serve start 对 Web UI 失败是容错的）。稍后可运行：octopi webui start'
              : '⚠️ Web UI did not start (serve start tolerates Web UI failures). Start it later with: octopi webui start',
          );
        }
      }
      return { event: { kind: 'next' } };
    }
    case 'first-chat': {
      // 收尾宣称前先核实 Web UI 活着（serve start 对 Web UI 是 soft 容错）——
      // 没起来就如实给启动指引，不宣称一个死端口「全部就绪」。
      // 不传 waitMs：这一步用户可能刚选完「稍后手动启动」，端口必然拒绝连接，
      // 等满窗口只会让每次拒绝启动的人都白等好几秒（体感倒退）。
      const webPort = resolveWebUiPort(opts.configPath);
      const webOk = await probeWebUiIdentity(webPort);
      console.log(
        webOk
          ? zh
            ? `\n🎉 全部就绪！打开 http://localhost:${webPort} 或运行 octopi chat 开聊。`
            : `\n🎉 All set! Open http://localhost:${webPort} or run: octopi chat`
          : zh
            ? '\n🎉 配置就绪！Web UI 尚未在跑——运行 octopi webui start 后打开它，或直接运行 octopi chat 开聊。'
            : '\n🎉 Configuration is ready! The Web UI is not running yet — run octopi webui start to open it, or run octopi chat.',
      );
      // 收尾亮钥：新用户未必找得到配置文件——直接展示 + 指路登录页
      printConsoleAccessInfo(opts.octopiHome, zh);
      const launch = await confirm(zh ? '现在就在终端里聊几句？' : 'Chat in the terminal now?', { defaultYes: true });
      return { event: { kind: 'next' }, launchChat: launch };
    }
  }
}

/** 非交互路径（--yes）：预设默认 + env/flags，动作步不执行 */
async function runNonInteractive(opts: RunOnboardingOptions): Promise<OnboardingResult> {
  const choices: OnboardingChoices = {
    lang: (process.env.OCTOPI_LANG as ProductLang | undefined) === 'en' ? 'en' : 'zh',
    initMode: 'cli',
    deploymentMode: (process.env.OCTOPI_DEPLOYMENT_MODE as DeploymentMode | undefined) ?? 'personal',
    providerId: opts.provider ?? 'ollama',
    modelId: opts.model ?? '',
    apiKey: process.env.OCTOPI_API_KEY ?? '',
  };
  if (choices.deploymentMode !== 'personal') {
    // ②③模式的 admin 必须有密码：--yes 走 env（交互模式两遍输入）
    choices.adminPassword = process.env.OCTOPI_ADMIN_PASSWORD ?? '';
    if (!choices.adminPassword) {
      throw new Error('onboarding_deployment-mode: 模式②③ 需要 OCTOPI_ADMIN_PASSWORD / org modes require OCTOPI_ADMIN_PASSWORD in --yes');
    }
    choices.orgName = process.env.OCTOPI_ORG_NAME;
  }

  // 预设默认模型先填（--yes 的「预设默认值」语义），再进校验链
  if (!choices.modelId) {
    const preset = providerChoices().find((p) => p.id === choices.providerId);
    choices.modelId = preset?.models[0]?.id ?? '';
    if (!choices.modelId) throw new Error('onboarding_model: 预设无默认模型，--model 必填 / preset has no default model, --model required');
  }

  for (const step of ONBOARDING_STEPS) {
    const err = validateStep(step, choices);
    if (err) throw new Error(`onboarding_${step}: ${err}`);
  }

  await applyOnboarding(choices, applyDeps(opts));
  // 高权限 --yes 无从交互确认——只告警不代写声明（privilegedAck 必须是人的显式表态）
  const { isProcessElevated } = await import(
    '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js'
  );
  if ((await isProcessElevated()) && !readTopLevelPrivilegedAck(opts.configPath)) {
    console.warn(
      choices.lang === 'en'
        ? '\n⚠️  Elevated (root/admin) init: serve will refuse to start until top-level effectPolicy.privilegedAck is declared — or start from a non-elevated terminal.'
        : '\n⚠️  高权限（root/admin）init：serve 启动会被拒，直到在顶层 effectPolicy.privilegedAck 显式声明——或改用普通权限终端启动。',
    );
  }
  // --yes 也亮钥：非交互流程同样以「用户拿到访问密钥」收尾
  printConsoleAccessInfo(opts.octopiHome, choices.lang !== 'en');
  return { configPath: opts.configPath, launchChat: false, completed: true, saved: true };
}

/**
 * 打开浏览器（darwin/linux/win32 平台分派）
 *
 * 无 `xdg-open`（精简容器 / headless Linux / 无桌面 WSL）时 spawn 会发 `error` 事件；
 * 不挂监听就是未捕获异常，会把整个 CLI 打崩（用户还看不到 URL）。故监听并降级为打印。
 *
 * @param url - 目标地址
 */
function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    // 没有可用的浏览器启动器：不是错误（URL 已打印在终端），只是不能自动打开
    console.log(`   （无法自动打开浏览器，请手动访问上面的链接）`);
  });
  child.unref();
}

/**
 * --web 路径（§3 步骤 2）：把用户带进 Web 向导。
 *
 * 首次启动即用户求助的场景：服务没跑就先 `serve start`（它自带 web 向导与 setup token），
 * 起来后读 `setup-token.json` 拼 URL 开浏览器（token 不进命令行参数）。
 * 拿不到 token 时明说原因（已配置/已过期/非首启），不静默开一个没有向导的控制台首页。
 *
 * @param opts - 运行选项
 */
async function runWebHandoff(opts: RunOnboardingOptions): Promise<OnboardingResult> {
  // 语言：与交互向导同源（已有配置的 language 预选；缺省中文）
  let zh = true;
  try {
    const raw = JSON.parse(readFileSync(opts.configPath, 'utf8')) as { language?: ProductLang };
    if (raw.language === 'en') zh = false;
  } catch {
    // 配置缺失/损坏：用缺省语言，向导面自己会再问
  }
  const webPort = resolveWebUiPort(opts.configPath);
  const webUrl = `http://localhost:${webPort}`;

  // 确保本 OCTOPI_HOME 的服务在跑：`serve start` 自身幂等（已在跑只打状态、不重复启动），
  // 且首启时它正是签发 setup token 的那一环。用探活判断「服务是否在跑」不成立——
  // /health 200 可能来自另一个 OCTOPI_HOME 的 gateway（端口相同、配置不同），
  // 会导致跳过启动、随后读不到本 home 的 token。
  const cfg = opts.configPath ? ['--config', opts.configPath] : [];
  const rc = await spawnCli(['serve', 'start', ...cfg]);
  if (rc !== 0) {
    console.log(
      zh
        ? '⚠️ 服务启动失败，未能进入 Web 向导。可在终端继续：octopi init --cli'
        : '⚠️ Service failed to start; cannot enter the Web wizard. Continue in the terminal with: octopi init --cli',
    );
    return { configPath: opts.configPath, launchChat: false, completed: false, saved: false };
  }

  const { readSetupToken, setupWizardUrl } = await import('../helpers.js');
  const { probeWebUiState } = await import('../webui.js');
  const setupTok = readSetupToken(opts.octopiHome);
  if (!setupTok) {
    // 无 token = 向导已完成/已过期/非首启：诚实说明，不静默开控制台首页（那里没有向导）
    console.log(
      zh
        ? `ℹ️  未发现有效的 setup token（向导可能已完成，或链接已过期超过 30 分钟）。` +
          `\n   控制台：${webUrl}（如需重新配置，用控制台的设置页；或先 octopi serve restart 再重跑 octopi init --web）`
        : `ℹ️  No valid setup token found (the wizard already completed, or the link expired after 30 minutes).` +
          `\n   Console: ${webUrl} (to reconfigure use the console's settings, or run octopi serve restart then re-run octopi init --web)`,
    );
    return { configPath: opts.configPath, launchChat: false, completed: false, saved: false };
  }

  // serve start 对 Web UI 是 soft 失败（dist 缺失/端口占用只告警、退出码仍 0）——
  // 这里补一次实测，否则会打开一个打不开的页面还宣称成功。
  const webState = await probeWebUiState(webPort, {
    waitMs: 8000,
    host: resolveWebUiProbeHost(opts.configPath),
  });
  if (webState !== 'ours') {
    console.log(
      webState === 'foreign'
        ? zh
          ? `⚠️  端口 ${webPort} 上已有别的程序/另一个 OCTOPI_HOME 的 Web UI 在监听，向导界面不是本实例的。\n   改端口后重试：在配置里设 web.port，或先 octopi webui stop。向导链接：`
          : `⚠️ Port ${webPort} is already serving something else (another instance's Web UI).\n   Change web.port or run octopi webui stop, then retry. Wizard link:`
        : zh
          ? `⚠️  Web UI 未启动成功（serve start 对 Web UI 失败是容错的）。\n   稍后可运行：octopi webui start，然后用这条链接进入向导：`
          : `⚠️ Web UI did not start (serve start tolerates Web UI failures).\n   Start it later with: octopi webui start, then open the wizard link:`,
    );
    console.log(`   ${setupWizardUrl(setupTok.token, webPort, 'localhost')}`);
    return { configPath: opts.configPath, launchChat: false, completed: false, saved: false };
  }

  const target = setupWizardUrl(setupTok.token, webPort, 'localhost');
  console.log(zh ? `🌐 打开 Web 向导：${target}` : `🌐 Opening the Web wizard: ${target}`);
  openBrowser(target);
  // 用户要的是 Web 向导，不是终端对话——不接力 chatCommand
  return { configPath: opts.configPath, launchChat: false, completed: true, saved: false };
}

/**
 * 跑 onboarding 向导（CLI 渲染）。
 *
 * @param opts - 运行选项
 * @returns 向导结果（无 secret）
 */
export async function runOnboardingWizard(opts: RunOnboardingOptions): Promise<OnboardingResult> {
  if (opts.webRequested) {
    closePrompts();
    return await runWebHandoff(opts);
  }
  try {
    if (opts.yes) return await runNonInteractive(opts);
    return await runInteractive(opts);
  } finally {
    closePrompts();
  }
}
