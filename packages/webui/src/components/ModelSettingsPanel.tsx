/**
 * ModelSettingsPanel — 模型配置面板（arch/config-hot-reload.md §6，P1）
 *
 * provider 预设卡片 → 表单预填（可改）→ 测试连通/拉取模型清单 → 保存即热生效。
 * 预设是生成器/表单默认值：保存产物是 octopi.json 标准配置，无运行时新概念。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  OctopiClient,
  type ConfigApplyResultDto,
  type ConfigModelsViewDto,
  type ModelCapabilityTestResultDto,
  type ModelPresetDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT, useLang } from '../i18n/react';
import { t as tStatic, type MessageKey } from '../i18n/core';
import { modelAcceptsInput, type ModelInputType } from '@octopi-agent/core/types/agent-definition';
import {
  resolveEmbeddingRequestUrl,
  resolveRerankRequestUrl,
  resolveSystemOneRequestUrl,
} from '@octopi-agent/engine/harness/capabilities/model-clients/endpoint-url.js';
import { hasDecisionClue } from '@octopi-agent/engine/harness/capabilities/model-clients/systemone-from-models.js';

interface ModelRow {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: string;
  maxTokens: string;
  temperature: string;
  /** 输入模态（可编辑；未声明 = 纯文本，判据同 core modelAcceptsInput） */
  input?: InputKind[];
}

interface ProviderForm {
  name: string;
  baseUrl: string;
  /** 协议族（api+plugin 可叠加：plugin 在协议族上做方言；纯内置 provider 只有 api） */
  api?: 'openai-completions' | 'anthropic-messages';
  /** 插件 Provider 贡献 id（UI 不编辑、透传保留防保存丢数据） */
  plugin?: string;
  /** 插件旋钮（UI 不编辑、透传保留） */
  options?: Record<string, unknown>;
  apiKey: string;
  timeoutSeconds: string;
  models: ModelRow[];
  /** 当前选中的接入方式（仅新建态有意义：换方式＝重新加载预设默认值） */
  accessModeId?: string;
}

interface LevelRow {
  name: string;
  primary: string;
  fallback: string;
}

const EMPTY_FORM: ProviderForm = {
  name: '',
  baseUrl: '',
  api: 'openai-completions',
  apiKey: '',
  timeoutSeconds: '',
  models: [],
};

/** 输入模态勾选项（固定顺序 = 序列化顺序；值域镜像 core ModelInputType） */
const INPUT_KINDS: readonly InputKind[] = ['text', 'image', 'audio', 'video'];
type InputKind = ModelInputType;

const INPUT_LABEL_KEYS: Record<InputKind, MessageKey> = {
  text: 'modelSettings.inputText',
  image: 'modelSettings.inputImage',
  audio: 'modelSettings.inputAudio',
  video: 'modelSettings.inputVideo',
};

function modelRowFromPreset(m: ModelPresetDto['models'][number]): ModelRow {
  return {
    id: m.id,
    name: m.name,
    reasoning: m.reasoning ?? false,
    contextWindow: m.contextWindow != null ? String(m.contextWindow) : '',
    maxTokens: m.maxTokens != null ? String(m.maxTokens) : '',
    temperature: '',
    input: m.input ? [...m.input] : undefined,
  };
}

function modelRowFromUnknown(m: Record<string, unknown>): ModelRow {
  return {
    id: String(m.id ?? ''),
    name: String(m.name ?? m.id ?? ''),
    reasoning: Boolean(m.reasoning),
    contextWindow: m.contextWindow != null ? String(m.contextWindow) : '',
    maxTokens: m.maxTokens != null ? String(m.maxTokens) : '',
    temperature: m.temperature != null ? String(m.temperature) : '',
    input: Array.isArray(m.input) ? [...(m.input as InputKind[])] : undefined,
  };
}

/** 接入方式的本地化展示名（缺省回落 label；品牌名常两语同形） */
function modeLabel(
  lang: string,
  labels: Record<string, string> | undefined,
  fallback: string,
): string {
  if (!labels) return fallback;
  return labels[lang] ?? labels.zh ?? fallback;
}

/** 数字字段解析：空串→undefined；非数字抛错（防 NaN 落盘） */
function parseNumberField(value: string, label: string): number | undefined {
  if (!value.trim()) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(tStatic('modelSettings.numberMustBeNumber', { label, value }));
  return n;
}

/** 表单 → provider 配置片段（空可选字段不落盘） */
function formToProviderConfig(form: ProviderForm): Record<string, unknown> {
  const models = form.models
    .filter((m) => m.id.trim().length > 0)
    .map((m) => {
      const entry: Record<string, unknown> = { id: m.id.trim() };
      if (m.name.trim()) entry.name = m.name.trim();
      if (m.reasoning) entry.reasoning = true;
      const contextWindow = parseNumberField(m.contextWindow, 'contextWindow');
      if (contextWindow != null) entry.contextWindow = contextWindow;
      const maxTokens = parseNumberField(m.maxTokens, 'maxTokens');
      if (maxTokens != null) entry.maxTokens = maxTokens;
      const temperature = parseNumberField(m.temperature, 'temperature');
      if (temperature != null) entry.temperature = temperature;
      if (m.input !== undefined) entry.input = [...m.input];
      return entry;
    });
  const cfg: Record<string, unknown> = {
    baseUrl: form.baseUrl.trim(),
    models,
  };
  if (form.plugin !== undefined) {
    // 插件 provider：透传 plugin/options（api 若有也透传——api+plugin 叠加为方言
    // 接线）；UI 不编辑其旋钮
    cfg.plugin = form.plugin;
    if (form.api !== undefined) cfg.api = form.api;
    if (form.options !== undefined) cfg.options = form.options;
  } else {
    cfg.api = form.api ?? 'openai-completions';
  }
  if (form.apiKey.trim()) cfg.apiKey = form.apiKey.trim();
  if (form.timeoutSeconds.trim()) cfg.timeoutSeconds = parseNumberField(form.timeoutSeconds, 'timeoutSeconds');
  return cfg;
}

/**
 * 向量模型表单（models.embedding）— 独立填写，不引用 provider。
 *
 * 引用 provider 的隐患：provider 一换接入方式（如 coding-plan），embedding
 * 会静默跟着换端点，而 plan 端点通常没有 /embeddings，且多数订阅额度
 * 明确禁止后端脚本调用。因此这里要求独立的 baseUrl / apiKey。
 *
 * 签名字段只用于「是否换了向量空间」的判断，变更时提示全量重建。
 */
interface EmbeddingForm {
  enabled: boolean;
  type: 'openai' | 'ollama' | 'http';
  model: string;
  baseUrl: string;
  apiKey: string;
  dimensions: string;
  maxBatchSize: string;
  timeoutMs: string;
  path: string;
  apiKeyHeader: string;
  apiKeyPrefix: string;
  vectorEngine: 'auto' | 'js' | 'sqlite-vec';
  supportsBatch: boolean;
}

