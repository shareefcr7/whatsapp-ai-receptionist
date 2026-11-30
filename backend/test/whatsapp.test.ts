// Meta is mocked: no test contacts WhatsApp. Persistence tests need TEST_DATABASE_URL (a DISPOSABLE database).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { assertDisposableDatabaseUrl, isDatabaseVerified } from './helpers/db-hygiene.ts';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
assertDisposableDatabaseUrl(testDatabaseUrl); // before any hook: after() hooks still run if before() fails
const APP_SECRET = 'test-app-secret-0123456789abcdef';
const PHONE_NUMBER_ID = '111111111111111';
Object.assign(process.env, {
  PGAPPNAME: 'receptionist-test', // tags this run's sessions; see test/helpers/db-hygiene.ts
  NODE_ENV: 'test',
  DATABASE_URL: testDatabaseUrl ?? '',
  WHATSAPP_ACCESS_TOKEN: 'EAAtest-access-token',
  WHATSAPP_PHONE_NUMBER_ID: PHONE_NUMBER_ID,
  WHATSAPP_BUSINESS_ACCOUNT_ID: '222222222222222',
  WHATSAPP_VERIFY_TOKEN: 'verify-token-for-tests-0123456789',
  WHATSAPP_APP_SECRET: APP_SECRET,
});

const { app } = await import('../src/app.ts');
const { env, parseEnv } = await import('../src/config/env.ts');
const { closePool, pool } = await import('../src/database/pool.ts');
const { migrate } = await import('../src/database/migrate.ts');
const { whatsAppService, GRAPH_VERSION } = await import('../src/services/whatsapp/index.ts');
const { applyLateStatuses, messageText } = await import('../src/services/whatsapp/webhook.ts');
const { errorHandler } = await import('../src/middleware/errors.ts');
const { prepareTestDatabase, withTemporaryTrigger } = await import('./helpers/db-hygiene.ts');

// --- Meta mock: non-local requests go to `meta` and are recorded.
interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}
const realFetch = globalThis.fetch;
let calls: Call[] = [];
let meta: (call: Call, n: number) => Response | Promise<Response> = () => {
  throw new Error('unexpected Meta call');
};
globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (new URL(url).hostname === '127.0.0.1') return realFetch(input, init);
  const call = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
  calls.push(call);
  return meta(call, calls.length);
}) as typeof fetch;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const networkError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

let server: Server;
let base: string;
before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}/api/webhooks/whatsapp`;
  if (testDatabaseUrl) {
    await prepareTestDatabase(pool!); // refuses a non-_test database; recovers from an interrupted earlier run
    await migrate();
  }
});
after(async () => {
  server.close();
  // Only once the server confirmed a _test database: after() still runs when before() failed that check.
  try {
    if (testDatabaseUrl && isDatabaseVerified()) {
      await pool!.query(`DELETE FROM webhook_events WHERE source = 'whatsapp'`);
      await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+15550001%'`); // cascades to conversations and messages
    }
  } finally {
    globalThis.fetch = realFetch;
    await closePool(); // also when the clean-up fails, so the run cannot hang on open connections
  }
});
beforeEach(() => {
  calls = [];
  meta = () => {
    throw new Error('unexpected Meta call');
  };
});

const sign = (body: string, secret = APP_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
async function post(body: string, signature: string | null = sign(body)) {
  const res = await realFetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(signature !== null && { 'x-hub-signature-256': signature }) },
    body,
  });
  return { status: res.status, body: (await res.json()) as any };
}
const verify = async (params: Record<string, string>) => {
  const res = await realFetch(`${base}?${new URLSearchParams(params)}`);
  return { status: res.status, text: await res.text() };
};

/** A webhook in Meta's shape. */
function payload(value: object, phoneNumberId = PHONE_NUMBER_ID) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '222222222222222', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
  });
}
const textMessage = (id: string, from: string, body: string, timestamp = '1762850000') => ({
  contacts: [{ wa_id: from, profile: { name: 'Test Customer' } }],
  messages: [{ id, from, timestamp, type: 'text', text: { body } }],
});

