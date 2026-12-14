export declare function registerEmailAttachmentTool(
  api: {
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
    stateDir?: string;
    ensureStateDir?: () => Promise<string>;
    pluginConfig?: Record<string, unknown>;
  },
  accounts: Map<string, EmailAccountRecord>,
): void;
export declare function registerEmailSendTools(
  api: {
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
    stateDir?: string;
    ensureStateDir?: () => Promise<string>;
    pluginConfig?: Record<string, unknown>;
  },
  accounts: Map<string, EmailAccountRecord>,
): void;
export interface EmailAccountRecord {
  name: string;
  address: string;
  options: Record<string, unknown>;
  apiKey?: string;
  imapConnect?: unknown;
  adapter: import('./index.d.mts').EmailChannelAdapter;
}
export declare function registerEmailReadTools(
  api: {
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
    stateDir?: string;
  },
  accounts: Map<string, EmailAccountRecord>,
): void;