const EMPTY_EMBEDDING_FORM: EmbeddingForm = {
  enabled: true,
  type: 'openai',
  model: '',
  baseUrl: '',
  apiKey: '',
  dimensions: '',
  maxBatchSize: '',
  timeoutMs: '',
  path: '',
  apiKeyHeader: '',
  apiKeyPrefix: '',
  vectorEngine: 'auto',
  supportsBatch: true,
};

/** 视图 DTO → 表单（apiKey 不回显明文，留空=保留现有） */
function embeddingFormFromView(view: ConfigModelsViewDto['embedding']): EmbeddingForm {
  if (!view) return EMPTY_EMBEDDING_FORM;
  return {
    enabled: view.enabled !== false,
    type:
      view.type === 'ollama' ? 'ollama' : view.type === 'http' || view.type === 'custom' ? 'http' : 'openai',
    model: String(view.model ?? ''),
    baseUrl: String(view.baseUrl ?? ''),
    apiKey: '',
    dimensions: view.dimensions != null ? String(view.dimensions) : '',
    maxBatchSize: view.maxBatchSize != null ? String(view.maxBatchSize) : '',
    timeoutMs: view.timeoutMs != null ? String(view.timeoutMs) : '',
    path: String(view.path ?? ''),
    apiKeyHeader: String(view.apiKeyHeader ?? ''),
    apiKeyPrefix: String(view.apiKeyPrefix ?? ''),
    vectorEngine:
      view.vectorEngine === 'js' ? 'js' : view.vectorEngine === 'sqlite-vec' ? 'sqlite-vec' : 'auto',
    supportsBatch: view.supportsBatch !== false,
  };
}

/** 表单 → 配置片段（空可选字段不落盘；apiKey 留空则整个键不写＝保留现有） */
function embeddingFormToConfig(form: EmbeddingForm): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    type: form.type,
    model: form.model.trim(),
  };
  if (!form.enabled) cfg.enabled = false;
  if (form.baseUrl.trim()) cfg.baseUrl = form.baseUrl.trim();
  if (form.apiKey.trim()) cfg.apiKey = form.apiKey.trim();
  const dimensions = parseNumberField(form.dimensions, 'dimensions');
  if (dimensions != null) cfg.dimensions = dimensions;
  const maxBatchSize = parseNumberField(form.maxBatchSize, 'maxBatchSize');
  if (maxBatchSize != null) cfg.maxBatchSize = maxBatchSize;
  const timeoutMs = parseNumberField(form.timeoutMs, 'timeoutMs');
  if (timeoutMs != null) cfg.timeoutMs = timeoutMs;
  if (form.path.trim()) cfg.path = form.path.trim();
  if (form.apiKeyHeader.trim()) cfg.apiKeyHeader = form.apiKeyHeader.trim();
  if (form.apiKeyPrefix.trim()) cfg.apiKeyPrefix = form.apiKeyPrefix.trim();
  if (form.vectorEngine !== 'auto') cfg.vectorEngine = form.vectorEngine;
  if (!form.supportsBatch) cfg.supportsBatch = false;
  return cfg;
}

/**
 * 重排模型表单（models.rerank）— 与向量模型同为共享能力分区，独立填写。
 * request 映射（request.*）留给配置文件手改；方言预设已覆盖主流服务。
 */
interface RerankForm {
  enabled: boolean;
  type: 'cohere' | 'voyage' | 'tei' | 'http';
  model: string;
  baseUrl: string;
  path: string;
  apiKey: string;
  topN: string;
  timeoutMs: string;
  apiKeyHeader: string;
  apiKeyPrefix: string;
}

const EMPTY_RERANK_FORM: RerankForm = {
  enabled: true,
  type: 'cohere',
  model: '',
  baseUrl: '',
  path: '',
  apiKey: '',
  topN: '',
  timeoutMs: '',
  apiKeyHeader: '',
  apiKeyPrefix: '',
};

/** 视图 DTO → 表单（apiKey 不回显明文，留空=保留现有） */
function rerankFormFromView(view: ConfigModelsViewDto['rerank']): RerankForm {
  if (!view) return EMPTY_RERANK_FORM;
  return {
    enabled: view.enabled !== false,
    type:
      view.type === 'voyage'
        ? 'voyage'
        : view.type === 'tei'
          ? 'tei'
          : view.type === 'http' || view.type === 'custom'
            ? 'http'
            : 'cohere',
    model: String(view.model ?? ''),
    baseUrl: String(view.baseUrl ?? ''),
    path: String(view.path ?? ''),
    apiKey: '',
    topN: view.topN != null ? String(view.topN) : '',
    timeoutMs: view.timeoutMs != null ? String(view.timeoutMs) : '',
    apiKeyHeader: String(view.apiKeyHeader ?? ''),
    apiKeyPrefix: String(view.apiKeyPrefix ?? ''),
  };
}

/** 表单 → 配置片段（空可选字段不落盘；apiKey 留空则整个键不写＝保留现有） */
function rerankFormToConfig(form: RerankForm): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    type: form.type,
    model: form.model.trim(),
  };
  if (!form.enabled) cfg.enabled = false;
  if (form.baseUrl.trim()) cfg.baseUrl = form.baseUrl.trim();
  if (form.path.trim()) cfg.path = form.path.trim();
  if (form.apiKey.trim()) cfg.apiKey = form.apiKey.trim();
  const topN = parseNumberField(form.topN, 'topN');
  if (topN != null) cfg.topN = topN;
  const timeoutMs = parseNumberField(form.timeoutMs, 'timeoutMs');
  if (timeoutMs != null) cfg.timeoutMs = timeoutMs;
  if (form.apiKeyHeader.trim()) cfg.apiKeyHeader = form.apiKeyHeader.trim();
  if (form.apiKeyPrefix.trim()) cfg.apiKeyPrefix = form.apiKeyPrefix.trim();
  return cfg;
}

/**
 * 决策模型表单（models.decision）— 与向量/重排同为共享能力分区，独立填写。
 * 协议单一（TypeSafe System One）：平台差异用 Path / 请求头（headers 请手改配置文件）。
 */
interface DecisionForm {
  enabled: boolean;
  model: string;
  baseUrl: string;
  path: string;
  apiKey: string;
  maxQuestions: string;
  timeoutMs: string;
  apiKeyHeader: string;
  apiKeyPrefix: string;
}

const EMPTY_DECISION_FORM: DecisionForm = {
  enabled: true,
  model: '',
  baseUrl: '',
  path: '',
  apiKey: '',
  maxQuestions: '',
  timeoutMs: '',
  apiKeyHeader: '',
  apiKeyPrefix: '',
};

/** 视图 DTO → 表单（apiKey 不回显明文，留空=保留现有） */
function decisionFormFromView(view: ConfigModelsViewDto['decision']): DecisionForm {
  if (!view) return EMPTY_DECISION_FORM;
  return {
    enabled: view.enabled !== false,
    model: String(view.model ?? ''),
    baseUrl: String(view.baseUrl ?? ''),
    path: String(view.path ?? ''),
    apiKey: '',
    maxQuestions: view.maxQuestions != null ? String(view.maxQuestions) : '',
    timeoutMs: view.timeoutMs != null ? String(view.timeoutMs) : '',
    apiKeyHeader: String(view.apiKeyHeader ?? ''),
    apiKeyPrefix: String(view.apiKeyPrefix ?? ''),
  };
}