describe('webhook verification (GET)', () => {
  const good = { 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-token-for-tests-0123456789', 'hub.challenge': '1158201444' };

  it('echoes the challenge as plain text when the token matches', async () => {
    const res = await realFetch(`${base}?${new URLSearchParams(good)}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '1158201444');
    assert.match(res.headers.get('content-type')!, /^text\/plain/);
  });

  it('refuses a wrong token, wrong mode, missing or unsafe challenge', async () => {
    for (const params of [
      { ...good, 'hub.verify_token': 'wrong' },
      { ...good, 'hub.mode': 'unsubscribe' },
      { 'hub.mode': 'subscribe', 'hub.verify_token': good['hub.verify_token'] },
      { ...good, 'hub.challenge': '<script>alert(1)</script>' },
      {},
    ] as Record<string, string>[]) {
      const { status, text } = await verify(params);
      assert.equal(status, 403, JSON.stringify(params));
      assert.ok(!text.includes('script'));
    }
  });
});

describe('webhook signature (POST)', () => {
  const body = JSON.stringify({ object: 'page', entry: [] }); // valid but not WhatsApp: needs no database

  it('accepts the exact raw bytes Meta signed, including whitespace', async () => {
    const pretty = JSON.stringify({ object: 'page', entry: [] }, null, 2);
    const { status, body: res } = await post(pretty, sign(pretty));
    assert.equal(status, 200);
    assert.deepEqual(res.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
  });

  const warnings = (fn: { mock: { calls: { arguments: unknown[] }[] } }) => fn.mock.calls.map((c) => String(c.arguments[0]));
  // Nothing from the request or the configuration may reach the log.
  const assertNoSensitiveData = (lines: string[], extra: string[] = []) => {
    for (const line of lines) {
      for (const secret of [APP_SECRET, 'EAAtest-access-token', 'verify-token-for-tests-0123456789', 'sha256=', ...extra]) {
        assert.ok(!line.includes(secret), `log leaked ${secret}: ${line}`);
      }
    }
  };

  it('rejects a missing, malformed, wrong-secret or other-body signature, and logs only the reason', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const signatures = [null, '', 'sha256=', 'sha1=abc', sign(body, 'another-secret'), sign(`${body} `), sign(body).toUpperCase()];
    for (const signature of signatures) {
      const { status, body: res } = await post(body, signature);
      assert.equal(status, 401, String(signature));
      assert.equal(res.error.code, 'INVALID_SIGNATURE');
    }
    assert.deepEqual(warnings(warn), signatures.map(() => 'WhatsApp webhook rejected: invalid signature'));
    assertNoSensitiveData(warnings(warn), [body]);
  });

  it('rejects an empty body and signed non-JSON, and logs only the reason', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal((await post('', sign(''))).status, 400);
    assert.equal((await post('not json', sign('not json'))).status, 400);
    assert.deepEqual(warnings(warn), ['WhatsApp webhook rejected: empty body', 'WhatsApp webhook rejected: invalid JSON']);
    assertNoSensitiveData(warnings(warn), ['not json']);
  });

  it('returns 503 and logs the reason when the app secret is not configured', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const saved = env.WHATSAPP_APP_SECRET;
    env.WHATSAPP_APP_SECRET = undefined;
    try {
      const { status, body: res } = await post(body, sign(body));
      assert.equal(status, 503);
      assert.equal(res.error.code, 'WHATSAPP_NOT_CONFIGURED');
    } finally {
      env.WHATSAPP_APP_SECRET = saved;
    }
    assert.deepEqual(warnings(warn), ['WhatsApp webhook rejected: app secret not configured']);
    assertNoSensitiveData(warnings(warn), [body]);
  });

  it('logs no rejection for a valid delivery', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    assert.equal((await post(body, sign(body))).status, 200);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('needs no session, and other JSON routes still parse JSON', async () => {
    const res = await realFetch(base.replace('/webhooks/whatsapp', '/auth/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: 'x' }),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as any).error.code, 'VALIDATION_ERROR'); // parsed, then validated
  });
});

describe('phone number ID filter and logging', () => {
  const META_SAMPLE_PHONE_NUMBER_ID = '123456123'; // what Meta's dashboard Test sends; test data only
  const lines = (fn: { mock: { calls: { arguments: unknown[] }[] } }) => fn.mock.calls.map((c) => String(c.arguments[0]));

  it("ignores Meta's dashboard sample, saves nothing, and logs the received ID", async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const info = t.mock.method(console, 'info', () => {});
    const { status, body } = await post(payload(textMessage('wamid.SAMPLE', '15550001999', 'sample text'), META_SAMPLE_PHONE_NUMBER_ID));
    assert.equal(status, 200);
    assert.deepEqual(body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
    assert.equal(warn.mock.callCount(), 1);
    assert.match(lines(warn)[0]!, /ignored a change for phone_number_id "123456123"/);
    assert.deepEqual(lines(info), ['WhatsApp webhook: processed=0 duplicate=0 ignored=1 failed=0']);
    // Never the message content, the sender, or the configured ID.
    for (const line of [...lines(warn), ...lines(info)]) {
      assert.ok(!line.includes('sample text') && !line.includes('15550001999') && !line.includes(PHONE_NUMBER_ID), line);
    }
  });

  it('does not warn for a non-WhatsApp object or another field', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    await post(JSON.stringify({ object: 'page', entry: [] }));
    const otherField = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'account_update', value: {} }] }] });
    assert.deepEqual((await post(otherField)).body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
    assert.equal(warn.mock.callCount(), 0);
  });

  // With a database, the 'message persistence' suite proves the same payload is saved.
  it('lets the configured phone number ID through to persistence', { skip: Boolean(testDatabaseUrl) }, async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { status, body } = await post(payload(textMessage('wamid.REAL', '15550001000', 'hello')));
    assert.equal(status, 503); // reached the save step: not ignored
    assert.equal(body.error.code, 'DATABASE_NOT_CONFIGURED');
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe('message parsing', () => {
  it('extracts text from text, button, interactive and captioned media; null otherwise', () => {
    const base = { id: 'w', from: '15550001000' };
    assert.equal(messageText({ ...base, type: 'text', text: { body: 'Hello' } }), 'Hello');
    assert.equal(messageText({ ...base, type: 'button', button: { text: 'Yes' } }), 'Yes');
    assert.equal(messageText({ ...base, type: 'interactive', interactive: { button_reply: { title: 'Book' } } }), 'Book');
    assert.equal(messageText({ ...base, type: 'interactive', interactive: { list_reply: { title: 'Haircut' } } }), 'Haircut');
    assert.equal(messageText({ ...base, type: 'image', image: { caption: 'Look' } }), 'Look');
    assert.equal(messageText({ ...base, type: 'image' }), null);
    for (const type of ['sticker', 'location', 'audio', 'unsupported', 'reaction']) assert.equal(messageText({ ...base, type }), null);
  });
});

describe('sending (Meta mocked)', () => {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;

  it('sendText posts the Cloud API shape with the token only in the header', async () => {
    meta = () => json(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.OUT1' }] });
    assert.deepEqual(await whatsAppService.sendText('+15550001000', 'Hi there'), { whatsappMessageId: 'wamid.OUT1' });
    assert.equal(calls[0]!.url, url);
    assert.equal(calls[0]!.headers.Authorization, 'Bearer EAAtest-access-token');
    assert.deepEqual(calls[0]!.body, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '15550001000',
      type: 'text',
      text: { body: 'Hi there', preview_url: false },
    });
  });

  it('sendTemplate sends name, language and body parameters', async () => {
    meta = () => json(200, { messages: [{ id: 'wamid.T1' }] });
    await whatsAppService.sendTemplate('15550001000', 'appointment_reminder', 'en_US', ['Sam', '10:00']);
    await whatsAppService.sendTemplate('15550001000', 'hello_world', 'en_US', []);
    assert.deepEqual(calls[0]!.body.template, {
      name: 'appointment_reminder',
      language: { code: 'en_US' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Sam' }, { type: 'text', text: '10:00' }] }],
    });
    assert.deepEqual(calls[1]!.body.template, { name: 'hello_world', language: { code: 'en_US' } });
  });

  // Only outcomes where Meta certainly did not send are retried: a 429 refusal, or a connection that never opened.
  it('retries a 429 and a connection that never opened, then succeeds', async () => {
    meta = (_c, n) => (n === 1 ? json(429, { error: { code: 130429 } }) : json(200, { messages: [{ id: 'wamid.R1' }] }));
    assert.equal((await whatsAppService.sendText('+15550001000', 'x')).whatsappMessageId, 'wamid.R1');
    assert.equal(calls.length, 2);
    calls = [];
    meta = (_c, n) => {
      if (n === 1) throw networkError('ECONNREFUSED');
      return json(200, { messages: [{ id: 'wamid.R2' }] });
    };
    assert.equal((await whatsAppService.sendText('+15550001000', 'x')).whatsappMessageId, 'wamid.R2');
  });

  it('never retries a timeout, which may already have sent the message', async () => {
    meta = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), { code: 'WHATSAPP_DELIVERY_UNKNOWN' });
    assert.equal(calls.length, 1);
  });

  it('ambiguous outcomes are delivery-unknown and never retried; a connection that never opened is a definite "not sent"', async () => {
    const ambiguous: [string, () => Response][] = [
      ['connection reset mid-request', () => { throw networkError('ECONNRESET'); }],
      ['other socket error', () => { throw networkError('UND_ERR_SOCKET'); }],
      ['HTTP 500', () => json(500, { error: { code: 131000 } })],
      ['HTTP 502', () => json(502, {})],
      ['HTTP 503', () => json(503, {})],
      ['HTTP 504', () => json(504, {})],
      ['200 with no message ID', () => json(200, { messages: [] })],
      ['200 with a non-JSON body', () => new Response('<html>ok</html>', { status: 200 })],
    ];
    for (const [label, answer] of ambiguous) {
      calls = [];
      meta = answer;
      await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), (err: any) => {
        assert.equal(err.code, 'WHATSAPP_DELIVERY_UNKNOWN', label);
        assert.match(err.message, /may already have reached the customer/);
        return true;
      });
      assert.equal(calls.length, 1, `${label}: attempted once, never retried`);
    }
    calls = [];
    meta = () => {
      throw networkError('ECONNREFUSED');
    };
    await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), (err: any) => err.code === 'WHATSAPP_UNREACHABLE' && /not sent/.test(err.message));
    assert.equal(calls.length, 3, 'retried: it can never have been sent');
  });

  it('an unexpected 200 body (literal null, a number, a string, an array) is delivery-unknown, never a definite failure', async () => {
    for (const body of ['null', '123', '"ok"', '[]', '{}']) {
      calls = [];
      meta = () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), (err: any) => {
        assert.equal(err.code, 'WHATSAPP_DELIVERY_UNKNOWN', body);
        return true;
      });
      assert.equal(calls.length, 1, `${body}: attempted once, never retried`);
    }
    // A definite refusal with an unusable body stays a definite failure.
    calls = [];
    meta = () => new Response('null', { status: 400 });
    await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), { code: 'WHATSAPP_ERROR' });
    assert.equal(calls.length, 1);
  });

  it('sends our message ID as biz_opaque_callback_data so status webhooks can find it', async () => {
    meta = () => json(200, { messages: [{ id: 'wamid.T' }] });
    await whatsAppService.sendText('+15550001000', 'x', '0b6a6f1e-4a8e-4c43-9a43-6d7a5d6a0c11');
    assert.equal(calls[0]!.body.biz_opaque_callback_data, '0b6a6f1e-4a8e-4c43-9a43-6d7a5d6a0c11');
    calls = [];
    await whatsAppService.sendText('+15550001000', 'x');
    assert.ok(!('biz_opaque_callback_data' in calls[0]!.body));
  });

  it('gives up after three attempts on a persistent rate limit', async () => {
    meta = () => json(429, { error: { code: 130429 } });
    await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), { code: 'WHATSAPP_RATE_LIMITED' });
    assert.equal(calls.length, 3);
  });

  it('maps Meta errors without echoing them, and does not retry them', async () => {
    const cases: [number, number, string][] = [
      [401, 190, 'WHATSAPP_AUTH_FAILED'],
      [400, 131030, 'WHATSAPP_RECIPIENT_NOT_ALLOWED'],
      [400, 131047, 'WHATSAPP_WINDOW_CLOSED'],
      [404, 132001, 'WHATSAPP_TEMPLATE_ERROR'],
      [400, 100, 'WHATSAPP_ERROR'],
    ];
    for (const [status, code, expected] of cases) {
      calls = [];
      meta = () => json(status, { error: { code, message: 'secret detail +15550001000' } });
      await assert.rejects(whatsAppService.sendText('+15550001000', 'x'), (err: any) => err.code === expected && !err.message.includes('secret detail'));
      assert.equal(calls.length, 1, expected);
    }
  });

  it('refuses an invalid recipient before calling Meta', async () => {
    for (const to of ['', '+0123', 'abc', '+1 555 000']) await assert.rejects(whatsAppService.sendText(to, 'x'), { code: 'WHATSAPP_INVALID_RECIPIENT' });
    assert.equal(calls.length, 0);
  });
});

describe('message persistence', { skip: !testDatabaseUrl }, () => {
  const count = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params)).rows[0].n as number;
  const messagesFor = (phone: string) =>
    pool!.query(
      `SELECT m.direction, m.sender_type, m.message_type, m.content, m.whatsapp_message_id, m.status, m.created_at, cv.id AS conversation_id
       FROM messages m JOIN conversations cv ON cv.id = m.conversation_id JOIN customers c ON c.id = cv.customer_id
       WHERE c.phone_number = $1 ORDER BY m.created_at`,
      [phone],
    );

  beforeEach(async () => {
    await pool!.query(`DELETE FROM webhook_events WHERE source = 'whatsapp'`);
    await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+15550001%'`);
  });

  it('saves the customer, an open conversation, the message and the webhook event', async () => {
    const { status, body } = await post(payload(textMessage('wamid.IN1', '15550001001', 'Do you open on Saturday?')));
    assert.equal(status, 200);
    assert.deepEqual(body.data, { processed: 1, duplicate: 0, ignored: 0, failed: 0 });

    const { rows: [customer] } = await pool!.query(`SELECT name FROM customers WHERE phone_number = '+15550001001'`);
    assert.equal(customer.name, 'Test Customer');
    const { rows } = await messagesFor('+15550001001');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].direction, 'inbound');
    assert.equal(rows[0].sender_type, 'customer');
    assert.equal(rows[0].content, 'Do you open on Saturday?');
    assert.equal(rows[0].status, 'received');
    assert.deepEqual(rows[0].created_at, new Date(1762850000 * 1000)); // Meta's timestamp, not arrival time

    const { rows: [conversation] } = await pool!.query(`SELECT status, last_message_at FROM conversations WHERE id = $1`, [rows[0].conversation_id]);
    assert.equal(conversation.status, 'open');
    assert.deepEqual(conversation.last_message_at, new Date(1762850000 * 1000));
    const { rows: [event] } = await pool!.query(`SELECT external_event_id, event_type, status FROM webhook_events WHERE source = 'whatsapp'`);
    assert.deepEqual(event, { external_event_id: 'message:wamid.IN1', event_type: 'message.text', status: 'processed' });
  });

  it('a redelivered webhook changes nothing', async () => {
    const body = payload(textMessage('wamid.DUP', '15550001002', 'Hi'));
    await post(body);
    const again = await post(body);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.data, { processed: 0, duplicate: 1, ignored: 0, failed: 0 });
    assert.equal(await count(`SELECT count(*)::int AS n FROM messages WHERE whatsapp_message_id = 'wamid.DUP'`), 1);
    assert.equal(await count(`SELECT count(*)::int AS n FROM webhook_events WHERE external_event_id = 'message:wamid.DUP'`), 1);
    assert.equal(await count(`SELECT count(*)::int AS n FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE c.phone_number = '+15550001002'`), 1);
  });

  it('the same message batched differently is still a duplicate', async () => {
    await post(payload(textMessage('wamid.B1', '15550001003', 'one')));
    const both = { messages: [...textMessage('wamid.B1', '15550001003', 'one').messages, ...textMessage('wamid.B2', '15550001003', 'two', '1762850100').messages] };
    const { body } = await post(payload(both));
    assert.deepEqual(body.data, { processed: 1, duplicate: 1, ignored: 0, failed: 0 });
    const { rows } = await messagesFor('+15550001003');
    assert.deepEqual(rows.map((r) => r.content), ['one', 'two']);
    assert.equal(new Set(rows.map((r) => r.conversation_id)).size, 1); // one thread per customer
  });

  it('keeps unsupported types safely, with no invented content', async () => {
    const { body } = await post(payload({ messages: [
      { id: 'wamid.S1', from: '15550001004', timestamp: '1762850000', type: 'sticker', sticker: { id: 'media-1' } },
      { id: 'wamid.S2', from: '15550001004', timestamp: '1762850001', type: 'unsupported', errors: [{ code: 131051 }] },
    ] }));
    assert.deepEqual(body.data, { processed: 2, duplicate: 0, ignored: 0, failed: 0 });
    const { rows } = await messagesFor('+15550001004');
    assert.deepEqual(rows.map((r) => [r.message_type, r.content]), [['sticker', null], ['unsupported', null]]);
  });

  it('ignores other phone numbers, other fields and malformed items; records a bad sender as failed', async () => {
    const other = await post(payload(textMessage('wamid.X1', '15550001005', 'hi'), '999999999999999'));
    assert.deepEqual(other.body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
    const field = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'account_update', value: {} }] }] });
    assert.deepEqual((await post(field)).body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
    const malformed = await post(payload({ messages: [{ from: '15550001006', type: 'text' }] }));
    assert.deepEqual(malformed.body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });

    const bad = await post(payload(textMessage('wamid.BAD', '0123', 'hi')));
    assert.deepEqual(bad.body.data, { processed: 0, duplicate: 0, ignored: 0, failed: 1 });
    const { rows: [event] } = await pool!.query(`SELECT status, error_message FROM webhook_events WHERE external_event_id = 'message:wamid.BAD'`);
    assert.equal(event.status, 'failed');
    assert.ok(!event.error_message.includes('0123'));
    assert.equal(await count(`SELECT count(*)::int AS n FROM customers WHERE phone_number LIKE '+1555000100%'`), 0);
  });

  it('delivery statuses move forward only, and failures keep Meta’s reason', async () => {
    await post(payload(textMessage('wamid.SEED', '15550001007', 'hello')));
    const { rows: [{ conversation_id }] } = await messagesFor('+15550001007');
    await pool!.query(
      `INSERT INTO messages (conversation_id, direction, sender_type, content, whatsapp_message_id, status)
       VALUES ($1, 'outbound', 'ai', 'reply', 'wamid.OUT', 'queued'), ($1, 'outbound', 'ai', 'reply 2', 'wamid.OUT2', 'sent')`,
      [conversation_id],
    );
    const status = (id: string, s: string, extra = {}) => post(payload({ statuses: [{ id, status: s, timestamp: '1762850000', recipient_id: '15550001007', ...extra }] }));
    const current = async (id: string) => (await pool!.query(`SELECT status, error_message FROM messages WHERE whatsapp_message_id = $1`, [id])).rows[0];

    for (const s of ['sent', 'delivered', 'read']) assert.equal((await status('wamid.OUT', s)).body.data.processed, 1);
    assert.equal((await current('wamid.OUT')).status, 'read');
    // A late "delivered" (new event id, so not a duplicate) must not move "read" backwards.
    await pool!.query(`DELETE FROM webhook_events WHERE external_event_id = 'status:wamid.OUT:delivered'`);
    assert.deepEqual((await status('wamid.OUT', 'delivered')).body.data, { processed: 0, duplicate: 0, ignored: 1, failed: 0 });
    assert.equal((await current('wamid.OUT')).status, 'read');
    assert.equal((await status('wamid.OUT', 'read')).body.data.duplicate, 1);

    await status('wamid.OUT2', 'failed', { errors: [{ code: 131026, title: 'Message undeliverable' }] });
    assert.deepEqual(await current('wamid.OUT2'), { status: 'failed', error_message: '131026 Message undeliverable' });

    assert.equal((await status('wamid.UNKNOWN', 'delivered')).body.data.ignored, 1); // e.g. sent from Meta's own console
    assert.equal((await status('wamid.SEED', 'read')).body.data.ignored, 1); // inbound messages have no delivery status
    assert.equal((await current('wamid.SEED')).status, 'received');
  });
});

