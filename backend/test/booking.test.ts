// Staff booking. Google is mocked: no test contacts Google. Needs TEST_DATABASE_URL (a DISPOSABLE database).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { assertDisposableDatabaseUrl, isDatabaseVerified } from './helpers/db-hygiene.ts';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
assertDisposableDatabaseUrl(testDatabaseUrl);
Object.assign(process.env, {
  PGAPPNAME: 'receptionist-test',
  NODE_ENV: 'test',
  DATABASE_URL: testDatabaseUrl ?? '',
  FRONTEND_URL: 'http://localhost:5173',
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'test-client-secret',
  GOOGLE_REDIRECT_URI: 'http://localhost:4000/api/integrations/google/callback',
  GOOGLE_CALENDAR_ID: 'primary',
  GOOGLE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
});

const { app } = await import('../src/app.ts');
const { closePool, inTransaction, pool } = await import('../src/database/pool.ts');
const { migrate } = await import('../src/database/migrate.ts');
const { prepareTestDatabase } = await import('./helpers/db-hygiene.ts');
const { hashPassword } = await import('../src/services/auth/index.ts');
const { encrypt, SCOPES } = await import('../src/services/calendar/oauth.ts');
const { lockBookings } = await import('../src/services/schedule/index.ts');

interface Call {
  url: URL;
  method: string;
  body: string;
}
const realFetch = globalThis.fetch;
let calls: Call[] = [];
let google: (call: Call) => Response = () => {
  throw new Error('unexpected Google call');
};
globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  if (url.hostname === '127.0.0.1') return realFetch(input, init);
  const call = { url, method: init.method ?? 'GET', body: String(init.body ?? '') };
  calls.push(call);
  return google(call);
}) as typeof fetch;
const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status });

const PHONE = '+15550009001';
const hour = 60 * 60_000;
// A whole hour about a day ahead, so every slot below is in the future and on a 15-minute boundary.
const base = new Date(Math.ceil((Date.now() + 24 * hour) / hour) * hour);
const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000).toISOString();

