/** Type declarations for the email tool surface (see tools.mjs). */

import type { EmailChannelAdapter } from './index.d.mts';

/** Per-instance account record captured by the channel factory closure. */
export interface EmailAccountRecord {
  /** Channel instance name (channels[].name). */
  name: string;
  /** Mailbox address (options.address). */
  address: string;
  /** Non-secret channel options (smtp / imap / users). */
  options: Record<string, unknown>;
  /** Secret (SMTP/IMAP password) as provided by the host (often `${ENV}` resolved). */
  apiKey?: string;
  /** Test-injected IMAP connection factory seam (undefined in production). */
  imapConnect?: import('./imap.d.mts').ImapConnect;
  /** The live channel adapter (lifecycle state for email_accounts). */
  adapter: EmailChannelAdapter;
}

/**
 * Resolve the target account: exact name match; single account may omit the
 * name; unknown/missing selection fails loud listing available names.
 *
 * @param accounts - instance name → account record
 * @param requested - the tool's account argument (may be empty)
 * @returns the matched account record
 */
export function resolveAccount(
  accounts: Map<string, EmailAccountRecord>,
  requested: unknown,
): EmailAccountRecord;

/**
 * Register the P2 step-B read tools (email_accounts / email_search /
 * email_read / email_modify) against the account registry.
 *
 * @param api - plugin API (registerTool)
 * @param accounts - instance name → account record
 */
export function registerEmailReadTools(
  api: {
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
  },
  accounts: Map<string, EmailAccountRecord>,
): void;

export declare function registerEmailAttachmentTool(
  api: {
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
  },
  accounts: Map<string, EmailAccountRecord>,
): void;