// --- Remediation: V4 (payload shape), V1 (data the database cannot store; code-only logs), V5, V3, V6.

describe('signed payloads of an unexpected shape (V4)', () => {
  it('are ignored with 200, never a 500 that Meta would retry for days', async (t) => {
    t.mock.method(console, 'info', () => {});
    t.mock.method(console, 'warn', () => {});
    const zero = { processed: 0, duplicate: 0, ignored: 0, failed: 0 };
    const waba = (entry: unknown) => JSON.stringify({ object: 'whatsapp_business_account', entry });
    const cases: [string, object][] = [
      ['null', { ...zero, ignored: 1 }],
      ['[]', { ...zero, ignored: 1 }],
      ['"text"', { ...zero, ignored: 1 }],
      ['5', { ...zero, ignored: 1 }],
      [waba({}), zero],
      [waba([null, 5, { changes: {} }]), zero],
      [waba([{ changes: [null, 5, { field: 'messages', value: 'x' }] }]), { ...zero, ignored: 3 }],
      [waba([{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: PHONE_NUMBER_ID }, messages: {}, statuses: 'x', contacts: 7 } }] }]), zero],
      [payload({ messages: [null, 5, 'x', { id: 1, from: '15550001000', type: 'text' }], statuses: [null, { id: 'w', status: 7 }] }), { ...zero, ignored: 6 }],
    ];
    for (const [body, expected] of cases) {
      const res = await post(body);
      assert.equal(res.status, 200, body);
      assert.deepEqual(res.body.data, expected, body);
    }
  });

  it('only a string is read as message text', () => {
    const m = (extra: object) => ({ id: 'w', from: '15550001000', ...extra }) as Parameters<typeof messageText>[0];
    assert.equal(messageText(m({ type: 'text', text: { body: 5 } })), null);
    assert.equal(messageText(m({ type: 'text', text: 'not an object' })), null);
    assert.equal(messageText(m({ type: 'interactive', interactive: { button_reply: { title: ['STOP'] } } })), null);
    assert.equal(messageText(m({ type: 'image', image: { caption: { text: 'x' } } })), null);
    assert.equal(messageText(m({ type: 'text', text: { body: 'hello' } })), 'hello');
  });
});