/** 表单 → 配置片段（空可选字段不落盘；apiKey 留空则整个键不写＝保留现有） */
function decisionFormToConfig(form: DecisionForm): Record<string, unknown> {
  const cfg: Record<string, unknown> = { type: 'systemone' };
  if (!form.enabled) cfg.enabled = false;
  if (form.model.trim()) cfg.model = form.model.trim();
  if (form.baseUrl.trim()) cfg.baseUrl = form.baseUrl.trim();
  if (form.path.trim()) cfg.path = form.path.trim();
  if (form.apiKey.trim()) cfg.apiKey = form.apiKey.trim();
  const maxQuestions = parseNumberField(form.maxQuestions, 'maxQuestions');
  if (maxQuestions != null) cfg.maxQuestions = maxQuestions;
  const timeoutMs = parseNumberField(form.timeoutMs, 'timeoutMs');
  if (timeoutMs != null) cfg.timeoutMs = timeoutMs;
  if (form.apiKeyHeader.trim()) cfg.apiKeyHeader = form.apiKeyHeader.trim();
  if (form.apiKeyPrefix.trim()) cfg.apiKeyPrefix = form.apiKeyPrefix.trim();
  return cfg;
}

/** 409 冲突（乐观锁）：文件被外部修改 → 提示并重载（#7 冲突可恢复） */
function isConflictError(err: unknown): boolean {
  return err instanceof Error && /HTTP 409/.test(err.message);
}

/**
 * API Key 形似 URL（Base URL 串进密钥框的经典误填，曾致 decision 401：
 * 密钥成了 url 而校验只查非空）——三分区保存/测试前统一拦截。
 */
function apiKeyLooksLikeUrl(v: string): boolean {
  return /^https?:\/\//i.test(v.trim());
}

/** 表单已建模键（保存时由表单值接管）；apiKey 永不从视图回写（脱敏占位绝不落盘） */
const EMBEDDING_FORM_KEYS = [
  'enabled', 'type', 'model', 'baseUrl', 'apiKey', 'dimensions', 'maxBatchSize',
  'timeoutMs', 'path', 'apiKeyHeader', 'apiKeyPrefix', 'supportsBatch', 'vectorEngine',
] as const;
const RERANK_FORM_KEYS = [
  'enabled', 'type', 'model', 'baseUrl', 'apiKey', 'path', 'topN', 'timeoutMs',
  'apiKeyHeader', 'apiKeyPrefix',
] as const;
const DECISION_FORM_KEYS = [
  'enabled', 'type', 'model', 'baseUrl', 'apiKey', 'path', 'maxQuestions', 'timeoutMs',
  'apiKeyHeader', 'apiKeyPrefix',
] as const;

/**
 * 保存合并（防保存丢数据）：视图里表单未建模的键（provider/headers/request 等）
 * 原样透传，表单显式字段覆盖其上；apiKey 永不从视图回写。
 */
function mergeExtras(
  view: Record<string, unknown> | null | undefined,
  cfg: Record<string, unknown>,
  known: readonly string[],
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(view ?? {})) {
    if (k !== 'apiKey' && !known.includes(k)) extras[k] = v;
  }
  return { ...extras, ...cfg };
}

