/** Type declarations for the email factory plugin (see index.mjs). */

import type {
  ChannelAdapter,
  ChannelAdapterStatus,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import type { ImapConnect } from './imap.d.mts';

/** Factory context handed to the channel factory by the host. */
export interface EmailChannelFactoryContext {
  /** Channel instance name (channels[].name ?? plugin id) — the adapter name. */
  channelName: string;
  /** SMTP/IMAP password (empty string = keyless); typically a `${ENV}` reference. */
  apiKey: string;
  /** Non-secret options (address / smtpUser / imapUser / smtp / imap); secrets are rejected at any depth. */
  options?: Record<string, unknown>;
  /**
   * IMAP connection factory seam (tests inject fakes; the host never passes it).
   * Defaults to imapflow's ImapFlow.
   */
  imapConnect?: ImapConnect;
}

/** The channel adapter plus the active probe (SPI check?() made concrete). */
export type EmailChannelAdapter = ChannelAdapter & {
  /** Always implemented by this plugin (SPI has it optional). */
  status(): ChannelAdapterStatus;
  /** Active probe (management-surface 体检): SMTP verify + IMAP login probe when imap is configured; never mutates lifecycle state. */
  check(): Promise<ChannelAdapterStatus>;
};

/**
 * Assemble nodemailer transport options (exported for tests to pin auth wiring).
 *
 * @param smtp - non-secret SMTP options, passed through to nodemailer
 * @param apiKey - SMTP password (empty = no auth block)
 * @param address - From address (default auth user)
 * @param smtpUser - auth user override
 * @returns options for createTransport
 */
export function buildSmtpOptions(
  smtp: Record<string, unknown>,
  apiKey: string,
  address: string,
  smtpUser?: string,
): Record<string, unknown>;

declare const plugin: {
  id: string;
  register(api: {
    registerChannel(
      id: string,
      factory: (ctx: EmailChannelFactoryContext) => EmailChannelAdapter,
    ): void;
    registerTool(
      definition: unknown,
      handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    ): void;
  }): void;
};

export default plugin;