describe('database error logs (V1)', () => {
  it('a database error is logged by its SQLSTATE only, never its message, detail or context', (t) => {
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    const err = Object.assign(new Error('invalid input: +15550001999 my private text'), {
      code: '22P05',
      detail: 'Token "my private text" is invalid.',
      where: 'JSON data, line 1: {"from":"15550001999","text":{"body":"my private text',
    });
    let sent: unknown;
    const res = { headersSent: false, status: () => res, json: (body: unknown) => ((sent = body), res) };
    errorHandler(err, { method: 'POST', path: '/api/webhooks/whatsapp' } as never, res as never, () => {});
    assert.deepEqual(lines, ['POST /api/webhooks/whatsapp -> INTERNAL_ERROR (SQLSTATE 22P05)']);
    assert.deepEqual(sent, { success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } });
  });
});

describe('production configuration (V6)', () => {
  it('with the webhook enabled (WHATSAPP_APP_SECRET set), production needs WHATSAPP_PHONE_NUMBER_ID', () => {
    const prod = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://u@db.example.test/x', FRONTEND_URL: 'https://dashboard.example.test', VERCEL_PROXY_SECRET: 'p'.repeat(40) };
    const required = /WHATSAPP_PHONE_NUMBER_ID: is required in production when WHATSAPP_APP_SECRET is set/;
    assert.throws(() => parseEnv({ ...prod, WHATSAPP_APP_SECRET: APP_SECRET }), required);
    assert.throws(() => parseEnv({ ...prod, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_PHONE_NUMBER_ID: '' }), required);
    assert.equal(parseEnv({ ...prod, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_PHONE_NUMBER_ID: PHONE_NUMBER_ID }).WHATSAPP_PHONE_NUMBER_ID, PHONE_NUMBER_ID);
    assert.equal(parseEnv(prod).WHATSAPP_PHONE_NUMBER_ID, undefined); // no webhook: a dashboard-only deploy still starts
    assert.equal(parseEnv({ WHATSAPP_APP_SECRET: APP_SECRET }).WHATSAPP_PHONE_NUMBER_ID, undefined); // development: unchanged
  });
});

