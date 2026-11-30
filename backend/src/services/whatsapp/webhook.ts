import type { PoolClient } from 'pg';
import { env } from '../../config/env.ts';
import { inTransaction, query } from '../../database/pool.ts';

// The subset of Meta's webhook payload this code reads. Everything else is ignored.
export interface WaMessage {
  id: string;
  from: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string };
}
export interface WaStatus {
  id: string;
  status: string;
  errors?: { code?: number; title?: string }[];
  /** Our outbound message ID, sent with the message and echoed back by Meta. */
  biz_opaque_callback_data?: string;
}

type Outcome = 'processed' | 'duplicate' | 'ignored' | 'failed';
export type WebhookResult = Record<Outcome, number>;
/** Counts for Meta, plus the IDs of inbound messages saved by this delivery (never redeliveries), for internal use only. */
export interface ReceivedMessage {
  messageId: string;
  conversationId: string;
}
export type WebhookOutcome = WebhookResult & { received: ReceivedMessage[] };

const E164 = /^\+[1-9][0-9]{6,14}$/;
// Statuses arrive out of order; a late "delivered" must not overwrite "read".
const STATUS_ORDER = ['queued', 'sent', 'delivered', 'read'];

// Whole-message matches only, so "stop by tomorrow?" is not an opt-out. CANCEL is left out: customers use it for appointments.
const OPT_OUT_KEYWORDS = new Set(['stop', 'stop all', 'stopall', 'unsubscribe', 'opt out', 'opt-out', 'optout', 'end', 'quit']);

/** True when the whole message asks to stop messages, ignoring case, spacing and trailing punctuation. */
export function isOptOut(text: string | null): boolean {
  if (!text) return false;
  return OPT_OUT_KEYWORDS.has(text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!]+$/, ''));
}

/**
 * The readable text of a message, or null for media without a caption, locations, stickers and unknown types.
 * Only a string counts: a signed payload of an unexpected shape (e.g. a numeric body) is treated as no text.
 */
export function messageText(m: WaMessage): string | null {
  const text: unknown = (() => {
    switch (m.type) {
      case 'text':
        return m.text?.body;
      case 'button':
        return m.button?.text;
      case 'interactive':
        return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      case 'image':
      case 'video':
      case 'document':
        return m[m.type]?.caption;
      default:
        return null;
    }
  })();
  return typeof text === 'string' ? text : null;
}

/** The unique (source, external_event_id) key decides: null means Meta already delivered this event. */
async function recordEvent(c: PoolClient, externalId: string, type: string, payload: unknown): Promise<string | null> {
  const { rows } = await c.query<{ id: string }>(
    `INSERT INTO webhook_events (source, external_event_id, event_type, payload) VALUES ('whatsapp', $1, $2, $3)
     ON CONFLICT (source, external_event_id) DO NOTHING RETURNING id`,
    [externalId, type, payload],
  );
  return rows[0]?.id ?? null;
}

const finish = (c: PoolClient, id: string, status: 'processed' | 'ignored' | 'failed', error: string | null = null) =>
  c.query(`UPDATE webhook_events SET status = $2, error_message = $3, processed_at = now() WHERE id = $1`, [id, status, error]);

/** The customer's open conversation, created if needed. The partial unique index settles a race between two webhooks. */
async function openConversation(c: PoolClient, customerId: string): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { rows } = await c.query<{ id: string }>(
      `WITH created AS (
         INSERT INTO conversations (customer_id) VALUES ($1)
         ON CONFLICT (customer_id) WHERE status <> 'closed' DO NOTHING RETURNING id
       )
       SELECT id FROM created UNION ALL SELECT id FROM conversations WHERE customer_id = $1 AND status <> 'closed' LIMIT 1`,
      [customerId],
    );
    if (rows[0]) return rows[0].id;
  }
  throw new Error('Could not open a conversation');
}

