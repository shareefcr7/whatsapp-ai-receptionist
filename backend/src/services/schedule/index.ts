import type { PoolClient, QueryResultRow } from 'pg';
import { inTransaction, query } from '../../database/pool.ts';
import type { ClosedDateInput, OpeningHoursInput } from '../../types/api.ts';
import { AppError } from '../../types/errors.ts';
import type { TimeRange } from '../calendar/index.ts';

// ponytail: fixed for this one business, and the dashboard shows the same zone (frontend/src/lib/format.ts). Make it a
// setting only if a second business with another timezone ever uses this app.
export const BUSINESS_TIMEZONE = 'Asia/Kolkata';
export const SLOT_MINUTES = 30;
export const MAX_ADVANCE_DAYS = 14;

export interface WeeklyHours {
  weekday: number; // ISO: 1 = Monday ... 7 = Sunday
  opensAt: string; // HH:MM, business-local
  closesAt: string;
}
export interface ClosedDate {
  day: string; // YYYY-MM-DD, business-local
  reason: string | null;
}
export interface Schedule {
  timezone: string;
  slotMinutes: number;
  maxAdvanceDays: number;
  bufferMinutes: number;
  hoursConfigured: boolean;
  weeklyHours: WeeklyHours[];
  closedDates: ClosedDate[];
}

/**
 * Every booking change and every schedule change takes this lock, so check-then-insert cannot race (also across
 * servers), and a booking is never checked against hours, a buffer or closed dates that are changing at that moment.
 * ponytail: one global lock and one booking at a time for the whole business; per-staff capacity needs a staff picker first.
 * The wait is bounded: each waiter holds a pool connection, and the holder may be waiting on Google, so after
 * BOOKING_LOCK_TIMEOUT the request answers "busy" instead. Later lock waits in the transaction are unbounded, as before.
 */
export const BOOKING_LOCK_TIMEOUT = '3s';
export async function lockBookings(c: PoolClient): Promise<void> {
  await c.query(`SET LOCAL lock_timeout = '${BOOKING_LOCK_TIMEOUT}'`);
  try {
    await c.query('SELECT pg_advisory_xact_lock(3, 0)');
  } catch (err) {
    if ((err as { code?: unknown })?.code === '55P03') {
      throw new AppError(409, 'BOOKING_BUSY', 'Another booking or schedule change is in progress. Please try again.');
    }
    throw err;
  }
  await c.query('SET LOCAL lock_timeout TO DEFAULT');
}

type BusinessAuditAction = 'opening_hours_replaced' | 'booking_buffer_changed' | 'closed_date_added' | 'closed_date_removed';
/** In the caller's transaction, so the change and its audit event commit or roll back together. Settings values only. */
const audit = (c: PoolClient, staffId: string, action: BusinessAuditAction, details: object) =>
  c.query('INSERT INTO business_audit_events (staff_id, action, details) VALUES ($1, $2, $3)', [staffId, action, JSON.stringify(details)]);

type Db = PoolClient | null;
const rowsOf = async <T extends QueryResultRow>(c: Db, sql: string, params: unknown[] = []): Promise<T[]> =>
  c ? (await c.query<T>(sql, params)).rows : await query<T>(sql, params);

/**
 * The opening periods (as UTC instants) of every business-local day that `range` touches, without closed dates.
 * null when no hours are configured at all: booking then accepts any future time, as before Stage 1.
 * The conversion runs in PostgreSQL (`local timestamp AT TIME ZONE zone`), which applies the zone's real offset.
 */
export async function openingIntervals(c: Db, range: TimeRange): Promise<TimeRange[] | null> {
  const rows = await rowsOf<{ configured: boolean; start: Date | null; end: Date | null }>(
    c,
    `SELECT EXISTS (SELECT 1 FROM opening_hours) AS configured, o.start, o.end
     FROM (SELECT 1) one
     LEFT JOIN (
       SELECT (g.d + h.opens_at) AT TIME ZONE $3 AS "start", (g.d + h.closes_at) AT TIME ZONE $3 AS "end"
       FROM (SELECT generate_series(($1::timestamptz AT TIME ZONE $3)::date, ($2::timestamptz AT TIME ZONE $3)::date, interval '1 day')::date AS d) g
       JOIN opening_hours h ON h.weekday = extract(isodow FROM g.d)
       WHERE NOT EXISTS (SELECT 1 FROM closed_dates cd WHERE cd.day = g.d)
     ) o ON true
     ORDER BY o.start`,
    [range.start, range.end, BUSINESS_TIMEZONE],
  );
  if (!rows[0]?.configured) return null;
  return rows.filter((r) => r.start && r.end).map((r) => ({ start: r.start!, end: r.end! }));
}

/** The UTC range of one business-local day (YYYY-MM-DD). */
export async function businessDay(day: string): Promise<TimeRange> {
  const [row] = await query<{ start: Date; end: Date }>(
    `SELECT $1::date::timestamp AT TIME ZONE $2 AS "start", ($1::date + 1)::timestamp AT TIME ZONE $2 AS "end"`,
    [day, BUSINESS_TIMEZONE],
  );
  return row!;
}

export async function bufferMinutes(c: Db): Promise<number> {
  const [row] = await rowsOf<{ buffer: number }>(c, 'SELECT COALESCE((SELECT buffer_minutes FROM booking_settings), 0) AS buffer');
  return row!.buffer;
}