describe('data the database cannot store, and delivery-status edge cases (database)', { skip: !testDatabaseUrl }, () => {
  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params)).rows;
  const contentOf = async (wamid: string) => (await q(`SELECT content FROM messages WHERE whatsapp_message_id = $1`, [wamid]))[0]?.content;
  const eventOf = async (id: string) => (await q(`SELECT status, payload, error_message FROM webhook_events WHERE external_event_id = $1`, [id]))[0];
  const batch = (...messages: { id: string; from: string; body: string }[]) =>
    payload({ messages: messages.map((m) => ({ id: m.id, from: m.from, timestamp: '1762850000', type: 'text', text: { body: m.body } })) });
  /** Every log line, so a test can check none of them holds customer data. */
  const captureLogs = (t: TestContext) => {
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'error', 'log'] as const) {
      t.mock.method(console, level, (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    }
    return lines;
  };
  const outbound = async (conversationId: string, status: string, wamid: string | null) =>
    (await q(`INSERT INTO messages (conversation_id, direction, sender_type, content, whatsapp_message_id, status)
              VALUES ($1, 'outbound', 'ai', 'reply', $2, $3) RETURNING id`, [conversationId, wamid, status]))[0].id as string;
  const seedConversation = async (wamid: string, from: string) => {
    await post(payload(textMessage(wamid, from, 'hello')));
    return (await q(`SELECT conversation_id FROM messages WHERE whatsapp_message_id = $1`, [wamid]))[0].conversation_id as string;
  };

  beforeEach(async () => {
    await pool!.query(`DELETE FROM webhook_events WHERE source = 'whatsapp'`);
    await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+15550001%'`);
  });

  it('V1: a NUL character is removed before saving, so the message is stored instead of failing on every retry', async (t) => {
    t.mock.method(console, 'info', () => {});
    const body = payload({
      contacts: [{ wa_id: '15550001201', profile: { name: 'Sa\u0000m' } }],
      messages: [{ id: 'wamid.NUL1', from: '15550001201', timestamp: '1762850000', type: 'text', text: { body: 'hel\u0000lo' } }],
    });
    assert.ok(body.includes('\\u0000'));
    const res = await post(body);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { processed: 1, duplicate: 0, ignored: 0, failed: 0 });
    assert.equal(await contentOf('wamid.NUL1'), 'hello');
    assert.equal((await q(`SELECT name FROM customers WHERE phone_number = '+15550001201'`))[0].name, 'Sam');
    assert.equal((await eventOf('message:wamid.NUL1')).payload.text.body, 'hello');
  });

  it('V1: an item the database can never store is recorded as failed without its content; the rest of the batch is saved', async (t) => {
    const lines = captureLogs(t);
    // A lone UTF-16 surrogate: valid JSON, but PostgreSQL's jsonb refuses it on every retry (22P02).
    const body = batch(
      { id: 'wamid.P1', from: '15550001202', body: 'first' },
      { id: 'wamid.P2', from: '15550001203', body: 'bad \ud800 private text' },
      { id: 'wamid.P3', from: '15550001204', body: 'third' },
    );
    const res = await post(body);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { processed: 2, duplicate: 0, ignored: 0, failed: 1 });
    assert.equal(await contentOf('wamid.P1'), 'first');
    assert.equal(await contentOf('wamid.P3'), 'third');
    assert.equal(await contentOf('wamid.P2'), undefined);
    const event = await eventOf('message:wamid.P2');
    assert.equal(event.status, 'failed');
    assert.deepEqual(event.payload, { redacted: true });
    assert.match(event.error_message, /SQLSTATE 22P02/);
    assert.equal((await q(`SELECT count(*)::int AS n FROM customers WHERE phone_number = '+15550001203'`))[0].n, 0);
    // Meta retries the whole delivery: the stored items are duplicates, the bad one fails again, nothing is stored twice.
    assert.deepEqual((await post(body)).body.data, { processed: 0, duplicate: 2, ignored: 0, failed: 1 });
    assert.equal((await q(`SELECT count(*)::int AS n FROM webhook_events WHERE external_event_id = 'message:wamid.P2'`))[0].n, 1);
    assert.ok(lines.some((l) => l.includes('recorded as failed (SQLSTATE 22P02)')), lines.join('\n'));
    for (const line of lines) assert.ok(!/15550001203|private text|\ud800/.test(line), line);
  });

  it('V1: any other error (temporary, a constraint, or unknown) still fails the delivery so Meta retries; logs hold codes only', async (t) => {
    const lines = captureLogs(t);
    const trigger = (code: string) => ({
      name: 'test_fail_message_insert',
      table: 'messages',
      timing: 'BEFORE INSERT',
      body: `IF NEW.content = 'fail here' THEN RAISE EXCEPTION 'test failure for +15550001211: fail here' USING ERRCODE = '${code}'; END IF; RETURN NEW;`,
    });
    for (const [i, code] of ['40001', '57P01', '23514', '23502', 'P0001'].entries()) {
      const body = batch(
        { id: `wamid.T${i}a`, from: '15550001210', body: 'before' },
        { id: `wamid.T${i}b`, from: '15550001211', body: 'fail here' },
        { id: `wamid.T${i}c`, from: '15550001212', body: 'after' },
      );
      await withTemporaryTrigger(pool!, trigger(code), async () => {
        const res = await post(body);
        assert.ok(res.status >= 500, `${code}: ${res.status}`);
        assert.ok(lines.some((l) => l.includes(`(SQLSTATE ${code})`)), `${code} logged by code`);
      });
      assert.equal(await contentOf(`wamid.T${i}a`), 'before', code); // saved before the failure
      assert.equal(await eventOf(`message:wamid.T${i}b`), undefined, code); // rolled back, so the retry processes it
      assert.equal(await contentOf(`wamid.T${i}c`), undefined, code);
      assert.deepEqual((await post(body)).body.data, { processed: 2, duplicate: 1, ignored: 0, failed: 0 }, code);
    }
    for (const line of lines) assert.ok(!/15550001211|fail here/.test(line), line);
  });

  it('V1: if even the failed record cannot be written, the delivery fails so Meta retries', async (t) => {
    captureLogs(t);
    const body = batch({ id: 'wamid.R1', from: '15550001220', body: 'bad \ud800' });
    await withTemporaryTrigger(
      pool!,
      { name: 'test_fail_redacted_event', table: 'webhook_events', timing: 'BEFORE INSERT', body: `IF NEW.payload ? 'redacted' THEN RAISE EXCEPTION 'test' USING ERRCODE = '40001'; END IF; RETURN NEW;` },
      async () => {
        assert.equal((await post(body)).status, 500);
        assert.equal(await eventOf('message:wamid.R1'), undefined);
      },
    );
    assert.deepEqual((await post(body)).body.data, { processed: 0, duplicate: 0, ignored: 0, failed: 1 });
  });

  it('V4: a body that is not a string is stored as no text, and an impossible timestamp becomes the arrival time', async (t) => {
    t.mock.method(console, 'info', () => {});
    const body = payload({ messages: [
      { id: 'wamid.NUM1', from: '15550001230', timestamp: 'soon', type: 'text', text: { body: 5 } },
      { id: 'wamid.NUM2', from: '15550001230', timestamp: '1e300', type: 'interactive', interactive: { button_reply: { title: ['STOP'] } } },
    ] });
    assert.deepEqual((await post(body)).body.data, { processed: 2, duplicate: 0, ignored: 0, failed: 0 });
    const rows = await q(`SELECT content, created_at FROM messages WHERE whatsapp_message_id IN ('wamid.NUM1', 'wamid.NUM2')`);
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.content, null);
      assert.ok(Math.abs(Date.now() - r.created_at.getTime()) < 60_000);
    }
    assert.equal((await q(`SELECT opted_out_at FROM customers WHERE phone_number = '+15550001230'`))[0].opted_out_at, null);
  });

  it('V5: a late "failed" never overrides "delivered" or "read"; it still overrides "sent"', async (t) => {
    t.mock.method(console, 'info', () => {});
    const cid = await seedConversation('wamid.V5SEED', '15550001240');
    for (const [wamid, status] of [['wamid.V5R', 'read'], ['wamid.V5D', 'delivered'], ['wamid.V5S', 'sent']] as const) await outbound(cid, status, wamid);
    const failed = (id: string) => post(payload({ statuses: [{ id, status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] }] }));
    const current = async (wamid: string) => (await q(`SELECT status, error_message FROM messages WHERE whatsapp_message_id = $1`, [wamid]))[0];
    assert.equal((await failed('wamid.V5R')).body.data.ignored, 1);
    assert.equal((await failed('wamid.V5D')).body.data.ignored, 1);
    assert.equal((await failed('wamid.V5S')).body.data.processed, 1);
    assert.deepEqual(await current('wamid.V5R'), { status: 'read', error_message: null });
    assert.deepEqual(await current('wamid.V5D'), { status: 'delivered', error_message: null });
    assert.deepEqual(await current('wamid.V5S'), { status: 'failed', error_message: '131026 Message undeliverable' });
  });

  it('V3: early statuses are found by their exact event keys and replayed once the WhatsApp ID is saved', async (t) => {
    t.mock.method(console, 'info', () => {});
    const cid = await seedConversation('wamid.V3SEED', '15550001250');
    const id = await outbound(cid, 'queued', null); // sent, but its WhatsApp ID not saved yet
    const status = (wamid: string, s: string) => post(payload({ statuses: [{ id: wamid, status: s }] }));
    assert.equal((await status('wamid.LATE1', 'delivered')).body.data.ignored, 1);
    assert.equal((await status('wamid.LATE1', 'read')).body.data.ignored, 1);
    assert.equal((await status('wamid.OTHER1', 'read')).body.data.ignored, 1);
    const c = await pool!.connect();
    try {
      await c.query(`UPDATE messages SET whatsapp_message_id = 'wamid.LATE1' WHERE id = $1`, [id]);
      await applyLateStatuses(c, 'wamid.LATE1');
    } finally {
      c.release();
    }
    assert.equal((await q(`SELECT status FROM messages WHERE id = $1`, [id]))[0].status, 'read');
    assert.equal((await eventOf('status:wamid.LATE1:delivered')).status, 'processed');
    assert.equal((await eventOf('status:wamid.LATE1:read')).status, 'processed');
    assert.equal((await eventOf('status:wamid.OTHER1:read')).status, 'ignored'); // another message's status is untouched
  });
});
