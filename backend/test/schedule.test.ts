// Stage 1: opening hours (Asia/Kolkata), 30-minute slots, closed dates, buffer, the 14-day limit, pending bookings and
// staff confirmation. Google is mocked: no test contacts Google. The database suite needs TEST_DATABASE_URL (DISPOSABLE).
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

const { slotsWithin, BUSINESS_TIMEZONE, SLOT_MINUTES, MAX_ADVANCE_DAYS } = await import('../src/services/schedule/index.ts');
const { availabilitySchema, bookingSchema, bookingSettingsSchema, closedDateSchema, openingHoursSchema } = await import('../src/types/api.ts');

const MIN = 60_000;
/** An instant from a business-local (IST, UTC+05:30) date and HH:MM. */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const SHAHI_WEEK = [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '10:00', closesAt: '17:00' }));

describe('slot rules (pure, no database)', () => {
  const MONDAY = '2026-11-30';
  const open = [{ start: ist(MONDAY, '10:00'), end: ist(MONDAY, '17:00') }];
  const wholeDay = { start: ist(MONDAY, '00:00'), end: ist('2026-12-01', '00:00') };
  const slots = (blocked: { start: Date; end: Date }[] = [], over: Partial<{ durationMs: number; bufferMs: number; window: { start: Date; end: Date } }> = {}) =>
    slotsWithin(open, blocked, { durationMs: 30 * MIN, bufferMs: 0, stepMs: 30 * MIN, window: wholeDay, ...over });
  const hhmm = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(d);

  it('Shahi Solutions settings: Asia/Kolkata, 30-minute slots, 14 days ahead', () => {
    assert.deepEqual([BUSINESS_TIMEZONE, SLOT_MINUTES, MAX_ADVANCE_DAYS], ['Asia/Kolkata', 30, 14]);
  });

  it('10:00 to 17:00 gives exactly 14 thirty-minute slots; the last starts 16:30 and ends exactly 17:00', () => {
    const s = slots();
    assert.equal(s.length, 14);
    assert.deepEqual(s.map((x) => hhmm(x.start)), ['10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30']);
    assert.ok(s.every((x) => x.end.getTime() - x.start.getTime() === 30 * MIN));
    assert.equal(s.at(-1)!.end.toISOString(), ist(MONDAY, '17:00').toISOString());
    // IST is UTC+05:30: 10:00 IST is 04:30 UTC on the same date.
    assert.equal(s[0]!.start.toISOString(), `${MONDAY}T04:30:00.000Z`);
  });

  it('a longer appointment must still end by closing time', () => {
    const s = slots([], { durationMs: 60 * MIN });
    assert.equal(hhmm(s.at(-1)!.start), '16:00');
    assert.ok(s.every((x) => x.end <= ist(MONDAY, '17:00')));
  });

  it('a 0-minute buffer allows back-to-back slots; a buffer keeps that gap on both sides', () => {
    const booked = [{ start: ist(MONDAY, '12:00'), end: ist(MONDAY, '12:30') }];
    const zero = slots(booked).map((x) => hhmm(x.start));
    assert.ok(zero.includes('11:30') && zero.includes('12:30') && !zero.includes('12:00'));
    const buffered = slots(booked, { bufferMs: 30 * MIN }).map((x) => hhmm(x.start));
    assert.ok(!buffered.includes('11:30') && !buffered.includes('12:00') && !buffered.includes('12:30'));
    assert.ok(buffered.includes('11:00') && buffered.includes('13:00'));
  });

  it('a Google busy block that only partly covers a slot removes that slot', () => {
    const s = slots([{ start: ist(MONDAY, '14:10'), end: ist(MONDAY, '14:20') }]).map((x) => hhmm(x.start));
    assert.ok(!s.includes('14:00') && s.includes('13:30') && s.includes('14:30'));
  });

  it('keeps the grid aligned to opening time when the window starts mid-slot (e.g. now is 11:10)', () => {
    const s = slots([], { window: { start: ist(MONDAY, '11:10'), end: wholeDay.end } });
    assert.equal(hhmm(s[0]!.start), '11:30');
    assert.equal(s.length, 11);
  });

  it('no opening periods (Sunday, a closed date) means no slots', () => {
    assert.deepEqual(slotsWithin([], [], { durationMs: 30 * MIN, bufferMs: 0, stepMs: 30 * MIN, window: wholeDay }), []);
  });
});