function handleMessage(m: WaMessage, profileName: string | undefined): Promise<{ outcome: Outcome; received?: ReceivedMessage }> {
  return inTransaction(async (c) => {
    const eventId = await recordEvent(c, `message:${m.id}`, `message.${m.type}`, m);
    if (!eventId) return { outcome: 'duplicate' };
    const phone = `+${m.from}`;
    if (!E164.test(phone)) {
      await finish(c, eventId, 'failed', 'Sender is not a valid international phone number.');
      return { outcome: 'failed' };
    }
    const fromMeta = new Date(Number(m.timestamp) * 1000);
    // Missing, non-numeric or out-of-range (an invalid Date would be a database error on every retry): arrival time.
    const sentAt = Number(m.timestamp) > 0 && !Number.isNaN(fromMeta.getTime()) ? fromMeta : new Date();

    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO customers (phone_number, name) VALUES ($1, $2)
       ON CONFLICT (phone_number) DO UPDATE SET name = COALESCE(customers.name, EXCLUDED.name)
       RETURNING id`,
      [phone, profileName?.slice(0, 200) || null],
    );
    const conversationId = await openConversation(c, rows[0]!.id);
    // Only staff can undo this (POST /api/conversations/:id/reactivate); no keyword re-subscribes.
    if (isOptOut(messageText(m))) {
      await c.query(`UPDATE customers SET opted_out_at = COALESCE(opted_out_at, now()) WHERE id = $1`, [rows[0]!.id]);
    }
    const saved = await c.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, direction, sender_type, message_type, content, whatsapp_message_id, status, created_at)
       VALUES ($1, 'inbound', 'customer', $2, $3, $4, 'received', $5)
       ON CONFLICT (whatsapp_message_id) DO NOTHING RETURNING id`,
      [conversationId, m.type, messageText(m), m.id, sentAt],
    );
    await c.query(
      `UPDATE conversations SET last_message_at = GREATEST(last_message_at, $2) WHERE id = $1`,
      [conversationId, sentAt],
    );
    await finish(c, eventId, 'processed');
    const messageId = saved.rows[0]?.id;
    return { outcome: 'processed', received: messageId ? { messageId, conversationId } : undefined };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Applies one delivery status to its outbound message. Matched by WhatsApp's message ID, or by our own message ID that
 * Meta echoes back (biz_opaque_callback_data), which works even before the send result and its WhatsApp ID are saved.
 * A message whose delivery was 'queued' or 'unknown' takes any status: this is how an unknown send is resolved.
 * 'failed' overrides 'sent' (Meta can report a failure after accepting a message) but never 'delivered' or 'read':
 * the customer has the message, so a late failure must not make the dashboard say it was not delivered.
 * Returns whether a message was updated.
 */
export async function applyStatus(c: PoolClient, s: WaStatus): Promise<boolean> {
  const rank = STATUS_ORDER.indexOf(s.status);
  if (rank < 0 && s.status !== 'failed') return false;
  // Meta's error code and title only: they describe the failure, never the message content.
  const error = s.status === 'failed' ? (s.errors?.[0] ? `${s.errors[0].code ?? ''} ${s.errors[0].title ?? ''}`.trim() : 'Delivery failed.') : null;
  const ourId = s.biz_opaque_callback_data && UUID.test(s.biz_opaque_callback_data) ? s.biz_opaque_callback_data : null;
  const { rowCount } = await c.query(
    `UPDATE messages SET status = $2, error_message = COALESCE($3, error_message), whatsapp_message_id = COALESCE(whatsapp_message_id, $1)
     WHERE direction = 'outbound'
       AND (whatsapp_message_id = $1 OR (id = $6::uuid AND (whatsapp_message_id IS NULL OR whatsapp_message_id = $1)))
       AND (($2 = 'failed' AND status NOT IN ('delivered', 'read')) OR status IN ('queued', 'unknown') OR array_position($4::text[], status) < $5)`,
    [s.id, s.status, error, STATUS_ORDER, rank + 1, ourId],
  );
  return Boolean(rowCount);
}

/** Every status this code accepts; a status event's key is status:<WhatsApp message ID>:<status>. */
const KNOWN_STATUSES = [...STATUS_ORDER, 'failed'];
const statusEventId = (whatsappMessageId: string, status: string) => `status:${whatsappMessageId}:${status}`;

function handleStatus(s: WaStatus): Promise<Outcome> {
  return inTransaction(async (c) => {
    const eventId = await recordEvent(c, statusEventId(s.id, s.status), `status.${s.status}`, s);
    if (!eventId) return 'duplicate';
    if (STATUS_ORDER.indexOf(s.status) < 0 && s.status !== 'failed') {
      await finish(c, eventId, 'ignored', 'Unknown status.');
      return 'ignored';
    }
    const applied = await applyStatus(c, s);
    // An ignored status is kept: applyLateStatuses replays it if its message's WhatsApp ID is saved later.
    await finish(c, eventId, applied ? 'processed' : 'ignored', applied ? null : 'No matching outbound message, or a later status was already recorded.');
    return applied ? 'processed' : 'ignored';
  });
}

/**
 * Replays statuses that arrived before their message's WhatsApp ID was saved and carried no callback ID (so nothing
 * matched them then). Called right after a send saves the ID; a status Meta sends later matches directly.
 * Looks up the exact event keys, so it uses the unique (source, external_event_id) index instead of scanning every
 * ignored event (unknown statuses are not replayed: applyStatus would refuse them anyway).
 */
export async function applyLateStatuses(c: PoolClient, whatsappMessageId: string): Promise<void> {
  const { rows } = await c.query<{ id: string; payload: WaStatus }>(
    `SELECT id, payload FROM webhook_events
     WHERE source = 'whatsapp' AND external_event_id = ANY($1::text[]) AND status = 'ignored'
     ORDER BY received_at, id`,
    [KNOWN_STATUSES.map((s) => statusEventId(whatsappMessageId, s))],
  );
  for (const event of rows) if (await applyStatus(c, event.payload)) await finish(c, event.id, 'processed');
}

// --- Shape checks: the signature proves Meta sent it, not that every field has the documented type.
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** PostgreSQL text and jsonb cannot hold U+0000, so it is removed from every string (keys included) before saving. */
function withoutNul(v: unknown): unknown {
  if (typeof v === 'string') return v.replaceAll('\u0000', '');
  if (Array.isArray(v)) return v.map(withoutNul);
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replaceAll('\u0000', ''), withoutNul(x)]));
  return v;
}

