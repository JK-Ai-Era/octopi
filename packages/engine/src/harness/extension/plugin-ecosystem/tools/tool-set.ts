import type { RegisteredTool } from '@octopi-agent/core/types.js';
import type { MemoryStore } from '../../../memory/types.js';
import type { SessionTaskService } from '../../../session/tasks/service.js';
import type { SessionHistoryPort } from '../../../session/history/index.js';
import type { WebSearchProvider } from './web-search-types.js';
import type { AskUserCallback } from './ask-user.js';
import type { BrowserService } from './browser-types.js';
import type { BrowserToolOptions } from './browser.js';

import { getBuiltinTools } from './builtin.js';
import { createMemoryTools } from './memory.js';
import { createSessionTaskTools } from '../../../session/tasks/tools.js';
import { createAskUserTool } from './ask-user.js';
import { createWebSearchTool } from './web-search.js';
import { createBrowserTools } from './browser.js';
import { createSessionHistoryTools } from './session-history.js';
import { createDelegationTools } from './delegation.js';

export interface ToolSetConfig {
  memoryStore?: MemoryStore;
  /** memory 工具的 confidence/gates 覆盖（与 octopi.json memory 段对齐） */
  memory?: import('./memory.js').MemoryToolOptions;
  /** SessionTaskService — 会话任务唯一写入口 */
  sessionTaskService?: SessionTaskService;
  /**
   * @deprecated 使用 sessionTaskService
   */
  taskTracker?: SessionTaskService;
  askUser?: AskUserCallback;
  /** 已解析的 web search 实现；未提供时不注册 web_search */
  webSearch?: {
    provider: WebSearchProvider;
    defaultLimit?: number;
    timeoutMs?: number;
  };
  /** 浏览器会话服务；未提供时不注册 browser_* */
  browser?: {
    service: BrowserService;
    options?: BrowserToolOptions;
  };
  /** Summary 公用能力（http_request / file_read L1/L2） */
  summary?: import('../../../context/capabilities/summary/index.js').ToolSummarySupport;
  /** file_read 图像查看成本闸（config imageView 段；缺省 DEFAULT_IMAGE_COST_GATE） */
  imageView?: Partial<import('./image-view.js').ImageCostGateConfig>;
  /** CredentialStore — http_request.credential（绑定强制见 store.resolve） */
  credentials?: import('../../../governance/credentials/store.js').CredentialStore | null;
  /** http_request 网络门禁（默认拒私网） */
  network?: import('../../../knowledge/network-guard.js').NetworkGuardOptions;
  /** 无绑定凭证拒绝（credentials.requireBindings / untrusted） */
  requireCredentialBindings?: boolean;
  /** DocumentPort（document_read / document_probe） */
  documentPort?: import('./document-tools.js').DocumentToolOptions['documentPort'];
  /** Information 历史检索（session_search / session_read） */
  sessionHistory?: SessionHistoryPort;
  /** DelegateService — 委派编排（delegate_* 工具） */
  delegation?: import('../../../collaboration/delegation/service.js').DelegateService;
}

export interface ToolSet {
  builtin: RegisteredTool[];
  extensions: RegisteredTool[];
  all: RegisteredTool[];
}

export function createToolSet(config?: ToolSetConfig): ToolSet {
  const taskService = config?.sessionTaskService ?? config?.taskTracker;
  const builtin = getBuiltinTools({
    summary: config?.summary,
    imageView: config?.imageView,
    documentPort: config?.documentPort,
    credentials: config?.credentials,
    network: config?.network,
    requireCredentialBindings: config?.requireCredentialBindings,
  });
  const extensions: RegisteredTool[] = [
    ...(config?.memoryStore ? createMemoryTools(config.memoryStore, config?.memory) : []),
    ...(taskService ? createSessionTaskTools(taskService) : []),
    ...(config?.askUser ? [createAskUserTool(config.askUser)] : []),
    ...(config?.webSearch
      ? [
          createWebSearchTool(config.webSearch.provider, {
            defaultLimit: config.webSearch.defaultLimit,
            timeoutMs: config.webSearch.timeoutMs,
          }),
        ]
      : []),
    ...(config?.browser
      ? createBrowserTools(config.browser.service, {
          // 凭证库单一来源：browser_act credential_ref 与 http_request.credential 共用
          credentials: config?.credentials,
          requireBindings: config?.requireCredentialBindings,
          ...config.browser.options,
        })
      : []),
    ...(config?.sessionHistory
      ? createSessionHistoryTools({
          history: config.sessionHistory,
          summary: config?.summary,
        })
      : []),
    ...(config?.delegation ? createDelegationTools(config.delegation) : []),
  ];

  return { builtin, extensions, all: [...builtin, ...extensions] };
}
