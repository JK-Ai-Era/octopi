export declare const CONTACT_HISTORY_WINDOW_MS: number;
export declare function normalizeAddress(address: string): string;
export declare function isKnownContact(
  contacts: { allow?: string[]; history?: Record<string, number> },
  address: string,
  now: number,
): boolean;
export declare function allKnown(
  contacts: { allow?: string[]; history?: Record<string, number> },
  addresses: string[],
  now: number,
): boolean;
export declare function recordContact(
  history: Record<string, number>,
  addresses: string[],
  now: number,
): Record<string, number>;
export declare function contactHistoryPath(stateDir: string, accountName: string): string;
export declare function loadContactHistory(
  stateDir: string,
  accountName: string,
): Promise<Record<string, number>>;
export declare function saveContactHistory(
  stateDir: string,
  accountName: string,
  history: Record<string, number>,
): Promise<void>;