export function ModelSettingsPanel() {
  const t = useT();
  const [lang] = useLang();
  const client = useMemo(
    () => new OctopiClient({ baseUrl: resolveDefaultBase(), apiKey: getConsoleKey() || undefined, registryToken: getRegistryToken() || undefined }),
    [],
  );

  const [view, setView] = useState<ConfigModelsViewDto | null>(null);
  const [presets, setPresets] = useState<ModelPresetDto[]>([]);
  const [selected, setSelected] = useState<string | null>(null); // provider 名；'__new__' 新建
  const [form, setForm] = useState<ProviderForm>(EMPTY_FORM);
  const [levels, setLevels] = useState<LevelRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [embedding, setEmbedding] = useState<EmbeddingForm>(EMPTY_EMBEDDING_FORM);
  const [embeddingConfigured, setEmbeddingConfigured] = useState(false);
  const [rerank, setRerank] = useState<RerankForm>(EMPTY_RERANK_FORM);
  const [rerankConfigured, setRerankConfigured] = useState(false);
  const [decision, setDecision] = useState<DecisionForm>(EMPTY_DECISION_FORM);
  const [decisionConfigured, setDecisionConfigured] = useState(false);
  const [embeddingTest, setEmbeddingTest] = useState<string | null>(null);
  const [rerankTest, setRerankTest] = useState<string | null>(null);
  const [decisionTest, setDecisionTest] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [modelsView, presetList] = await Promise.all([
        client.getConfigModels(),
        client.getModelPresets(),
      ]);
      setView(modelsView);
      setPresets(presetList);
      // 向量模型：视图为 null 表示未配置（检索走纯关键词）
      setEmbedding(embeddingFormFromView(modelsView.embedding));
      setEmbeddingConfigured(modelsView.embedding !== null);
      // 重排模型：视图为 null 表示未配置（检索维持融合排序）
      setRerank(rerankFormFromView(modelsView.rerank));
      setRerankConfigured(modelsView.rerank !== null);
      // 决策模型：视图为 null 表示未配置（微决策走现有路径）
      setDecision(decisionFormFromView(modelsView.decision));
      setDecisionConfigured(modelsView.decision !== null);
      setEmbeddingTest(null);
      setRerankTest(null);
      setDecisionTest(null);
      setLevels(
        Object.entries(modelsView.level ?? {}).map(([name, lv]) => {
          const v = lv as { primary?: string; fallback?: string[] };
          return {
            name,
            primary: v.primary ?? '',
            fallback: (v.fallback ?? []).join(', '),
          };
        }),
      );
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const activePreset = useMemo(
    () => (selected === '__new__' ? presets.find((p) => p.id === form.name) : undefined),
    [selected, presets, form.name],
  );
  const activeMode = activePreset?.accessModes?.find((m) => m.id === (form.accessModeId ?? 'standard'));
  // 适配插件状态（编辑既有条目时服务端归因；新建/未知不猜）——跳过+归因方案的配置页警告。
  // 按 selected（真实条目）查而非 form.name：改名不应静默丢警告；plugin 值已改（未保存）
  // 时状态不可知——如实不显示，不拿旧插件的状态冒充新值的状态（评审 m1）
  const activePluginState = useMemo(() => {
    if (form.plugin === undefined || selected === '__new__') return undefined;
    const saved = view?.providers.find((p) => p.name === selected);
    if (!saved || saved.plugin !== form.plugin) return undefined;
    return saved.pluginState;
  }, [view, selected, form.plugin]);

  const selectProvider = (name: string | null) => {
    setSelected(name);
    setTestResult(null);
    setError(null);
    setNotice(null);
    if (!name) {
      setForm(EMPTY_FORM);
      return;
    }
    if (name === '__new__') {
      setForm(EMPTY_FORM);
      return;
    }
    const provider = view?.providers.find((p) => p.name === name);
    if (!provider) return;
    setForm({
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: provider.api === 'anthropic-messages' ? 'anthropic-messages' : provider.api === 'openai-completions' ? 'openai-completions' : undefined,
      plugin: provider.plugin,
      options: provider.options,
      apiKey: '', // 不回显明文；留空 = 保留现有值
      timeoutSeconds: provider.timeoutSeconds != null ? String(provider.timeoutSeconds) : '',
      models: provider.models.map(modelRowFromUnknown),
    });
  };

  /** 按接入方式加载预设默认值（未给字段回落 standard，规则与服务端同源） */
  const applyPresetMode = (preset: ModelPresetDto, modeId: string) => {
    const modes = preset.accessModes ?? [];
    const mode = modes.find((m) => m.id === modeId) ?? modes[0];
    const models = mode?.models ?? preset.models;
    setForm((prev) => ({
      ...prev,
      name: preset.id,
      baseUrl: mode?.baseUrl ?? preset.baseUrl,
      api: mode?.api ?? preset.api,
      // 插件路由透传（api+plugin 可叠加；无 plugin 时保存走 api 分支）
      plugin: mode?.plugin ?? preset.plugin,
      apiKey: (mode?.apiKeyEnvHint ?? preset.apiKeyEnvHint)
        ? `\${${mode?.apiKeyEnvHint ?? preset.apiKeyEnvHint}}`
        : '',
      timeoutSeconds: '',
      models: models.map(modelRowFromPreset),
      accessModeId: mode?.id ?? 'standard',
    }));
  };

  const applyPreset = (preset: ModelPresetDto) => {
    const first = preset.accessModes?.[0];
    applyPresetMode(preset, first?.id ?? 'standard');
  };

  const noticeForApply = (result: ConfigApplyResultDto): string => {
    const scope =
      result.applied === 'hot'
        ? t('modelSettings.appliedHot')
        : result.affectedAgents.length > 0
          ? t('modelSettings.savedAffected', { agents: result.affectedAgents.join(', ') })
          : t('modelSettings.saved');
    return scope;
  };

  /** 写操作错误统一处理：409 冲突 → 重载最新内容让用户重新确认（乐观锁可恢复） */
  const handleWriteError = async (err: unknown): Promise<void> => {
    if (isConflictError(err)) {
      setError(t('modelSettings.conflictReloaded'));
      await reload();
    } else {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveProvider = async () => {
    if (!form.name.trim()) {
      setError(t('modelSettings.nameRequired'));
      return;
    }
    if (!form.baseUrl.trim()) {
      setError(t('modelSettings.baseUrlRequired'));
      return;
    }
    if (form.models.length === 0) {
      setError(t('modelSettings.modelsRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cfg = formToProviderConfig(form);
      // 编辑且 apiKey 留空：保留现有值（不把「空」写回）
      if (selected && selected !== '__new__' && !form.apiKey.trim()) {
        delete cfg.apiKey;
      }
      const result = await client.upsertModelProvider(form.name.trim(), cfg, view?.hash ?? '');
      setNotice(noticeForApply(result));
      setSelected(form.name.trim());
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async () => {
    if (!selected || selected === '__new__') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.deleteModelProvider(selected, view?.hash ?? '');
      setNotice(noticeForApply(result));
      setSelected(null);
      setForm(EMPTY_FORM);
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const testProvider = async () => {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await client.testModelProvider(form.name.trim() || 'test', formToProviderConfig(form));
      if (result.ok) {
        // degraded = 端点没有模型清单接口，探测已用最小对话请求确认连通；
        // 此时 models 是「已配置清单」回填，不能说成「发现了 N 个模型」。
        setTestResult(
          result.degraded
            ? t('modelSettings.testOkDegraded')
            : t('modelSettings.testOk', { count: result.models.length }),
        );
        // 拉取式发现：未声明的模型合并进表单（已有的不动）
        setForm((prev) => {
          const known = new Set(prev.models.map((m) => m.id));
          const merged = [
            ...prev.models,
            ...result.models
              .filter((m) => !known.has(m.id))
              .map((m) => ({ id: m.id, name: m.name ?? m.id, reasoning: false, contextWindow: '', maxTokens: '', temperature: '' })),
          ];
          return { ...prev, models: merged };
        });
      } else {
        setTestResult(
          t('modelSettings.testFailed', { error: result.error ?? t('modelSettings.unknownError') }),
        );
      }
    } catch (err) {
      setTestResult(
        t('modelSettings.testFailed', { error: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const saveLevels = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const level: Record<string, { primary: string; fallback?: string[] }> = {};
      for (const row of levels) {
        if (!row.name.trim()) continue;
        level[row.name.trim()] = {
          primary: row.primary.trim(),
          ...(row.fallback.trim()
            ? { fallback: row.fallback.split(',').map((s) => s.trim()).filter(Boolean) }
            : {}),
        };
      }
      const result = await client.updateModelLevels(level, view?.hash ?? '');
      setNotice(noticeForApply(result));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const updateModelRow = (index: number, patch: Partial<ModelRow>) => {
    setForm((prev) => ({
      ...prev,
      models: prev.models.map((m, i) => (i === index ? { ...m, ...patch } : m)),
    }));
  };

  /**
   * 切换输入模态；至少保留一项——取消最后一个勾选不生效（未声明行保持未声明，
   * 不产生静默声明）。勾选态判据唯一走 core modelAcceptsInput。
   */
  const toggleModelInput = (index: number, kind: InputKind) => {
    setForm((prev) => ({
      ...prev,
      models: prev.models.map((m, i) => {
        if (i !== index) return m;
        const current = new Set<InputKind>(INPUT_KINDS.filter((k) => modelAcceptsInput(m.input, k)));
        if (current.has(kind)) current.delete(kind);
        else current.add(kind);
        if (current.size === 0) return m;
        return { ...m, input: INPUT_KINDS.filter((k) => current.has(k)) };
      }),
    }));
  };

  const saveEmbedding = async () => {
    if (apiKeyLooksLikeUrl(embedding.apiKey)) {
      setError(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    if (!embedding.model.trim()) {
      setError(t('modelSettings.embeddingModelRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.updateModelEmbedding(
        mergeExtras(view?.embedding, embeddingFormToConfig(embedding), EMBEDDING_FORM_KEYS),
        view?.hash ?? '',
      );
      // 该接口恒返回 restart-required：不谎报已生效
      setNotice(t('modelSettings.embeddingSavedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const clearEmbedding = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.clearModelEmbedding(view?.hash ?? '');
      setNotice(t('modelSettings.embeddingClearedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  /** embedding 字段更新（受控表单）；改动即清旧测试结果（防陈旧「✓ 连通成功」误导） */
  const setEmb = (patch: Partial<EmbeddingForm>) => {
    setEmbedding((p) => ({ ...p, ...patch }));
    setEmbeddingTest(null);
  };

  /** rerank 字段更新（受控表单） */
  const setRer = (patch: Partial<RerankForm>) => {
    setRerank((p) => ({ ...p, ...patch }));
    setRerankTest(null);
  };

  const saveRerank = async () => {
    if (apiKeyLooksLikeUrl(rerank.apiKey)) {
      setError(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    if (!rerank.model.trim()) {
      setError(t('modelSettings.rerankModelRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.updateModelRerank(
        mergeExtras(view?.rerank, rerankFormToConfig(rerank), RERANK_FORM_KEYS),
        view?.hash ?? '',
      );
      // 该接口恒返回 restart-required：不谎报已生效
      setNotice(t('modelSettings.rerankSavedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const clearRerank = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.clearModelRerank(view?.hash ?? '');
      setNotice(t('modelSettings.rerankClearedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  /** decision 字段更新（受控表单） */
  const setDec = (patch: Partial<DecisionForm>) => {
    setDecision((p) => ({ ...p, ...patch }));
    setDecisionTest(null);
  };

  const saveDecision = async () => {
    if (apiKeyLooksLikeUrl(decision.apiKey)) {
      setError(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    // 启用判据单源 hasDecisionClue（含 provider 线索）；仅关闭启用态允许无线索保存
    if (
      decision.enabled &&
      !hasDecisionClue({
        model: decision.model,
        baseUrl: decision.baseUrl,
        provider: view?.decision?.provider,
      })
    ) {
      setError(t('modelSettings.decisionConfigRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.updateModelDecision(
        mergeExtras(view?.decision, decisionFormToConfig(decision), DECISION_FORM_KEYS),
        view?.hash ?? '',
      );
      // 该接口恒返回 restart-required：不谎报已生效
      setNotice(t('modelSettings.decisionSavedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  const clearDecision = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await client.clearModelDecision(view?.hash ?? '');
      setNotice(t('modelSettings.decisionClearedRestart'));
      await reload();
    } catch (err) {
      await handleWriteError(err);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 共享能力分区连通测试统一执行（结果文案：成功带实际返回摘要 / 失败带原因）。
   * 不落盘——后端用表单当前值真发一次最小请求（apiKey 缺省回落已存值）。
   */
  const runCapabilityTest = async (
    call: () => Promise<ModelCapabilityTestResultDto>,
    setResult: (text: string | null) => void,
  ) => {
    setBusy(true);
    setResult(null);
    // 清掉顶部旧提示：避免「顶部红条报错 + 分区成功」同屏
    setError(null);
    setNotice(null);
    try {
      const result = await call();
      setResult(
        result.ok
          ? result.detail
            ? t('modelSettings.testPassed', { detail: result.detail })
            : t('modelSettings.testPassedNoDetail')
          : t('modelSettings.testFailed', { error: result.error ?? t('modelSettings.unknownError') }),
      );
    } catch (err) {
      setResult(
        t('modelSettings.testFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const testEmbedding = () => {
    if (apiKeyLooksLikeUrl(embedding.apiKey)) {
      setEmbeddingTest(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    void runCapabilityTest(
      () =>
        client.testModelEmbedding(
          mergeExtras(view?.embedding, embeddingFormToConfig(embedding), EMBEDDING_FORM_KEYS),
        ),
      setEmbeddingTest,
    );
  };

  const testRerank = () => {
    if (apiKeyLooksLikeUrl(rerank.apiKey)) {
      setRerankTest(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    void runCapabilityTest(
      () =>
        client.testModelRerank(
          mergeExtras(view?.rerank, rerankFormToConfig(rerank), RERANK_FORM_KEYS),
        ),
      setRerankTest,
    );
  };

  const testDecision = () => {
    if (apiKeyLooksLikeUrl(decision.apiKey)) {
      setDecisionTest(t('modelSettings.apiKeyLooksLikeUrl'));
      return;
    }
    void runCapabilityTest(
      () =>
        client.testModelDecision(
          mergeExtras(view?.decision, decisionFormToConfig(decision), DECISION_FORM_KEYS),
        ),
      setDecisionTest,
    );
  };

  return (
    <div className="set-panel">
      <div className="set-header">
        <h2>{t('modelSettings.title')}</h2>
        <span className="small muted">{t('modelSettings.subtitle')}</span>
      </div>

      {error && <div className="set-error">{error}</div>}
      {notice && <div className="set-notice">{notice}</div>}

      <div className="set-body">
        <aside className="set-list">
          <button type="button" className="btn-secondary small" onClick={() => selectProvider('__new__')}>
            {t('modelSettings.newProvider')}
          </button>
          {(view?.providers ?? []).map((p) => (
            <button
              key={p.name}
              type="button"
              className={selected === p.name ? 'set-item set-item-active' : 'set-item'}
              onClick={() => selectProvider(p.name)}
            >
              <span className="mono">{p.name}</span>
              <span className="small muted">
                {t(
                  p.apiKey.configured
                    ? 'modelSettings.providerSummaryKeyed'
                    : 'modelSettings.providerSummary',
                  { count: p.models.length },
                )}
              </span>
            </button>
          ))}
        </aside>

        <section className="set-form">
          {selected === '__new__' && (
            <div className="set-presets">
              <div className="small muted">{t('modelSettings.presetHint')}</div>
              <div className="set-preset-grid">
                {presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="set-preset-card"
                    onClick={() => applyPreset(preset)}
                    title={preset.docsUrl}
                  >
                    <strong>{preset.label}</strong>
                    <span className="small muted">
                      {preset.custom
                        ? t('modelSettings.presetCustom')
                        : t('modelSettings.presetModelCount', { count: preset.models.length })}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {selected && (
            <>
              {selected === '__new__' && activePreset && (activePreset.accessModes?.length ?? 0) > 1 && (
                // 接入方式：仅在确实有多种接入方式的预设上出现（单方式不占版面）
                <label className="set-field">
                  <span>{t('modelSettings.fieldAccessMode')}</span>
                  <select
                    className="set-input"
                    value={form.accessModeId ?? 'standard'}
                    onChange={(e) => applyPresetMode(activePreset, e.target.value)}
                  >
                    {activePreset.accessModes!.map((mode) => (
                      <option key={mode.id} value={mode.id}>
                        {modeLabel(lang, mode.labels, mode.label)}
                      </option>
                    ))}
                  </select>
                  {activeMode?.notes && (
                    <span className="small muted">{modeLabel(lang, activeMode.notes, '')}</span>
                  )}
                </label>
              )}
              <label className="set-field">
                <span>{t('modelSettings.fieldName')}</span>
                <input
                  className="set-input mono"
                  value={form.name}
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  disabled={selected !== '__new__'}
                  placeholder="openai"
                />
              </label>
              <label className="set-field">
                <span>Base URL</span>
                <input
                  className="set-input mono"
                  value={form.baseUrl}
                  onChange={(e) => setForm((p) => ({ ...p, baseUrl: e.target.value }))}
                  placeholder="https://api.openai.com/v1"
                />
              </label>
              <label className="set-field">
                <span>{t('modelSettings.fieldProtocol')}</span>
                <select
                  className="set-input"
                  value={form.api ?? 'openai-completions'}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, api: e.target.value as ProviderForm['api'] }))
                  }
                >
                  <option value="openai-completions">openai-completions</option>
                  <option value="anthropic-messages">anthropic-messages</option>
                </select>
              </label>
              <label className="set-field">
                <span>{t('modelSettings.fieldPlugin')}</span>
                <input
                  className="set-input mono"
                  list="provider-plugin-suggestions"
                  value={form.plugin ?? ''}
                  onChange={(e) => {
                    const v = e.target.value.trim();
                    setForm((p) => ({ ...p, plugin: v === '' ? undefined : v }));
                  }}
                  placeholder={t('modelSettings.fieldPluginPlaceholder')}
                />
                <datalist id="provider-plugin-suggestions">
                  <option value="deepseek" />
                  <option value="volcengine-ark" />
                  <option value="openai-compat" />
                </datalist>
              </label>
              {form.plugin !== undefined && activePluginState && activePluginState.state !== 'enabled' && (
                <div className="set-error" data-testid="plugin-state-warning">
                  <div>
                    {t(
                      activePluginState.state === 'disabled'
                        ? 'modelSettings.pluginStateDisabled'
                        : activePluginState.state === 'failed'
                          ? 'modelSettings.pluginStateFailed'
                          : 'modelSettings.pluginStateNotInstalled',
                    )}
                  </div>
                  <div>{t('modelSettings.pluginStateRecovery')}</div>
                </div>
              )}
              <label className="set-field">
                <span>API Key</span>
                <input
                  className="set-input mono"
                  value={form.apiKey}
                  onChange={(e) => setForm((p) => ({ ...p, apiKey: e.target.value }))}
                  placeholder={
                    selected !== '__new__'
                      ? view?.providers.find((p) => p.name === selected)?.apiKey.configured
                        ? t('modelSettings.apiKeyConfiguredPlaceholder', {
                            ref:
                              view.providers.find((p) => p.name === selected)?.apiKey.ref ??
                              'literal',
                          })
                        : t('modelSettings.apiKeyUnconfiguredPlaceholder')
                      : t('modelSettings.apiKeyNewPlaceholder')
                  }
                />
              </label>
              <label className="set-field">
                <span>{t('modelSettings.fieldTimeout')}</span>
                <input
                  className="set-input"
                  value={form.timeoutSeconds}
                  onChange={(e) => setForm((p) => ({ ...p, timeoutSeconds: e.target.value }))}
                  placeholder="60"
                />
              </label>

              <div className="set-models">
                <div className="set-models-head">
                  <span>{t('modelSettings.modelList')}</span>
                  <button type="button" className="btn-secondary small" onClick={testProvider} disabled={busy}>
                    {t('modelSettings.testAndFetch')}
                  </button>
                </div>
                {testResult && <div className="small">{testResult}</div>}
                <div className="small muted">{t('modelSettings.fieldInputHint')}</div>
                {form.models.map((m, i) => (
                  <div key={i} className="set-model-item">
                    <div className="set-model-row">
                      <input
                        className="set-input mono"
                        value={m.id}
                        onChange={(e) => updateModelRow(i, { id: e.target.value })}
                        placeholder="model id"
                      />
                      <input
                        className="set-input"
                        value={m.name}
                        onChange={(e) => updateModelRow(i, { name: e.target.value })}
                        placeholder={t('modelSettings.displayNamePlaceholder')}
                      />
                      <input
                        className="set-input"
                        value={m.contextWindow}
                        onChange={(e) => updateModelRow(i, { contextWindow: e.target.value })}
                        placeholder="context"
                      />
                      <input
                        className="set-input"
                        value={m.maxTokens}
                        onChange={(e) => updateModelRow(i, { maxTokens: e.target.value })}
                        placeholder="maxTokens"
                      />
                      <label className="small">
                        <input
                          type="checkbox"
                          checked={m.reasoning}
                          onChange={(e) => updateModelRow(i, { reasoning: e.target.checked })}
                        />
                        reasoning
                      </label>
                      <button
                        type="button"
                        className="btn-ghost small"
                        onClick={() =>
                          setForm((p) => ({ ...p, models: p.models.filter((_, j) => j !== i) }))
                        }
                      >
                        ✕
                      </button>
                    </div>
                    <div
                      className="set-model-inputs"
                      role="group"
                      aria-label={t('modelSettings.fieldInput')}
                    >
                      <span className="small muted">{t('modelSettings.fieldInput')}</span>
                      {INPUT_KINDS.map((kind) => (
                        <label key={kind} className="small">
                          <input
                            type="checkbox"
                            checked={modelAcceptsInput(m.input, kind)}
                            onChange={() => toggleModelInput(i, kind)}
                          />
                          {t(INPUT_LABEL_KEYS[kind])}
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn-ghost small"
                  onClick={() =>
                    setForm((p) => ({
                      ...p,
                      models: [...p.models, { id: '', name: '', reasoning: false, contextWindow: '', maxTokens: '', temperature: '' }],
                    }))
                  }
                >
                  {t('modelSettings.addModel')}
                </button>
              </div>

              <div className="set-actions">
                <button type="button" className="btn-secondary" onClick={saveProvider} disabled={busy}>
                  {busy ? t('modelSettings.saving') : t('modelSettings.saveAndApply')}
                </button>
                {selected !== '__new__' && presets.some((p) => p.id === selected) && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      const preset = presets.find((p) => p.id === selected);
                      if (preset) {
                        applyPreset(preset);
                        // #9 重置≠换钥：保留当前 apiKey 输入（含"留空=保留现有"语义）
                        setForm((p) => ({ ...p, name: selected ?? p.name, apiKey: p.apiKey }));
                        setNotice(
                          t('modelSettings.presetApplied', { label: preset.label }),
                        );
                      }
                    }}
                    disabled={busy}
                  >
                    {t('modelSettings.resetToPreset')}
                  </button>
                )}
                {selected !== '__new__' && (
                  <button type="button" className="btn-ghost" onClick={deleteProvider} disabled={busy}>
                    {t('modelSettings.deleteProvider')}
                  </button>
                )}
              </div>
            </>
          )}

          {!selected && <div className="small muted">{t('modelSettings.selectPrompt')}</div>}
        </section>
      </div>

      <div className="set-levels">
        <h3>{t('modelSettings.levelsTitle')}</h3>
        <div className="small muted">
          {t('modelSettings.levelsHintPrefix')}{' '}
          <span className="mono">openai/gpt-5.5</span>
          {t('modelSettings.levelsHintSuffix')}
        </div>
        {levels.map((row, i) => (
          <div key={i} className="set-level-row">
            <input
              className="set-input mono"
              value={row.name}
              onChange={(e) =>
                setLevels((prev) => prev.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)))
              }
              placeholder={t('modelSettings.levelNamePlaceholder')}
            />
            <input
              className="set-input mono"
              value={row.primary}
              onChange={(e) =>
                setLevels((prev) => prev.map((r, j) => (j === i ? { ...r, primary: e.target.value } : r)))
              }
              placeholder="primary: provider/model"
            />
            <input
              className="set-input mono"
              value={row.fallback}
              onChange={(e) =>
                setLevels((prev) => prev.map((r, j) => (j === i ? { ...r, fallback: e.target.value } : r)))
              }
              placeholder="fallback: provider/model, provider/model"
            />
            <button
              type="button"
              className="btn-ghost small"
              onClick={() => setLevels((prev) => prev.filter((_, j) => j !== i))}
            >
              ✕
            </button>
          </div>
        ))}
        <div className="set-actions">
          <button
            type="button"
            className="btn-ghost small"
            onClick={() => setLevels((prev) => [...prev, { name: '', primary: '', fallback: '' }])}
          >
            {t('modelSettings.addLevel')}
          </button>
          <button type="button" className="btn-secondary" onClick={saveLevels} disabled={busy}>
            {t('modelSettings.saveLevels')}
          </button>
        </div>
      </div>

      {/*
        向量模型（models.embedding）：与 provider 列表并列而非塞进 provider 表单。
        语义边界是「共享能力」而非「某个 provider 的附属」——memory 与 knowledge
        共用这一份配置，且要求独立填写（引用 provider 会随接入方式切换而静默失效）。
      */}
      <div className="set-levels">
        <h3>{t('modelSettings.embeddingTitle')}</h3>
        <div className="small muted">
          {t('modelSettings.embeddingHint')}
        </div>
        {/* 用户明确要求：变更模型或参数可能导致已有向量不可比，需全量重建 */}
        <div className="set-warn">{t('modelSettings.embeddingRebuildWarning')}</div>
        {!embeddingConfigured && (
          <div className="small muted">{t('modelSettings.embeddingNotConfigured')}</div>
        )}

        <div className="set-level-row">
          <label className="small" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              type="checkbox"
              checked={embedding.enabled}
              onChange={(e) => setEmb({ enabled: e.target.checked })}
            />
            {t('modelSettings.embeddingEnabled')}
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('modelSettings.embeddingType')}
            <select
              className="set-input"
              value={embedding.type}
              onChange={(e) => setEmb({ type: e.target.value as EmbeddingForm['type'] })}
            >
              <option value="openai">openai</option>
              <option value="ollama">ollama</option>
              <option value="http">http</option>
            </select>
          </label>
        </div>

        <label className="set-field">
          <span>{t('modelSettings.embeddingModel')}</span>
          <input
            className="set-input mono"
            value={embedding.model}
            onChange={(e) => setEmb({ model: e.target.value })}
            placeholder="text-embedding-3-small / bge-m3 / qwen3.7-text-embedding"
          />
        </label>
        <label className="set-field">
          <span>Base URL</span>
          <input
            className="set-input mono"
            value={embedding.baseUrl}
            onChange={(e) => setEmb({ baseUrl: e.target.value })}
            placeholder="https://api.openai.com/v1"
          />
          <span className="small muted">{t('modelSettings.embeddingBaseUrlHint')}</span>
        </label>
        <label className="set-field">
          <span>API Key</span>
          <input
            className="set-input mono"
            value={embedding.apiKey}
            onChange={(e) => setEmb({ apiKey: e.target.value })}
            placeholder={
              embeddingConfigured
                ? t('modelSettings.embeddingKeyPlaceholder')
                : t('modelSettings.apiKeyNewPlaceholder')
            }
          />
        </label>
        <label className="set-field">
          <span>{t('modelSettings.embeddingDimensions')}</span>
          <input
            className="set-input"
            value={embedding.dimensions}
            onChange={(e) => setEmb({ dimensions: e.target.value })}
            placeholder="1536"
          />
          <span className="small muted">{t('modelSettings.embeddingDimensionsHint')}</span>
        </label>
        <div className="set-level-row">
          <input
            className="set-input"
            value={embedding.maxBatchSize}
            onChange={(e) => setEmb({ maxBatchSize: e.target.value })}
            placeholder={t('modelSettings.embeddingMaxBatchPlaceholder')}
          />
          <input
            className="set-input"
            value={embedding.timeoutMs}
            onChange={(e) => setEmb({ timeoutMs: e.target.value })}
            placeholder={t('modelSettings.embeddingTimeoutPlaceholder')}
          />
        </div>
        <label className="set-field">
          <span>{t('modelSettings.embeddingPathLabel')}</span>
          <input
            className="set-input mono"
            value={embedding.path}
            onChange={(e) => setEmb({ path: e.target.value })}
            placeholder="/embeddings"
          />
          <span className="small muted">{t('modelSettings.embeddingPathHint')}</span>
        </label>
        {/* 拼接结果预览：显示的就是运行期真实请求的 URL（与客户端同一拼接实现） */}
        <div className="set-field">
          <span className="small muted">{t('modelSettings.endpointPreviewLabel')}</span>
          <span className="small mono" data-testid="embedding-endpoint-preview">
            {resolveEmbeddingRequestUrl({
              type: embedding.type,
              baseUrl: embedding.baseUrl,
              path: embedding.path,
            })}
            {!embedding.baseUrl.trim() && (
              <span className="muted"> {t('modelSettings.endpointPreviewDefaultNote')}</span>
            )}
          </span>
        </div>
        <label className="set-field">
          <span>{t('modelSettings.embeddingVectorEngine')}</span>
          <select
            className="set-input"
            value={embedding.vectorEngine}
            onChange={(e) => setEmb({ vectorEngine: e.target.value as EmbeddingForm['vectorEngine'] })}
          >
            <option value="auto">auto</option>
            <option value="sqlite-vec">sqlite-vec</option>
            <option value="js">js</option>
          </select>
          <span className="small muted">{t('modelSettings.embeddingVectorEngineHint')}</span>
        </label>

        <div className="set-actions">
          <button type="button" className="btn-secondary small" onClick={testEmbedding} disabled={busy}>
            {t('modelSettings.testConnectionButton')}
          </button>
          <button type="button" className="btn-secondary" onClick={saveEmbedding} disabled={busy}>
            {busy ? t('modelSettings.saving') : t('modelSettings.saveAndRestart')}
          </button>
          {embeddingConfigured && (
            <button type="button" className="btn-ghost" onClick={clearEmbedding} disabled={busy}>
              {t('modelSettings.embeddingClear')}
            </button>
          )}
        </div>
        {embeddingTest && (
          <div className="small" role="status">
            {embeddingTest}
          </div>
        )}
      </div>

      {/*
        重排模型（models.rerank）：与向量模型并列的共享能力分区，独立填写。
        分数契约：只可批内排序（服务端为原始 logit），不做阈值、不跨批比较。
      */}
      <div className="set-levels">
        <h3>{t('modelSettings.rerankTitle')}</h3>
        <div className="small muted">{t('modelSettings.rerankHint')}</div>
        {!rerankConfigured && (
          <div className="small muted">{t('modelSettings.rerankNotConfigured')}</div>
        )}

        <div className="set-level-row">
          <label className="small" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              type="checkbox"
              checked={rerank.enabled}
              onChange={(e) => setRer({ enabled: e.target.checked })}
            />
            {t('modelSettings.embeddingEnabled')}
          </label>
          <label className="small" style={{ display: 'grid', gap: 4 }}>
            {t('modelSettings.embeddingType')}
            <select
              className="set-input"
              value={rerank.type}
              onChange={(e) => setRer({ type: e.target.value as RerankForm['type'] })}
            >
              <option value="cohere">cohere</option>
              <option value="voyage">voyage</option>
              <option value="tei">tei</option>
              <option value="http">http</option>
            </select>
          </label>
        </div>

        <label className="set-field">
          <span>{t('modelSettings.embeddingModel')}</span>
          <input
            className="set-input mono"
            value={rerank.model}
            onChange={(e) => setRer({ model: e.target.value })}
            placeholder="bge-reranker / bge-reranker-v2"
          />
        </label>
        <label className="set-field">
          <span>Base URL</span>
          <input
            className="set-input mono"
            value={rerank.baseUrl}
            onChange={(e) => setRer({ baseUrl: e.target.value })}
            placeholder="http://localhost:8080"
          />
          <span className="small muted">{t('modelSettings.rerankBaseUrlHint')}</span>
        </label>
        <label className="set-field">
          <span>API Key</span>
          <input
            className="set-input mono"
            value={rerank.apiKey}
            onChange={(e) => setRer({ apiKey: e.target.value })}
            placeholder={
              rerankConfigured
                ? t('modelSettings.embeddingKeyPlaceholder')
                : t('modelSettings.apiKeyNewPlaceholder')
            }
          />
        </label>
        <label className="set-field">
          <span>{t('modelSettings.embeddingPathLabel')}</span>
          <input
            className="set-input mono"
            value={rerank.path}
            onChange={(e) => setRer({ path: e.target.value })}
            placeholder="/v1/rerank"
          />
          <span className="small muted">{t('modelSettings.rerankPathHint')}</span>
        </label>
        {/* 拼接结果预览：显示的就是运行期真实请求的 URL（与客户端同一拼接实现） */}
        <div className="set-field">
          <span className="small muted">{t('modelSettings.endpointPreviewLabel')}</span>
          <span className="small mono" data-testid="rerank-endpoint-preview">
            {resolveRerankRequestUrl({
              type: rerank.type,
              baseUrl: rerank.baseUrl,
              path: rerank.path,
            }) ?? t('modelSettings.endpointPreviewEmpty')}
          </span>
        </div>
        <div className="set-level-row">
          <input
            className="set-input"
            value={rerank.topN}
            onChange={(e) => setRer({ topN: e.target.value })}
            placeholder={t('modelSettings.rerankTopNPlaceholder')}
          />
          <input
            className="set-input"
            value={rerank.timeoutMs}
            onChange={(e) => setRer({ timeoutMs: e.target.value })}
            placeholder={t('modelSettings.embeddingTimeoutPlaceholder')}
          />
        </div>

        <div className="set-actions">
          <button type="button" className="btn-secondary small" onClick={testRerank} disabled={busy}>
            {t('modelSettings.testConnectionButton')}
          </button>
          <button type="button" className="btn-secondary" onClick={saveRerank} disabled={busy}>
            {busy ? t('modelSettings.saving') : t('modelSettings.saveAndRestart')}
          </button>
          {rerankConfigured && (
            <button type="button" className="btn-ghost" onClick={clearRerank} disabled={busy}>
              {t('modelSettings.rerankClear')}
            </button>
          )}
        </div>
        {rerankTest && (
          <div className="small" role="status">
            {rerankTest}
          </div>
        )}
      </div>

      {/*
        决策模型（models.decision）：与向量/重排并列的共享能力分区，独立填写。
        协议单一（TypeSafe System One）：输出为带概率的结构化判断，只做「判断类」微决策。
      */}
      <div className="set-levels">
        <h3>{t('modelSettings.decisionTitle')}</h3>
        <div className="small muted">{t('modelSettings.decisionHint')}</div>
        {!decisionConfigured && (
          <div className="small muted">{t('modelSettings.decisionNotConfigured')}</div>
        )}

        <div className="set-level-row">
          <label className="small" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              type="checkbox"
              checked={decision.enabled}
              onChange={(e) => setDec({ enabled: e.target.checked })}
            />
            {t('modelSettings.embeddingEnabled')}
          </label>
        </div>

        <label className="set-field">
          <span>{t('modelSettings.embeddingModel')}</span>
          <input
            className="set-input mono"
            value={decision.model}
            onChange={(e) => setDec({ model: e.target.value })}
            placeholder="active-decision-model"
          />
          <span className="small muted">{t('modelSettings.decisionModelHint')}</span>
        </label>
        <label className="set-field">
          <span>Base URL</span>
          <input
            className="set-input mono"
            value={decision.baseUrl}
            onChange={(e) => setDec({ baseUrl: e.target.value })}
            placeholder="http://localhost:8080"
          />
          <span className="small muted">{t('modelSettings.decisionBaseUrlHint')}</span>
        </label>
        <label className="set-field">
          <span>API Key</span>
          <input
            className="set-input mono"
            value={decision.apiKey}
            onChange={(e) => setDec({ apiKey: e.target.value })}
            placeholder={
              decisionConfigured
                ? t('modelSettings.embeddingKeyPlaceholder')
                : t('modelSettings.apiKeyNewPlaceholder')
            }
          />
        </label>
        <label className="set-field">
          <span>{t('modelSettings.embeddingPathLabel')}</span>
          <input
            className="set-input mono"
            value={decision.path}
            onChange={(e) => setDec({ path: e.target.value })}
            placeholder="/v1/systemone"
          />
          <span className="small muted">{t('modelSettings.decisionPathHint')}</span>
        </label>
        {/* 拼接结果预览：显示的就是运行期真实请求的 URL（与客户端同一拼接实现） */}
        <div className="set-field">
          <span className="small muted">{t('modelSettings.endpointPreviewLabel')}</span>
          <span className="small mono" data-testid="decision-endpoint-preview">
            {resolveSystemOneRequestUrl({
              baseUrl: decision.baseUrl,
              path: decision.path,
            }) ?? t('modelSettings.endpointPreviewEmpty')}
          </span>
        </div>
        <div className="set-level-row">
          <input
            className="set-input"
            value={decision.maxQuestions}
            onChange={(e) => setDec({ maxQuestions: e.target.value })}
            placeholder={t('modelSettings.decisionMaxQuestionsPlaceholder')}
          />
          <input
            className="set-input"
            value={decision.timeoutMs}
            onChange={(e) => setDec({ timeoutMs: e.target.value })}
            placeholder={t('modelSettings.embeddingTimeoutPlaceholder')}
          />
        </div>

        <div className="set-actions">
          <button type="button" className="btn-secondary small" onClick={testDecision} disabled={busy}>
            {t('modelSettings.testConnectionButton')}
          </button>
          <button type="button" className="btn-secondary" onClick={saveDecision} disabled={busy}>
            {busy ? t('modelSettings.saving') : t('modelSettings.saveAndRestart')}
          </button>
          {decisionConfigured && (
            <button type="button" className="btn-ghost" onClick={clearDecision} disabled={busy}>
              {t('modelSettings.decisionClear')}
            </button>
          )}
        </div>
        {decisionTest && (
          <div className="small" role="status">
            {decisionTest}
          </div>
        )}
      </div>
    </div>
  );
}
