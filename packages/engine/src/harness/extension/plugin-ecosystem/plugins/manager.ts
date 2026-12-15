import { getOctopiHome } from '../../../../paths.js';
import type { PluginLoaderConfig, LoadedPlugin, PluginDiagnostic, PluginEntryConfig } from './loader.js';
import { PluginLoader } from './loader.js';
import { validatePluginConfig, type JsonSchema } from './manifest.js';
import type { PluginCommandRecord, PluginToolRecord, PluginServiceRecord, PluginProviderRecord, PluginChannelRecord } from './contribution-registry.js';
import { PluginHookAdapter, type HookExecutionHost } from '../hooks/adapter.js';
import { HookAuditJournal } from '../hooks/journal.js';
import { resolveHitlOutcome, type HitlAskResult, type HitlOutcome } from '../../../governance/human-in-the-loop/decision-cache.js';
import type {
  ExtensionHookPort,
  HookAuditRecord,
  HookToolApproval,
  HookToolEvent,
} from '../hooks/types.js';

/** Host-owned manager; the author SDK never receives this object. */
export class PluginManager {
  private loader: PluginLoader;
  private readonly hookJournal: HookAuditJournal;
  private readonly hookPort: ExtensionHookPort;
  private approvalSink?: (event: HookToolEvent, request: Readonly<HookToolApproval>) => Promise<HitlAskResult>;

  constructor(config?: PluginLoaderConfig) {
    this.loader = new PluginLoader(config ?? { loadPaths: [] });
    this.hookJournal = new HookAuditJournal(() => `${getOctopiHome()}/audit`);
    const host: HookExecutionHost = {
      getHooks: () => this.loader.contributions.getHooks(),
      getPluginConfig: (pluginId) => this.getHookConfig(pluginId),
      recordHook: (record) => this.recordHook(record),
      approveToolCall: (event, request, pluginId) => this.approveToolCall(event, request, pluginId),
    };
    this.hookPort = new PluginHookAdapter(host);
  }

  getDiagnostics(): PluginDiagnostic[] { return this.loader.getDiagnostics(); }
  async discover(): Promise<LoadedPlugin[]> { return this.loader.discover(); }
  getAllPlugins(): LoadedPlugin[] { return this.loader.getAllPlugins(); }
  getRegisteredIds(): string[] { return this.loader.getRegisteredIds(); }
  getPlugin(id: string): LoadedPlugin | undefined { return this.loader.getPlugin(id); }

  /** Narrow interception Port for Harness/Gateway consumers, not the whole Manager. */
  getHookPort(): ExtensionHookPort { return this.hookPort; }

  /** Shared append-only audit sink for Host service lifecycle records. */
  getHookAudit(): HookAuditJournal { return this.hookJournal; }

  /** Install the Host's existing high-risk HITL channel; no channel fails closed. */
  setToolApprovalSink(sink: (event: HookToolEvent, request: Readonly<HookToolApproval>) => Promise<HitlAskResult>): void {
    this.approvalSink = sink;
  }

  getTools(includeOptional = false): PluginToolRecord[] {
    return this.loader.contributions.getTools().filter((tool) => includeOptional || !tool.optional);
  }

  getCommands(): PluginCommandRecord[] { return this.loader.contributions.getCommands(); }
  getServices(): PluginServiceRecord[] { return this.loader.contributions.getServices(); }

  getProviders(): PluginProviderRecord[] { return this.loader.contributions.getProviders(); }

  getChannels(): PluginChannelRecord[] { return this.loader.contributions.getChannels(); }

  /** Resolve a published provider factory by its globally unique contribution id. */
  resolveProviderFactory(ref: string): PluginProviderRecord | undefined {
    return this.loader.contributions.getProviders().find((provider) => provider.id === ref);
  }

  /** Resolve a published channel factory by its globally unique contribution id. */
  resolveChannelFactory(ref: string): PluginChannelRecord | undefined {
    return this.loader.contributions.getChannels().find((channel) => channel.id === ref);
  }

  /**
   * Secret-marked option keys declared by a contribution's manifest
   * (`secretOptions`), for config echo redaction.
   *
   * @param kind - 'provider' or 'channel'
   * @param ref - Contribution id
   * @returns Declared secret option keys (empty when undeclared/unknown)
   */
  getContributionSecretOptions(kind: 'provider' | 'channel', ref: string): string[] | null {
    const record =
      kind === 'provider'
        ? this.resolveProviderFactory(ref)
        : this.resolveChannelFactory(ref);
    // Unknown contribution → null: the caller must fail closed (mask all)
    // instead of echoing options whose secret keys cannot be determined.
    if (!record) return null;
    return this.loader.contributions.getPlugin(record.pluginId)?.manifest.secretOptions ?? [];
  }

