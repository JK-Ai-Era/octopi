export declare function resolveSendAuditPath(override?: string): string;
export declare function sendCounterPath(stateDir: string, accountName: string): string;
export declare function appendSendAudit(
  path: string,
  event: {
    type: 'email_send' | 'email_reply';
    endpointId: string;
    detail: Record<string, string | number | boolean>;
  },
  now?: number,
): Promise<void>;
export declare function recordSendCount(
  stateDir: string,
  accountName: string,
  now?: number,
): Promise<void>;
export declare function countRecentSends(
  stateDir: string,
  accountName: string,
  now: number,
): Promise<{ lastHour: number; lastDay: number }>;
