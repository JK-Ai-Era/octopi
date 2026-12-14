export declare const SEND_CONFIRM_MODES: string[];
export declare const EXECUTABLE_ATTACHMENT_EXTENSIONS: string[];
export declare const DEFAULT_GUARDRAILS: {
  maxRecipients: number;
  maxAttachmentBytes: number;
  ratePerHour: number;
  ratePerDay: number;
};
export type SendConfirmMode = 'always' | 'recipients-known' | 'never';
export declare function resolveSendConfirmMode(input: {
  pluginConfig?: Record<string, unknown>;
  options?: Record<string, unknown>;
}): SendConfirmMode;
export declare function resolveGuardrails(guardrails?: Record<string, unknown>): {
  maxRecipients: number;
  maxAttachmentBytes: number;
  ratePerHour: number;
  ratePerDay: number;
};
export declare function collectRecipients(envelope: {
  to?: string[];
  cc?: string[];
  bcc?: string[];
}): string[];
export declare function isExecutableAttachment(filename: string): boolean;
export declare function evaluateSendDecision(request: {
  mode: SendConfirmMode;
  recipients: string[];
  isKnown: (address: string) => boolean;
  attachmentBytes?: number;
  attachmentNames?: string[];
  recentSends?: { lastHour: number; lastDay: number };
  guardrails?: {
    maxRecipients: number;
    maxAttachmentBytes: number;
    ratePerHour: number;
    ratePerDay: number;
  };
  unattended?: boolean;
}): { decision: 'allow' | 'confirm' | 'deny'; escalated: boolean; reasons: string[] };