  /**
   * Contribution config schema（arch/plugins-distribution.md §3「schema 三消费」）：
   * 表单渲染与写路径校验共用的形状声明。channel 贡献描述 channels[].options；
   * provider/tool 贡献描述插件业务配置。
   *
   * @param kind - 'provider' or 'channel'
   * @param ref - Contribution id
   * @returns manifest configSchema（未知贡献返回 null = 调用方跳过校验/降级 JSON 表单）
   */
  getContributionConfigSchema(kind: 'provider' | 'channel', ref: string): JsonSchema | null {
    const record =
      kind === 'provider'
        ? this.resolveProviderFactory(ref)
        : this.resolveChannelFactory(ref);
    if (!record) return null;
    return this.loader.contributions.getPlugin(record.pluginId)?.manifest.configSchema ?? null;
  }

  /**
   * 渠道 options 写路径校验（schema 三消费②）：按贡献 manifest `configSchema`
   * fail-loud。未知贡献放行（配置可先于插件就位）；schema 存在即过 Ajv——
   * 「空壳」（无约束的 `{type:'object'}`）天然全过，但 `additionalProperties:false`
   * / `required` 等显式约束必须生效（review M5：勿以空壳早退绕过拒绝语义）。
   *
   * @param ref - Channel contribution id
   * @param options - 待写入的 options
   * @throws schema 违例（Ajv details）
   */
  validateContributionOptions(ref: string, options: Record<string, unknown>): void {
    const record = this.resolveChannelFactory(ref);
    if (!record) return;
    const manifest = this.loader.contributions.getPlugin(record.pluginId)?.manifest;
    if (!manifest) return;
    const schema = manifest.configSchema;
    if (!schema || schema.type !== 'object') return;
    validatePluginConfig(manifest, options);
  }

  /**
   * Roll back an accepted-but-never-installed instance (config-apply abort);
   * resurrects the instance it superseded in the instance tables.
   *
   * @param instance - The instance the Host validated but never routed to
   */
  discardInstance(instance: object): void {
    this.loader.contributions.discardInstance(instance);
  }

  /**
   * Logical instance retirement at Host routing removal (physical dispose
   * remains the backstop).
   *
   * @param instance - The instance the Host stopped routing to
   */
  retireInstance(instance: object): void {
    this.loader.contributions.retireInstance(instance);
  }

  getCommandSessionOps(pluginId: string, name: string): PluginCommandRecord['sessionOps'] | undefined {
    const command = this.loader.contributions.getCommands().find(
      (candidate) => candidate.pluginId === pluginId &&
        candidate.name.replace(/^\/+/, '').toLowerCase() === name,
    );
    if (!command) return undefined;
    const manifest = this.loader.contributions.getPlugin(pluginId)?.manifest;
    const declared = manifest?.contributes?.commands?.find((candidate) => candidate.name === command.name);
    if (!declared) return undefined;
    return [...(declared.sessionOps ?? [])];
  }

  private getHookConfig(pluginId: string): PluginEntryConfig | undefined {
    return this.loader.getPluginConfig(pluginId);
  }

  private async recordHook(record: HookAuditRecord): Promise<void> {
    await this.hookJournal.append(record);
  }

  private async approveToolCall(
    event: HookToolEvent,
    request: Readonly<HookToolApproval>,
    pluginId: string,
  ): Promise<HitlOutcome> {
    if (!this.approvalSink) {
      return {
        allowed: false,
        decision: 'deny',
        timedOut: false,
        denyReason: 'no_channel',
        denyDetail: 'No Host approval channel is configured for before_tool_call',
      };
    }
    const sink = this.approvalSink;
    // SEC-7 single model: the engine remembers approve_session / approve_always
    // (the Host must not cache), so the scope the human chose is actually honored.
    return resolveHitlOutcome({
      channel: 'plugin_hook',
      // Key = asking policy identity + tool name: a session/always grant must never
      // silently satisfy another plugin's approval question for the same tool.
      // Accepted residual semantics: the grant is tool-level, not argument-level —
      // later parameter variants of the same tool+plugin ride the same decision
      // (same contract as the builtin high_risk channel's tool-name key).
      key: `${pluginId}:${event.toolName}`,
      sessionId: event.sessionId,
      agentId: event.agentId,
      ask: async () => {
        try {
          return await sink(event, request);
        } catch (error) {
          // Channel failure is a denial source, never a human rejection and never an allow.
          return {
            decision: 'deny',
            denyReason: 'channel_error',
            denyDetail: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
  }
}
