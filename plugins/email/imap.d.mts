/** Type declarations for the IMAP connection layer (see imap.mjs). */

/** Minimal client seam implemented by imapflow's ImapFlow (tests inject fakes). */
export interface ImapClientLike {
  connect(): Promise<void>;
  logout(): Promise<void>;
}

/** Connection factory seam (test injection via context.imapConnect). */
export type ImapConnect = (options: Record<string, unknown>) => ImapClientLike;

/**
 * Assemble imapflow connection options (symmetric with buildSmtpOptions).
 *
 * @param imap - non-secret IMAP options, passed through to imapflow
 * @param apiKey - IMAP password (empty = no auth block)
 * @param address - default login user (account address)
 * @param imapUser - login user override
 * @returns options for ImapFlow
 */
export function buildImapOptions(
  imap: Record<string, unknown>,
  apiKey: string,
  address: string,
  imapUser?: string,
): Record<string, unknown>;

/** Default connection factory (replaced in tests via context.imapConnect). */
export function defaultImapConnect(options: Record<string, unknown>): ImapClientLike;

/**
 * IMAP live probe: connect (login included) → logout. Never mutates lifecycle.
 *
 * @param imapOptions - output of buildImapOptions
 * @param connect - connection factory seam (tests inject)
 * @returns probe result; `detail` carries the error summary on failure
 */
export function probeImap(
  imapOptions: Record<string, unknown>,
  connect?: ImapConnect,
): Promise<{ ok: boolean; detail?: string }>;
