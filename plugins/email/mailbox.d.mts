/** Type declarations for the IMAP mailbox operations (see mailbox.mjs). */

import type { ImapClientLike } from './imap.d.mts';

/** Minimal fetch-message shape consumed from imapflow results. */
export interface FetchMessageLike {
  uid: number;
  size?: number;
  flags?: Set<string>;
  envelope?: {
    date?: Date | string;
    subject?: string;
    from?: Array<{ name?: string | null; address?: string | null }>;
    to?: Array<{ name?: string | null; address?: string | null }>;
  };
}

/** Normalized address entry. */
export interface AddressSummary {
  name: string;
  address: string;
}

/** Envelope summary returned by search (untrusted material). */
export interface EnvelopeSummary {
  uid: number;
  date: string;
  from: AddressSummary[];
  to: AddressSummary[];
  subject: string;
  seen: boolean;
  size?: number;
}

/** Full message summary returned by read (untrusted material). */
export interface MessageSummary {
  uid: number;
  folder: string;
  date: string;
  from: AddressSummary[];
  to: AddressSummary[];
  cc: AddressSummary[];
  subject: string;
  seen: boolean;
  text: string;
  truncated: boolean;
  /** Message-ID 头（无头 = 空串；email_reply 线程归并用） */
  messageId: string;
  /** In-Reply-To 头（回复关联锚点 arch/outbound-messaging.md §2；无头 = 空串） */
  inReplyTo: string;
  /** References 头归一化数组（mailparser 语义：空白分隔拆分 + message-id 规整） */
  references: string[];
  attachments: Array<{ index: number; filename: string; contentType: string; size: number }>;
}

export const DEFAULT_MAX_TEXT_CHARS: number;

export function withMailbox<T>(
  imapOptions: Record<string, unknown>,
  fn: (client: ImapClientLike) => Promise<T>,
  connect?: import('./imap.d.mts').ImapConnect,
): Promise<T>;

export function searchEnvelopes(
  client: ImapClientLike & Record<string, any>,
  query: {
    folder?: string;
    from?: string;
    to?: string;
    subject?: string;
    since?: string;
    before?: string;
    unread?: boolean;
    limit?: number;
    offset?: number;
  },
): Promise<{ total: number; offset: number; limit: number; messages: EnvelopeSummary[] }>;

export function fetchMessage(
  client: ImapClientLike & Record<string, any>,
  request: { folder?: string; uid: number; maxChars?: number },
): Promise<MessageSummary>;

export function modifyMessages(
  client: ImapClientLike & Record<string, any>,
  request: {
    folder?: string;
    uids: number[];
    action: 'read' | 'unread' | 'flag' | 'unflag' | 'move';
    target?: string;
  },
): Promise<{ action: string; uids: number[]; target?: string; moved: boolean }>;

export declare function fetchAttachment(
  client: unknown,
  request: { folder?: string; uid: number; selector: string | number },
): Promise<{
  index: number;
  filename: string;
  contentType: string;
  size: number;
  content: Buffer;
}>;