describe('staff booking', { skip: !testDatabaseUrl }, () => {
  let server: Server;
  let api = '';
  let cookie = '';
  let serviceId = '';

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await realFetch(api + path, {
      method,
      headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const book = (startsAt: string, extra: object = {}) => call('POST', '/appointments', { serviceId, startsAt, customerPhone: PHONE, customerName: 'Test Customer', ...extra });
  const connectCalendar = () =>
    pool!.query(
      `INSERT INTO google_calendar_connection (status, refresh_token_enc, access_token_enc, access_token_expires_at, scopes)
       VALUES ('connected', $1, $2, now() + interval '1 hour', $3)`,
      [encrypt('1//refresh', 'refresh_token'), encrypt('ya29.access', 'access_token'), SCOPES.join(' ')],
    );

  before(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    assert(address && typeof address === 'object');
    api = `http://127.0.0.1:${address.port}/api`;
    await prepareTestDatabase(pool!);
    await migrate();
    await pool!.query(`INSERT INTO staff_users (email, full_name, role, password_hash) VALUES ('book-agent@example.test', 'Booking Agent', 'agent', $1)`, [
      await hashPassword('booking test password'),
    ]);
    const login = await realFetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'book-agent@example.test', password: 'booking test password' }),
    });
    cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    serviceId = (await pool!.query(`INSERT INTO services (name, duration_minutes) VALUES ('Booking test cut', 60) RETURNING id`)).rows[0].id;
  });

  beforeEach(async () => {
    calls = [];
    google = () => {
      throw new Error('unexpected Google call');
    };
    await pool!.query('DELETE FROM google_calendar_connection');
    await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+1555000900%'`); // cascades to appointments
  });

  after(async () => {
    server.close();
    try {
      if (isDatabaseVerified()) {
        await pool!.query('DELETE FROM google_calendar_connection');
        await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+1555000900%'`);
        await pool!.query(`DELETE FROM services WHERE name = 'Booking test cut'`);
        await pool!.query(`DELETE FROM staff_users WHERE email = 'book-agent@example.test'`);
      }
    } finally {
      globalThis.fetch = realFetch;
      await closePool();
    }
  });

  it('needs a session', async () => {
    const res = await realFetch(`${api}/appointments`, { method: 'POST' });
    assert.equal(res.status, 401);
  });

  it('without Google Calendar: books, refuses overlaps, reschedules and cancels in the database only', async () => {
    const first = await book(at(0));
    assert.equal(first.status, 201);
    assert.equal(first.body.data.status, 'confirmed');
    assert.equal(first.body.data.googleCalendarEventId, null);
    assert.equal(new Date(first.body.data.endsAt).toISOString(), at(60)); // service duration
    const id = first.body.data.id;

    assert.equal((await book(at(30), { customerPhone: '+15550009002' })).body.error.code, 'SLOT_TAKEN');
    assert.equal((await book(at(60), { customerPhone: '+15550009002' })).status, 201); // back-to-back is fine

    const slots = await call('GET', `/appointments/availability?${new URLSearchParams({ serviceId, from: at(-60), to: at(180) })}`);
    assert.equal(slots.status, 200);
    const starts = slots.body.data.map((s: { start: string }) => new Date(s.start).toISOString());
    assert.ok(starts.includes(at(-60)) && starts.includes(at(120)));
    assert.ok(!starts.includes(at(0)) && !starts.includes(at(-45)) && !starts.includes(at(60)));

    assert.equal((await call('POST', `/appointments/${id}/reschedule`, { startsAt: at(60) })).body.error.code, 'SLOT_TAKEN');
    const moved = await call('POST', `/appointments/${id}/reschedule`, { startsAt: at(-30) }); // overlaps only itself
    assert.equal(moved.status, 200);
    assert.equal(new Date(moved.body.data.startsAt).toISOString(), at(-30));

    const cancelled = await call('POST', `/appointments/${id}/cancel`);
    assert.equal(cancelled.body.data.status, 'cancelled');
    assert.equal((await call('POST', `/appointments/${id}/cancel`)).body.error.code, 'APPOINTMENT_NOT_ACTIVE');
    assert.equal((await book(at(0), { customerPhone: '+15550009003' })).status, 201); // the freed slot can be booked
    assert.equal(calls.length, 0);
  });

  it('validates input and refuses the past, unknown services and wide windows', async () => {
    assert.equal((await book(new Date(Date.now() - hour).toISOString())).body.error.code, 'SLOT_IN_PAST');
    assert.equal((await book(at(0), { customerPhone: '0501234567' })).body.error.code, 'VALIDATION_ERROR');
    assert.equal((await book('2030-01-01T10:00')).body.error.code, 'VALIDATION_ERROR'); // no offset: ambiguous
    assert.equal((await book(at(0), { status: 'completed' })).body.error.code, 'VALIDATION_ERROR');
    assert.equal((await book(at(0), { serviceId: '00000000-0000-4000-8000-000000000000' })).body.error.code, 'SERVICE_NOT_FOUND');
    const wide = await call('GET', `/appointments/availability?${new URLSearchParams({ serviceId, from: at(0), to: at(60 * 24 * 15) })}`);
    assert.equal(wide.body.error.code, 'BAD_WINDOW');
  });

  it('two simultaneous bookings for one slot: exactly one wins', async () => {
    const results = await Promise.all([book(at(0)), book(at(30), { customerPhone: '+15550009002' })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  });

  it('with Google Calendar: checks busy times and creates, moves and deletes the event', async () => {
    await connectCalendar();
    google = (c) => {
      if (c.url.pathname.endsWith('/freeBusy')) return json(200, { calendars: { primary: { busy: [{ start: at(180), end: at(240) }] } } });
      if (c.method === 'POST') return json(200, { id: 'evt-book-1' });
      return json(c.method === 'DELETE' ? 204 : 200, {});
    };
    assert.equal((await book(at(150))).body.error.code, 'SLOT_BUSY_IN_CALENDAR');
    assert.ok(!calls.some((c) => c.method === 'POST' && c.url.pathname.endsWith('/events')));

    const booked = await book(at(0), { notes: 'Window seat' });
    assert.equal(booked.status, 201);
    assert.equal(booked.body.data.googleCalendarEventId, 'evt-book-1');
    const created = JSON.parse(calls.find((c) => c.url.pathname.endsWith('/events'))!.body);
    assert.equal(created.summary, 'Booking test cut: Test Customer');
    assert.match(created.description, /\+15550009001[\s\S]*Window seat/);
    assert.deepEqual(created.start, { dateTime: at(0) });

    calls = [];
    await call('POST', `/appointments/${booked.body.data.id}/reschedule`, { startsAt: at(60) });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    assert.match(patch.url.pathname, /\/events\/evt-book-1$/);
    assert.deepEqual(JSON.parse(patch.body).start, { dateTime: at(60) });

    calls = [];
    assert.equal((await call('POST', `/appointments/${booked.body.data.id}/cancel`)).body.data.status, 'cancelled');
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.pathname.endsWith('/events/evt-book-1')));
  });

  it('a Calendar failure leaves nothing behind', async () => {
    await connectCalendar();
    google = (c) => (c.url.pathname.endsWith('/freeBusy') ? json(200, { calendars: { primary: { busy: [] } } }) : json(500, {}));
    assert.equal((await book(at(0))).body.error.code, 'CALENDAR_ERROR');
    const { rows } = await pool!.query(`SELECT 1 FROM appointments a JOIN customers c ON c.id = a.customer_id WHERE c.phone_number = $1`, [PHONE]);
    assert.equal(rows.length, 0);
  });

  it('C1: while another booking holds the lock, a booking or schedule change answers "busy" after 3s instead of waiting', async () => {
    const holder = await pool!.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(3, 0)'); // e.g. a booking stuck on a slow Google call
      const started = Date.now();
      const res = await book(at(0));
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, 'BOOKING_BUSY');
      const waited = Date.now() - started;
      assert.ok(waited >= 2_500 && waited < 6_000, `waited ${waited}ms`);
      // Schedule changes take the same lock (schedule.test checks each one does).
      await assert.rejects(inTransaction((c) => lockBookings(c)), { code: 'BOOKING_BUSY' });
      assert.equal(pool!.waitingCount, 0, 'no request is left waiting for a connection');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    assert.equal((await book(at(0))).status, 201); // free again
    assert.equal(calls.length, 0);
  });

  it('C1: the Google token is read once, before the booking transaction, not once per Calendar call inside it', async (t) => {
    await connectCalendar();
    google = (c) => (c.url.pathname.endsWith('/freeBusy') ? json(200, { calendars: { primary: { busy: [] } } }) : json(200, { id: 'evt-token-1' }));
    const original = pool!.query.bind(pool!) as (...args: unknown[]) => unknown;
    let tokenReads = 0;
    t.mock.method(pool!, 'query', (...args: unknown[]) => {
      if (/FROM google_calendar_connection/.test(String(args[0]))) tokenReads++;
      return original(...args);
    });
    const booked = await book(at(0));
    t.mock.restoreAll();
    assert.equal(booked.status, 201);
    assert.equal(booked.body.data.googleCalendarEventId, 'evt-token-1');
    assert.equal(calls.length, 2); // freeBusy, then the event
    assert.equal(tokenReads, 1);
  });
});