/** True when `slot` is too close to `b`: the buffer keeps that much free time on both sides of every blocked period. */
export const clashes = (b: TimeRange, slot: TimeRange, bufferMs: number) =>
  b.start.getTime() - bufferMs < slot.end.getTime() && slot.start.getTime() < b.end.getTime() + bufferMs;

/**
 * Free slots inside the opening periods. Starts step from each opening time (10:00, 10:30, ...), a slot must end by
 * closing time and must fall inside `window`, and nothing may clash with a blocked period (database or Google).
 * Pure, so the rules are tested without a database.
 */
export function slotsWithin(
  open: TimeRange[],
  blocked: TimeRange[],
  { durationMs, bufferMs, stepMs, window }: { durationMs: number; bufferMs: number; stepMs: number; window: TimeRange },
): TimeRange[] {
  const slots: TimeRange[] = [];
  for (const o of open) {
    const end = Math.min(o.end.getTime(), window.end.getTime());
    const skip = Math.max(0, Math.ceil((window.start.getTime() - o.start.getTime()) / stepMs));
    for (let t = o.start.getTime() + skip * stepMs; t + durationMs <= end; t += stepMs) {
      const slot = { start: new Date(t), end: new Date(t + durationMs) };
      if (!blocked.some((b) => clashes(b, slot, bufferMs))) slots.push(slot);
    }
  }
  return slots;
}

const hhmm = (column: string) => `to_char(${column}, 'HH24:MI')`;
const weeklyHours = (c: Db) =>
  rowsOf<WeeklyHours & QueryResultRow>(
    c,
    `SELECT weekday, ${hhmm('opens_at')} AS "opensAt", ${hhmm('closes_at')} AS "closesAt" FROM opening_hours ORDER BY weekday`,
  );

export const scheduleService = {
  async read(): Promise<Schedule> {
    const [hours, closed, buffer] = await Promise.all([
      weeklyHours(null),
      // Today and later only: past holidays no longer matter.
      query<ClosedDate & Record<string, unknown>>(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, reason FROM closed_dates WHERE day >= (now() AT TIME ZONE $1)::date ORDER BY day`,
        [BUSINESS_TIMEZONE],
      ),
      bufferMinutes(null),
    ]);
    return {
      timezone: BUSINESS_TIMEZONE,
      slotMinutes: SLOT_MINUTES,
      maxAdvanceDays: MAX_ADVANCE_DAYS,
      bufferMinutes: buffer,
      hoursConfigured: hours.length > 0,
      weeklyHours: hours,
      closedDates: closed,
    };
  },

  /** Replaces the whole week in one transaction: bookings see the old week or the new one, never a mix. */
  async replaceHours({ hours }: OpeningHoursInput, staffId: string): Promise<Schedule> {
    await inTransaction(async (c) => {
      await lockBookings(c);
      const before = await weeklyHours(c);
      await c.query('DELETE FROM opening_hours');
      await c.query(
        `INSERT INTO opening_hours (weekday, opens_at, closes_at, updated_by)
         SELECT * , $4::uuid FROM unnest($1::smallint[], $2::time[], $3::time[])`,
        [hours.map((h) => h.weekday), hours.map((h) => h.opensAt), hours.map((h) => h.closesAt), staffId],
      );
      await audit(c, staffId, 'opening_hours_replaced', { before, after: await weeklyHours(c) });
    });
    console.info(`Opening hours changed by staff ${staffId}`);
    return scheduleService.read();
  },

  async setBuffer(minutes: number, staffId: string): Promise<Schedule> {
    await inTransaction(async (c) => {
      await lockBookings(c);
      const before = await bufferMinutes(c);
      await c.query('UPDATE booking_settings SET buffer_minutes = $1, updated_by = $2', [minutes, staffId]);
      await audit(c, staffId, 'booking_buffer_changed', { before, after: minutes });
    });
    console.info(`Booking buffer set to ${minutes} minutes by staff ${staffId}`);
    return scheduleService.read();
  },

  async addClosedDate({ day, reason }: ClosedDateInput, staffId: string): Promise<ClosedDate> {
    const row = await inTransaction(async (c) => {
      await lockBookings(c);
      const [added] = await rowsOf<ClosedDate & QueryResultRow>(
        c,
        `INSERT INTO closed_dates (day, reason, created_by) VALUES ($1, $2, $3) ON CONFLICT (day) DO NOTHING
         RETURNING to_char(day, 'YYYY-MM-DD') AS day, reason`,
        [day, reason, staffId],
      );
      if (!added) throw new AppError(409, 'ALREADY_CLOSED', 'That date is already marked closed.');
      await audit(c, staffId, 'closed_date_added', { after: added });
      return added;
    });
    console.info(`Closed date ${day} added by staff ${staffId}`);
    return row;
  },

  async removeClosedDate(day: string, staffId: string): Promise<void> {
    await inTransaction(async (c) => {
      await lockBookings(c);
      const [removed] = await rowsOf<ClosedDate & QueryResultRow>(
        c,
        `DELETE FROM closed_dates WHERE day = $1 RETURNING to_char(day, 'YYYY-MM-DD') AS day, reason`,
        [day],
      );
      if (!removed) throw new AppError(404, 'NOT_FOUND', 'That date is not marked closed.');
      await audit(c, staffId, 'closed_date_removed', { before: removed });
    });
    console.info(`Closed date ${day} removed by staff ${staffId}`);
  },
};