describe('schedule and booking validation (no database)', () => {
  it('accepts the Shahi Solutions week and rejects bad hours', () => {
    assert.ok(openingHoursSchema.safeParse({ hours: SHAHI_WEEK }).success);
    assert.ok(openingHoursSchema.safeParse({ hours: [] }).success); // clears the week: hours no longer enforced
    for (const bad of [
      { hours: [{ weekday: 1, opensAt: '17:00', closesAt: '10:00' }] }, // closes before it opens
      { hours: [{ weekday: 1, opensAt: '10:00', closesAt: '10:00' }] },
      { hours: [{ weekday: 1, opensAt: '10:00', closesAt: '24:00' }] },
      { hours: [{ weekday: 1, opensAt: '9:00', closesAt: '17:00' }] }, // HH:MM only
      { hours: [{ weekday: 0, opensAt: '10:00', closesAt: '17:00' }] },
      { hours: [{ weekday: 8, opensAt: '10:00', closesAt: '17:00' }] },
      { hours: [SHAHI_WEEK[0], SHAHI_WEEK[0]] }, // the same weekday twice
      { hours: [{ ...SHAHI_WEEK[0], extra: true }] },
      { hours: SHAHI_WEEK, extra: true },
    ]) {
      assert.equal(openingHoursSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });

  it('the buffer is 0 to 240 minutes in steps of 5', () => {
    for (const ok of [0, 5, 30, 240]) assert.ok(bookingSettingsSchema.safeParse({ bufferMinutes: ok }).success, String(ok));
    for (const bad of [-5, 7, 245, 300, 1.5, '10', null]) assert.equal(bookingSettingsSchema.safeParse({ bufferMinutes: bad }).success, false, String(bad));
  });

  it('closed dates are YYYY-MM-DD with an optional short reason', () => {
    assert.deepEqual(closedDateSchema.parse({ day: '2026-12-25', reason: '  ' }), { day: '2026-12-25', reason: null });
    for (const bad of [{ day: '25/12/2026' }, { day: '2026-02-30' }, { day: '2026-12-25', reason: 'x'.repeat(201) }]) {
      assert.equal(closedDateSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });

  it('a booking is pending or confirmed (confirmed by default); nothing else', () => {
    const input = { serviceId: '00000000-0000-4000-8000-000000000000', startsAt: '2026-12-01T10:00:00+05:30', customerPhone: '+919800000000' };
    assert.equal(bookingSchema.parse(input).status, 'confirmed');
    assert.equal(bookingSchema.parse({ ...input, status: 'pending' }).status, 'pending');
    for (const status of ['completed', 'cancelled', 'no_show', 'PENDING']) assert.equal(bookingSchema.safeParse({ ...input, status }).success, false, status);
  });

  it('availability takes a business-local day or a window', () => {
    const serviceId = '00000000-0000-4000-8000-000000000000';
    assert.deepEqual(availabilitySchema.parse({ serviceId, day: '2026-12-01' }), { serviceId, day: '2026-12-01' });
    assert.ok('from' in availabilitySchema.parse({ serviceId, from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }));
    assert.equal(availabilitySchema.safeParse({ serviceId, day: '1 Dec' }).success, false);
    assert.equal(availabilitySchema.safeParse({ serviceId }).success, false);
  });
});

// --- API, against a disposable database.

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
const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const freeBusy = (busy: { start: string; end: string }[] = []) => json(200, { calendars: { primary: { busy } } });

/** The business-local date `n` days from now. IST has no daylight saving, so a fixed +05:30 is exact. */
const istDay = (n: number) => new Date(Date.now() + n * 86_400_000 + 330 * MIN).toISOString().slice(0, 10);
/** The first business-local date at least `from` days ahead that falls on ISO weekday `weekday` (1 = Monday). */
const next = (weekday: number, from = 2) => {
  for (let n = from; ; n++) if ((new Date(`${istDay(n)}T00:00:00Z`).getUTCDay() || 7) === weekday) return istDay(n);
};

const { app } = await import('../src/app.ts');
const { closePool, pool } = await import('../src/database/pool.ts');
const { migrate } = await import('../src/database/migrate.ts');
const { prepareTestDatabase, resetSchedule, withTemporaryTrigger } = await import('./helpers/db-hygiene.ts');
const { hashPassword } = await import('../src/services/auth/index.ts');
const { encrypt, SCOPES } = await import('../src/services/calendar/oauth.ts');

globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  if (url.hostname === '127.0.0.1') return realFetch(input, init);
  const call = { url, method: init.method ?? 'GET', body: String(init.body ?? '') };
  calls.push(call);
  return google(call);
}) as typeof fetch;

const PHONE = '+15550008001';
const OTHER = '+15550008002';

describe('opening hours, closed dates and confirmation (API)', { skip: !testDatabaseUrl }, () => {
  let server: Server;
  let api = '';
  const cookies = { admin: '', agent: '', none: '' };
  let agentId = '';
  let adminId = '';
  let demo = ''; // 30 minutes
  let long = ''; // 60 minutes
  const MONDAY = next(1);
  const SUNDAY = next(7);

  const call = async (who: keyof typeof cookies, method: string, path: string, body?: unknown) => {
    const res = await realFetch(api + path, {
      method,
      headers: { cookie: cookies[who], ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const book = (startsAt: Date, extra: object = {}) =>
    call('agent', 'POST', '/appointments', { serviceId: demo, startsAt: startsAt.toISOString(), customerPhone: PHONE, customerName: 'Schedule Test', ...extra });
  const slotsOn = async (day: string, serviceId = demo) => {
    const res = await call('agent', 'GET', `/appointments/availability?${new URLSearchParams({ serviceId, day })}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body.data as { start: string; end: string }[]).map((s) => ({ start: new Date(s.start), end: new Date(s.end) }));
  };
  const setWeek = async () => assert.equal((await call('admin', 'PUT', '/schedule/hours', { hours: SHAHI_WEEK })).status, 200);
  const code = (res: { body: any }) => res.body.error?.code;
  const eventPosts = () => calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/events'));
  const connectCalendar = () =>
    pool!.query(
      `INSERT INTO google_calendar_connection (status, refresh_token_enc, access_token_enc, access_token_expires_at, scopes)
       VALUES ('connected', $1, $2, now() + interval '1 hour', $3)`,
      [encrypt('1//refresh', 'refresh_token'), encrypt('ya29.access', 'access_token'), SCOPES.join(' ')],
    );
  const signIn = async (email: string) => {
    const login = await realFetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'schedule test password' }),
    });
    return login.headers.getSetCookie()[0]!.split(';')[0]!;
  };
  const cleanUp = async () => {
    await pool!.query('DELETE FROM google_calendar_connection');
    await pool!.query(`DELETE FROM customers WHERE phone_number LIKE '+1555000800%'`); // cascades to appointments
    await resetSchedule(pool!);
  };

  before(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    assert(address && typeof address === 'object');
    api = `http://127.0.0.1:${address.port}/api`;
    await prepareTestDatabase(pool!);
    await migrate();
    const hash = await hashPassword('schedule test password');
    // Upserts: the admin's business audit history (008) is append-only, so that account outlives every run.
    const staff = (email: string, name: string, role: string) =>
      pool!.query(
        `INSERT INTO staff_users (email, full_name, role, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT ((lower(email))) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, password_hash = EXCLUDED.password_hash, is_active = true
         RETURNING id`,
        [email, name, role, hash],
      );
    adminId = (await staff('schedule-admin@example.test', 'Schedule Admin', 'admin')).rows[0].id;
    agentId = (await staff('schedule-agent@example.test', 'Schedule Agent', 'agent')).rows[0].id;
    cookies.admin = await signIn('schedule-admin@example.test');
    cookies.agent = await signIn('schedule-agent@example.test');
    demo = (await pool!.query(`INSERT INTO services (name, duration_minutes) VALUES ('Schedule test demo', 30) RETURNING id`)).rows[0].id;
    long = (await pool!.query(`INSERT INTO services (name, duration_minutes) VALUES ('Schedule test long', 60) RETURNING id`)).rows[0].id;
  });

  beforeEach(async () => {
    calls = [];
    google = () => {
      throw new Error('unexpected Google call');
    };
    await cleanUp();
  });

  after(async () => {
    server.close();
    try {
      if (isDatabaseVerified()) {
        await cleanUp();
        await pool!.query(`DELETE FROM services WHERE name LIKE 'Schedule test %'`);
        const ours = `SELECT id FROM staff_users WHERE email IN ('schedule-admin@example.test', 'schedule-agent@example.test')`;
        await pool!.query(`DELETE FROM staff_sessions WHERE staff_id IN (${ours})`);
        // A staff member with business audit history cannot be deleted (008), so the admin is kept for the next run.
        await pool!.query(`DELETE FROM staff_users s WHERE id IN (${ours}) AND NOT EXISTS (SELECT 1 FROM business_audit_events b WHERE b.staff_id = s.id)`);
      }
    } finally {
      globalThis.fetch = realFetch;
      await closePool();
    }
  });

  it('migration 007 starts with no hours, no closed dates and a 0-minute buffer', async () => {
    const res = await call('agent', 'GET', '/schedule');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, {
      timezone: 'Asia/Kolkata', slotMinutes: 30, maxAdvanceDays: 14, bufferMinutes: 0, hoursConfigured: false, weeklyHours: [], closedDates: [],
    });
    // The database refuses impossible hours and a second settings row, whatever the API does.
    await assert.rejects(pool!.query(`INSERT INTO opening_hours (weekday, opens_at, closes_at) VALUES (1, '17:00', '10:00')`));
    await assert.rejects(pool!.query(`INSERT INTO opening_hours (weekday, opens_at, closes_at) VALUES (7, '10:00', '10:00')`));
    await assert.rejects(pool!.query(`INSERT INTO booking_settings (id) VALUES (false)`));
    await assert.rejects(pool!.query(`UPDATE booking_settings SET buffer_minutes = 241`));
  });

  it('agents read the schedule but only admins change it; signed out is refused', async () => {
    assert.equal((await call('none', 'GET', '/schedule')).status, 401);
    assert.equal((await call('none', 'PUT', '/schedule/hours', { hours: SHAHI_WEEK })).status, 401);
    for (const [method, path, body] of [
      ['PUT', '/schedule/hours', { hours: SHAHI_WEEK }],
      ['PUT', '/schedule/settings', { bufferMinutes: 0 }],
      ['POST', '/schedule/closed-dates', { day: MONDAY }],
      ['DELETE', `/schedule/closed-dates/${MONDAY}`, undefined],
    ] as const) {
      const res = await call('agent', method, path, body);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(code(res), 'FORBIDDEN');
    }
    assert.equal((await call('agent', 'GET', '/schedule')).body.data.hoursConfigured, false); // nothing changed

    const saved = await call('admin', 'PUT', '/schedule/hours', { hours: SHAHI_WEEK });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.hoursConfigured, true);
    assert.deepEqual(saved.body.data.weeklyHours, SHAHI_WEEK); // Monday to Saturday 10:00-17:00, no Sunday
    assert.equal((await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 0 })).status, 200);
  });

  it('invalid hours, buffers and dates are refused and leave the saved week unchanged', async () => {
    await setWeek();
    for (const hours of [[{ weekday: 1, opensAt: '17:00', closesAt: '10:00' }], [{ weekday: 1, opensAt: '10:00', closesAt: '24:00' }], [SHAHI_WEEK[0], SHAHI_WEEK[0]]]) {
      assert.equal(code(await call('admin', 'PUT', '/schedule/hours', { hours })), 'VALIDATION_ERROR');
    }
    for (const bufferMinutes of [7, 300, -5]) assert.equal(code(await call('admin', 'PUT', '/schedule/settings', { bufferMinutes })), 'VALIDATION_ERROR');
    assert.equal(code(await call('admin', 'POST', '/schedule/closed-dates', { day: '31/12/2026' })), 'VALIDATION_ERROR');
    assert.equal(code(await call('admin', 'DELETE', '/schedule/closed-dates/tomorrow')), 'VALIDATION_ERROR');
    assert.deepEqual((await call('agent', 'GET', '/schedule')).body.data.weeklyHours, SHAHI_WEEK);
  });

  it('Monday to Saturday: 14 slots from 10:00 IST, the last ending exactly at 17:00 IST', async () => {
    await setWeek();
    for (const weekday of [1, 2, 3, 4, 5, 6]) {
      const day = next(weekday);
      const slots = await slotsOn(day);
      assert.equal(slots.length, 14, day);
      assert.equal(slots[0]!.start.toISOString(), ist(day, '10:00').toISOString());
      assert.equal(slots.at(-1)!.start.toISOString(), ist(day, '16:30').toISOString());
      assert.equal(slots.at(-1)!.end.toISOString(), ist(day, '17:00').toISOString());
      assert.ok(slots.every((s, i) => s.start.getTime() === ist(day, '10:00').getTime() + i * 30 * MIN && s.end.getTime() - s.start.getTime() === 30 * MIN));
    }
    // The 60-minute service: the last start is 16:00, so it still ends by 17:00.
    assert.equal((await slotsOn(MONDAY, long)).at(-1)!.start.toISOString(), ist(MONDAY, '16:00').toISOString());
  });

  it('Sunday is closed: no slots, and booking is refused', async () => {
    await setWeek();
    assert.deepEqual(await slotsOn(SUNDAY), []);
    assert.equal(code(await book(ist(SUNDAY, '11:00'))), 'OUTSIDE_OPENING_HOURS');
  });

  it('enforces opening, closing and the slot grid on the server', async () => {
    await setWeek();
    assert.equal(code(await book(ist(MONDAY, '09:30'))), 'OUTSIDE_OPENING_HOURS'); // before 10:00
    assert.equal(code(await book(ist(MONDAY, '17:00'))), 'OUTSIDE_OPENING_HOURS'); // at closing
    assert.equal(code(await book(ist(MONDAY, '16:30'), { serviceId: long })), 'OUTSIDE_OPENING_HOURS'); // would end 17:30
    assert.equal(code(await book(ist(MONDAY, '10:15'))), 'NOT_A_SLOT');
    const last = await book(ist(MONDAY, '16:30'));
    assert.equal(last.status, 201);
    assert.equal(new Date(last.body.data.endsAt).toISOString(), ist(MONDAY, '17:00').toISOString());
    const first = await book(ist(MONDAY, '10:00'), { customerPhone: OTHER });
    assert.equal(first.status, 201);
    // Stored as UTC: 10:00 IST is 04:30Z.
    const { rows } = await pool!.query(`SELECT to_char(starts_at AT TIME ZONE 'UTC', 'HH24:MI') AS utc FROM appointments WHERE id = $1`, [first.body.data.id]);
    assert.equal(rows[0].utc, '04:30');
    assert.equal(code(await call('agent', 'POST', `/appointments/${first.body.data.id}/reschedule`, { startsAt: ist(MONDAY, '18:00').toISOString() })), 'OUTSIDE_OPENING_HOURS');
    assert.equal((await call('agent', 'POST', `/appointments/${first.body.data.id}/reschedule`, { startsAt: ist(MONDAY, '10:30').toISOString() })).status, 200);
  });

  it('day boundaries follow IST, not UTC or the browser', async () => {
    await pool!.query(`INSERT INTO opening_hours (weekday, opens_at, closes_at) VALUES (1, '00:00', '23:59')`);
    const slots = await slotsOn(MONDAY);
    assert.equal(slots[0]!.start.toISOString(), ist(MONDAY, '00:00').toISOString()); // previous UTC date, 18:30Z
    const previousUtcDate = new Date(new Date(`${MONDAY}T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10);
    assert.equal(slots[0]!.start.toISOString(), `${previousUtcDate}T18:30:00.000Z`);
    assert.ok(slots.every((s) => s.start >= ist(MONDAY, '00:00') && s.end <= ist(MONDAY, '23:59')));
    assert.equal(slots.at(-1)!.start.toISOString(), ist(MONDAY, '23:00').toISOString());
    // 23:30 IST Monday is 18:00Z Monday; 00:30 IST Tuesday is 19:00Z Monday (a UTC Monday, but Tuesday in IST: closed).
    const tuesday = new Date(ist(MONDAY, '00:30').getTime() + 86_400_000);
    assert.equal(tuesday.getUTCDate(), ist(MONDAY, '23:30').getUTCDate());
    assert.equal(code(await book(tuesday)), 'OUTSIDE_OPENING_HOURS');
  });

  it('refuses overlapping appointments', async () => {
    await setWeek();
    assert.equal((await book(ist(MONDAY, '11:00'))).status, 201);
    assert.equal(code(await book(ist(MONDAY, '11:00'), { customerPhone: OTHER })), 'SLOT_TAKEN');
    assert.equal(code(await book(ist(MONDAY, '10:30'), { customerPhone: OTHER, serviceId: long })), 'SLOT_TAKEN');
    assert.equal((await book(ist(MONDAY, '11:30'), { customerPhone: OTHER })).status, 201); // back-to-back with a 0 buffer
  });

  it('a buffer keeps a gap around every appointment; 0 allows back-to-back', async () => {
    await setWeek();
    assert.equal((await book(ist(MONDAY, '12:00'))).status, 201);
    assert.equal((await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 30 })).body.data.bufferMinutes, 30);
    const starts = (await slotsOn(MONDAY)).map((s) => s.start.toISOString());
    for (const blocked of ['11:30', '12:00', '12:30']) assert.ok(!starts.includes(ist(MONDAY, blocked).toISOString()), blocked);
    for (const free of ['11:00', '13:00']) assert.ok(starts.includes(ist(MONDAY, free).toISOString()), free);
    assert.equal(code(await book(ist(MONDAY, '12:30'), { customerPhone: OTHER })), 'SLOT_TAKEN');
    await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 0 });
    assert.equal((await book(ist(MONDAY, '12:30'), { customerPhone: OTHER })).status, 201);
  });

  it('closed dates have no slots and refuse bookings until removed', async () => {
    await setWeek();
    const added = await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY, reason: 'Office holiday' });
    assert.equal(added.status, 201);
    assert.deepEqual(added.body.data, { day: MONDAY, reason: 'Office holiday' });
    assert.equal(code(await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY })), 'ALREADY_CLOSED');
    assert.deepEqual((await call('agent', 'GET', '/schedule')).body.data.closedDates, [{ day: MONDAY, reason: 'Office holiday' }]);
    assert.deepEqual(await slotsOn(MONDAY), []);
    assert.equal(code(await book(ist(MONDAY, '11:00'))), 'OUTSIDE_OPENING_HOURS');
    assert.equal((await call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`)).status, 200);
    assert.equal(code(await call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`)), 'NOT_FOUND');
    assert.equal((await book(ist(MONDAY, '11:00'))).status, 201);
  });

  it('refuses bookings more than 14 days ahead, and offers no slots there', async () => {
    await setWeek();
    const far = next(3, 16); // a Wednesday 16+ days ahead
    assert.equal(code(await book(ist(far, '11:00'))), 'TOO_FAR_AHEAD');
    assert.deepEqual(await slotsOn(far), []);
    const id = (await book(ist(MONDAY, '11:00'))).body.data.id;
    assert.equal(code(await call('agent', 'POST', `/appointments/${id}/reschedule`, { startsAt: ist(far, '11:00').toISOString() })), 'TOO_FAR_AHEAD');
    await resetSchedule(pool!); // the limit applies even before hours are configured
    assert.equal(code(await book(ist(far, '11:00'))), 'TOO_FAR_AHEAD');
  });

  it('a pending request holds the slot without a calendar event; confirming creates exactly one event', async () => {
    await setWeek();
    await connectCalendar();
    google = (c) => (c.url.pathname.endsWith('/freeBusy') ? freeBusy() : c.method === 'POST' ? json(200, { id: 'evt-confirm-1' }) : json(200, {}));
    const pending = await book(ist(MONDAY, '14:00'), { status: 'pending', notes: 'Wants a CRM demo' });
    assert.equal(pending.status, 201);
    assert.equal(pending.body.data.status, 'pending');
    assert.equal(pending.body.data.googleCalendarEventId, null);
    assert.equal(pending.body.data.confirmedAt, null);
    assert.equal(eventPosts().length, 0); // no calendar event for a pending request
    assert.equal(code(await book(ist(MONDAY, '14:00'), { customerPhone: OTHER })), 'SLOT_TAKEN'); // the slot is held
    assert.ok(!(await slotsOn(MONDAY)).some((s) => s.start.getTime() === ist(MONDAY, '14:00').getTime()));

    // Moving a pending request creates no event either.
    const id = pending.body.data.id;
    assert.equal((await call('agent', 'POST', `/appointments/${id}/reschedule`, { startsAt: ist(MONDAY, '14:30').toISOString() })).status, 200);
    assert.ok(!calls.some((c) => c.method === 'PATCH' || c.method === 'POST' && c.url.pathname.endsWith('/events')));

    const confirmed = await call('agent', 'POST', `/appointments/${id}/confirm`);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.data.status, 'confirmed');
    assert.equal(confirmed.body.data.googleCalendarEventId, 'evt-confirm-1');
    assert.ok(confirmed.body.data.confirmedAt);
    assert.equal(eventPosts().length, 1);
    const event = JSON.parse(eventPosts()[0]!.body);
    assert.deepEqual(event.start, { dateTime: ist(MONDAY, '14:30').toISOString() });
    assert.match(event.description, /Wants a CRM demo/);
    const { rows } = await pool!.query('SELECT confirmed_by FROM appointments WHERE id = $1', [id]);
    assert.equal(rows[0].confirmed_by, agentId);
    assert.equal(code(await call('agent', 'POST', `/appointments/${id}/confirm`)), 'NOT_PENDING');
    assert.equal(eventPosts().length, 1);
  });

  it('confirming checks the slot again: a new Google busy time or a closed date keeps it pending, with no event', async () => {
    await setWeek();
    await connectCalendar();
    let busy: { start: string; end: string }[] = [];
    google = (c) => (c.url.pathname.endsWith('/freeBusy') ? freeBusy(busy) : json(200, { id: 'evt-should-not-exist' }));
    const id = (await book(ist(MONDAY, '15:00'), { status: 'pending' })).body.data.id;
    busy = [{ start: ist(MONDAY, '15:00').toISOString(), end: ist(MONDAY, '15:30').toISOString() }];
    assert.equal(code(await call('agent', 'POST', `/appointments/${id}/confirm`)), 'SLOT_BUSY_IN_CALENDAR');
    busy = [];
    await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY });
    assert.equal(code(await call('agent', 'POST', `/appointments/${id}/confirm`)), 'OUTSIDE_OPENING_HOURS');
    const { rows } = await pool!.query('SELECT status, google_calendar_event_id, confirmed_at FROM appointments WHERE id = $1', [id]);
    assert.deepEqual(rows[0], { status: 'pending', google_calendar_event_id: null, confirmed_at: null });
    assert.equal(eventPosts().length, 0);
  });

  it('without Google Calendar, confirming works in the database only; cancelled requests cannot be confirmed', async () => {
    await setWeek();
    const id = (await book(ist(MONDAY, '10:00'), { status: 'pending' })).body.data.id;
    const confirmed = await call('agent', 'POST', `/appointments/${id}/confirm`);
    assert.deepEqual([confirmed.body.data.status, confirmed.body.data.googleCalendarEventId], ['confirmed', null]);
    const other = (await book(ist(MONDAY, '11:00'), { status: 'pending', customerPhone: OTHER })).body.data.id;
    await call('agent', 'POST', `/appointments/${other}/cancel`);
    assert.equal(code(await call('agent', 'POST', `/appointments/${other}/confirm`)), 'APPOINTMENT_NOT_ACTIVE');
    assert.equal(code(await call('agent', 'POST', '/appointments/00000000-0000-4000-8000-000000000000/confirm')), 'NOT_FOUND');
    assert.equal((await call('none', 'POST', `/appointments/${id}/confirm`)).status, 401);
    assert.equal(calls.length, 0);
  });

  it('a staff booking saved as confirmed records who confirmed it and gets its event straight away', async () => {
    await setWeek();
    await connectCalendar();
    google = (c) => (c.url.pathname.endsWith('/freeBusy') ? freeBusy() : json(200, { id: 'evt-direct-1' }));
    const booked = await book(ist(MONDAY, '13:00'), { status: 'confirmed' });
    assert.deepEqual([booked.body.data.status, booked.body.data.googleCalendarEventId], ['confirmed', 'evt-direct-1']);
    assert.ok(booked.body.data.confirmedAt);
    const { rows } = await pool!.query('SELECT confirmed_by FROM appointments WHERE id = $1', [booked.body.data.id]);
    assert.equal(rows[0].confirmed_by, agentId);
  });

  it('backward compatible: with no hours configured, any future time can be booked, Sunday included', async () => {
    assert.equal((await book(ist(SUNDAY, '03:10'))).status, 201);
    const window = { serviceId: demo, from: ist(SUNDAY, '00:00').toISOString(), to: ist(SUNDAY, '06:00').toISOString() };
    const res = await call('agent', 'GET', `/appointments/availability?${new URLSearchParams(window)}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 12 - 2); // every 30 minutes, minus the two slots touching 03:10-03:40
  });

  // --- Concurrency and the business audit trail (008).

  const scheduleChanges = () =>
    [
      ['replaceHours', () => call('admin', 'PUT', '/schedule/hours', { hours: SHAHI_WEEK }), 200],
      ['setBuffer', () => call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 15 }), 200],
      ['addClosedDate', () => call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY, reason: 'Office holiday' }), 201],
      ['removeClosedDate', () => call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`), 200],
    ] as const;
  /** Business audit events written since `since` (a database timestamp), oldest first. */
  const auditSince = async (since: Date) =>
    (await pool!.query(`SELECT staff_id, action, details FROM business_audit_events WHERE created_at > $1 ORDER BY created_at`, [since])).rows;
  const dbNow = async (): Promise<Date> => (await pool!.query('SELECT clock_timestamp() AS t')).rows[0].t;

  it('every schedule change waits for the booking lock, pg_advisory_xact_lock(3, 0), before it changes anything', async () => {
    for (const [name, change, status] of scheduleChanges()) {
      const holder = await pool!.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(3, 0)'); // what every booking change holds
        let finished = false;
        const pending = change().finally(() => (finished = true));
        // Two-int4 advisory keys appear in pg_locks as classid = 3, objid = 0, objsubid = 2.
        for (let i = 0; ; i++) {
          const { rows } = await pool!.query(
            `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = 3 AND objid = 0 AND objsubid = 2 AND NOT granted`,
          );
          if (rows[0].n === 1) break;
          assert.ok(i < 200, `${name} never waited for the booking lock`);
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(finished, false, name);
        await holder.query('COMMIT');
        assert.equal((await pending).status, status, name);
      } finally {
        await holder.query('ROLLBACK').catch(() => {}); // only matters if an assertion failed while the lock was held
        holder.release();
      }
    }
  });

  it('each schedule change records one audit event with the acting staff member and before/after values', async () => {
    const since = await dbNow();
    const MONDAY_ONLY = [SHAHI_WEEK[0]!];
    assert.equal((await call('admin', 'PUT', '/schedule/hours', { hours: SHAHI_WEEK })).status, 200);
    assert.equal((await call('admin', 'PUT', '/schedule/hours', { hours: MONDAY_ONLY })).status, 200);
    assert.equal((await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 15 })).status, 200);
    assert.equal((await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY, reason: 'Office holiday' })).status, 201);
    assert.equal(code(await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY })), 'ALREADY_CLOSED'); // no event
    assert.equal((await call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`)).status, 200);
    assert.equal(code(await call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`)), 'NOT_FOUND'); // no event
    assert.equal(code(await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 7 })), 'VALIDATION_ERROR'); // no event
    assert.equal((await call('agent', 'PUT', '/schedule/settings', { bufferMinutes: 30 })).status, 403); // no event

    assert.deepEqual(await auditSince(since), [
      { staff_id: adminId, action: 'opening_hours_replaced', details: { before: [], after: SHAHI_WEEK } },
      { staff_id: adminId, action: 'opening_hours_replaced', details: { before: SHAHI_WEEK, after: MONDAY_ONLY } },
      { staff_id: adminId, action: 'booking_buffer_changed', details: { before: 0, after: 15 } },
      { staff_id: adminId, action: 'closed_date_added', details: { after: { day: MONDAY, reason: 'Office holiday' } } },
      { staff_id: adminId, action: 'closed_date_removed', details: { before: { day: MONDAY, reason: 'Office holiday' } } },
    ]);
  });

  it('if the audit insert fails, the schedule change rolls back with it', async () => {
    await setWeek();
    await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 10 });
    await call('admin', 'POST', '/schedule/closed-dates', { day: MONDAY, reason: 'Office holiday' });
    const saved = (await call('agent', 'GET', '/schedule')).body.data;
    const since = await dbNow();
    await withTemporaryTrigger(
      pool!,
      { name: 'test_fail_business_audit', table: 'business_audit_events', timing: 'BEFORE INSERT', body: `RAISE EXCEPTION 'test: audit insert failed';` },
      async () => {
        for (const [label, res] of [
          ['replaceHours', await call('admin', 'PUT', '/schedule/hours', { hours: [SHAHI_WEEK[0]] })],
          ['setBuffer', await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 30 })],
          ['addClosedDate', await call('admin', 'POST', '/schedule/closed-dates', { day: next(2), reason: 'Should not stay' })],
          ['removeClosedDate', await call('admin', 'DELETE', `/schedule/closed-dates/${MONDAY}`)],
        ] as const) {
          assert.equal(res.status, 500, label);
        }
      },
    );
    assert.deepEqual((await call('agent', 'GET', '/schedule')).body.data, saved);
    assert.deepEqual(await auditSince(since), []);
  });

  it('business audit events cannot be updated, deleted or truncated, even with the 005 maintenance setting', async () => {
    assert.equal((await call('admin', 'PUT', '/schedule/settings', { bufferMinutes: 5 })).status, 200);
    const count = async () => (await pool!.query('SELECT count(*)::int AS n FROM business_audit_events')).rows[0].n as number;
    const before = await count();
    assert.ok(before > 0);
    const attempt = (sql: string) => pool!.query(sql).then(() => 'succeeded', (err: Error) => err.message);
    assert.match(await attempt(`UPDATE business_audit_events SET action = 'closed_date_added'`), /append-only \(UPDATE refused\)/);
    assert.match(await attempt(`DELETE FROM business_audit_events`), /append-only \(DELETE refused\)/);
    assert.match(await attempt(`TRUNCATE business_audit_events`), /append-only \(TRUNCATE refused\)/);
    assert.match(await attempt(`TRUNCATE business_audit_events CASCADE`), /append-only \(TRUNCATE refused\)/);
    const c = await pool!.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL receptionist.audit_maintenance = 'on'`); // conversation_events' bypass does not apply here
      await assert.rejects(c.query('DELETE FROM business_audit_events'), /append-only \(DELETE refused\)/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    // A staff member with business audit history cannot be deleted (RESTRICT).
    await assert.rejects(pool!.query('DELETE FROM staff_users WHERE id = $1', [adminId]), /business_audit_events/);
    await assert.rejects(pool!.query(`INSERT INTO business_audit_events (staff_id, action) VALUES ($1, 'not_an_action')`, [adminId]));
    assert.equal(await count(), before);
  });
});