/**
 * SQLSTATEs that mean the item's own data can never be stored, so a retry cannot help. In an item's statements the only
 * values PostgreSQL parses from Meta's input are text and the jsonb payload (IDs, UUIDs and times are ours or checked
 * first), so these come from that data: 22P02 JSON the jsonb type refuses (e.g. a lone UTF-16 surrogate), 22P05 an
 * untranslatable character, 22021 an invalid byte sequence. Everything else, including constraint violations, unknown
 * database errors and any JavaScript error, is thrown so that Meta retries.
 */
const PERMANENT_DATA_ERRORS = new Set(['22P02', '22P05', '22021']);
const permanentDataError = (err: unknown): string | null => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && PERMANENT_DATA_ERRORS.has(code) ? code : null;
};

/**
 * Runs one item. If the database can never store its data, the item (already rolled back) is recorded as a failed
 * event with no content, so the rest of the delivery proceeds and Meta's retry of it counts as a duplicate. If even
 * that record cannot be written, the error is thrown and Meta retries the whole delivery.
 */
async function storeItem<T extends { outcome: Outcome }>(externalId: string, eventType: string, run: () => Promise<T>): Promise<T | { outcome: 'failed' }> {
  try {
    return await run();
  } catch (err) {
    const code = permanentDataError(err);
    if (!code) throw err;
    await query(
      `INSERT INTO webhook_events (source, external_event_id, event_type, payload, status, error_message, processed_at)
       VALUES ('whatsapp', $1, $2, '{"redacted": true}', 'failed', $3, now())
       ON CONFLICT (source, external_event_id) DO NOTHING`,
      [externalId, eventType, `The database cannot store this item's data (SQLSTATE ${code}). Its content was not kept.`],
    );
    console.warn(`WhatsApp webhook: an item the database cannot store was recorded as failed (SQLSTATE ${code})`); // code only
    return { outcome: 'failed' };
  }
}

/**
 * Processes every message and status in a verified webhook. Each item has its own transaction. An item whose data the
 * database can never store is recorded as failed and skipped (storeItem); any other error rolls back only that item
 * and is thrown: Meta then retries, and items already saved count as duplicates.
 */
export async function processWebhook(input: unknown): Promise<WebhookOutcome> {
  const result: WebhookOutcome = { processed: 0, duplicate: 0, ignored: 0, failed: 0, received: [] };
  const payload = withoutNul(input);
  if (!isObject(payload) || payload.object !== 'whatsapp_business_account') {
    result.ignored += 1;
    return result;
  }
  for (const change of list(payload.entry).flatMap((e) => (isObject(e) ? list(e.changes) : []))) {
    const value = isObject(change) ? change.value : undefined;
    const phoneNumberId = isObject(value) && isObject(value.metadata) ? value.metadata.phone_number_id : undefined;
    // Other fields (account updates, template reviews) and other phone numbers are not ours to handle.
    if (!isObject(change) || change.field !== 'messages' || !isObject(value) || (env.WHATSAPP_PHONE_NUMBER_ID && phoneNumberId !== env.WHATSAPP_PHONE_NUMBER_ID)) {
      // A phone number ID is an identifier, not a secret; logging the received one makes a misconfigured
      // WHATSAPP_PHONE_NUMBER_ID visible. Never the message content.
      if (isObject(change) && change.field === 'messages' && isObject(value)) {
        console.warn(
          `WhatsApp webhook: ignored a change for phone_number_id ${JSON.stringify(typeof phoneNumberId === 'string' ? phoneNumberId : null)}: ` +
            `it is not the configured WHATSAPP_PHONE_NUMBER_ID (Meta's dashboard Test sends a placeholder ID).`,
        );
      }
      result.ignored += 1;
      continue;
    }
    const names = new Map(
      list(value.contacts)
        .filter(isObject)
        .map((ct) => [ct.wa_id, isObject(ct.profile) && typeof ct.profile.name === 'string' ? ct.profile.name : undefined]),
    );
    for (const item of list(value.messages)) {
      if (!isObject(item) || typeof item.id !== 'string' || typeof item.from !== 'string' || typeof item.type !== 'string') {
        result.ignored += 1;
        continue;
      }
      const m = item as unknown as WaMessage;
      const stored = await storeItem(`message:${m.id}`, `message.${m.type}`, () => handleMessage(m, names.get(m.from)));
      result[stored.outcome] += 1;
      if ('received' in stored && stored.received) result.received.push(stored.received);
    }
    for (const item of list(value.statuses)) {
      if (!isObject(item) || typeof item.id !== 'string' || typeof item.status !== 'string') {
        result.ignored += 1;
        continue;
      }
      const s = item as unknown as WaStatus;
      const { outcome } = await storeItem(statusEventId(s.id, s.status), `status.${s.status}`, async () => ({ outcome: await handleStatus(s) }));
      result[outcome] += 1;
    }
  }
  return result;
}
