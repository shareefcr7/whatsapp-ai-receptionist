import type { PoolClient } from 'pg';
import { inTransaction, query } from '../../database/pool.ts';
import type { APPOINTMENT_STATUSES, BookingInput, ListQuery, Page } from '../../types/api.ts';
import { AppError } from '../../types/errors.ts';
import { CALENDAR_ABSENT, calendarService, withCalendarToken } from '../calendar/index.ts';
import type { TimeRange } from '../calendar/index.ts';
import { bufferMinutes, businessDay, clashes, lockBookings, MAX_ADVANCE_DAYS, openingIntervals, SLOT_MINUTES, slotsWithin } from '../schedule/index.ts';

export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

export interface Appointment {
  id: string;
  customerName: string | null;
  customerPhone: string;
  serviceId: string | null;
  serviceName: string | null;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  confirmedAt: string | null;
  googleCalendarEventId: string | null;
}

const SELECT = `
  SELECT a.id, c.name AS "customerName", c.phone_number AS "customerPhone", a.service_id AS "serviceId", s.name AS "serviceName",
         a.starts_at AS "startsAt", a.ends_at AS "endsAt", a.status, a.confirmed_at AS "confirmedAt",
         a.google_calendar_event_id AS "googleCalendarEventId"
  FROM appointments a
  JOIN customers c ON c.id = a.customer_id
  LEFT JOIN services s ON s.id = a.service_id`;

const LIVE = `status IN ('pending', 'confirmed')`;
const SLOT_STEP_MS = SLOT_MINUTES * 60_000;
const MAX_WINDOW_MS = 14 * 24 * 60 * 60_000;
const MAX_ADVANCE_MS = MAX_ADVANCE_DAYS * 24 * 60 * 60_000;

async function calendarBusy(range: TimeRange): Promise<TimeRange[] | null> {
  try {
    return await calendarService.listBusy(range);
  } catch (err) {
    if (err instanceof AppError && CALENDAR_ABSENT.has(err.code)) return null;
    throw err;
  }
}

/** For an appointment booked while Calendar was connected: if it has since been disconnected, the database still changes. */
async function syncEvent(appointmentId: string, change: () => Promise<unknown>) {
  try {
    await change();
  } catch (err) {
    if (!(err instanceof AppError && CALENDAR_ABSENT.has(err.code))) throw err;
    console.warn(`Appointment ${appointmentId}: Google Calendar is not connected, so its calendar event was not updated`);
  }
}

async function activeService(c: PoolClient | null, serviceId: string) {
  const sql = 'SELECT name, duration_minutes AS "durationMinutes" FROM services WHERE id = $1 AND is_active';
  const rows = c ? (await c.query(sql, [serviceId])).rows : await query(sql, [serviceId]);
  const service = rows[0] as { name: string; durationMinutes: number } | undefined;
  if (!service) throw new AppError(404, 'SERVICE_NOT_FOUND', 'That service does not exist or is not active.');
  return service;
}

function requireFuture(start: Date) {
  if (start.getTime() <= Date.now()) throw new AppError(400, 'SLOT_IN_PAST', 'Choose a time in the future.');
}

/** Book or move: in the future and at most MAX_ADVANCE_DAYS ahead. */
function requireBookable(start: Date) {
  requireFuture(start);
  if (start.getTime() > Date.now() + MAX_ADVANCE_MS) {
    throw new AppError(400, 'TOO_FAR_AHEAD', `Bookings can be made at most ${MAX_ADVANCE_DAYS} days ahead.`);
  }
}

/**
 * Rejects a slot outside opening hours (once hours are configured: also Sundays and closed dates), off the slot grid,
 * or within the buffer of a live appointment (database) or a busy time in Google Calendar.
 * `ignore.id` is the appointment being moved or confirmed; `ignore.old` is its slot when it has a calendar event.
 */
async function assertFree(c: PoolClient, slot: TimeRange, ignore?: { id: string; old?: TimeRange | undefined }) {
  const open = await openingIntervals(c, slot);
  if (open) {
    const period = open.find((o) => o.start <= slot.start && slot.end <= o.end);
    if (!period) throw new AppError(409, 'OUTSIDE_OPENING_HOURS', 'That time is outside opening hours, or the business is closed that day.');
    if ((slot.start.getTime() - period.start.getTime()) % SLOT_STEP_MS) {
      throw new AppError(409, 'NOT_A_SLOT', `Choose one of the ${SLOT_MINUTES}-minute slots.`);
    }
  }
  const buffer = await bufferMinutes(c);
  const clash = await c.query(
    `SELECT 1 FROM appointments WHERE ${LIVE}
       AND tstzrange(starts_at - make_interval(mins => $4), ends_at + make_interval(mins => $4)) && tstzrange($1::timestamptz, $2::timestamptz)
       AND id IS DISTINCT FROM $3::uuid LIMIT 1`,
    [slot.start, slot.end, ignore?.id ?? null, buffer],
  );
  if (clash.rowCount) throw new AppError(409, 'SLOT_TAKEN', 'That time overlaps another appointment (or its buffer).');
  const bufferMs = buffer * 60_000;
  const busy = await calendarBusy({ start: new Date(slot.start.getTime() - bufferMs), end: new Date(slot.end.getTime() + bufferMs) });
  // ponytail: on reschedule, busy blocks inside the old slot are taken to be this appointment's own event; a different
  // event sharing those exact minutes would be missed. Google's freeBusy cannot say which event a block belongs to.
  const old = ignore?.old;
  const blocking = busy?.filter((b) => !(old && b.start >= old.start && b.end <= old.end));
  if (blocking?.some((b) => clashes(b, slot, bufferMs))) throw new AppError(409, 'SLOT_BUSY_IN_CALENDAR', 'Google Calendar shows that time as busy.');
  return busy !== null;
}

const eventFor = (serviceName: string, customer: { name: string | null; phone: string }, slot: TimeRange, notes?: string | null) => ({
  ...slot,
  summary: `${serviceName}: ${customer.name ?? customer.phone}`,
  description: [`Customer: ${customer.name ?? ''} ${customer.phone}`.trim(), notes].filter(Boolean).join('\n'),
});

async function loadLive(c: PoolClient, id: string) {
  const { rows } = await c.query(
    `SELECT a.id, a.status, a.starts_at AS "startsAt", a.ends_at AS "endsAt", a.notes, a.google_calendar_event_id AS "eventId",
            s.name AS "serviceName", s.duration_minutes AS "durationMinutes", c.name AS "customerName", c.phone_number AS phone
     FROM appointments a JOIN customers c ON c.id = a.customer_id LEFT JOIN services s ON s.id = a.service_id
     WHERE a.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
  if (!['pending', 'confirmed'].includes(row.status)) throw new AppError(409, 'APPOINTMENT_NOT_ACTIVE', `This appointment is ${row.status}.`);
  return row as { id: string; status: 'pending' | 'confirmed'; startsAt: Date; endsAt: Date; notes: string | null; eventId: string | null; serviceName: string | null; durationMinutes: number | null; customerName: string | null; phone: string };
}

const fetchOne = async (id: string) => (await query<Appointment & Record<string, unknown>>(`${SELECT} WHERE a.id = $1`, [id]))[0]!;

export const bookingService = {
  async list({ page, limit, status }: ListQuery<AppointmentStatus>): Promise<Page<Appointment>> {
    const [rows, count] = await Promise.all([
      query<Appointment & Record<string, unknown>>(
        `${SELECT} WHERE ($1::text IS NULL OR a.status = $1) ORDER BY a.starts_at DESC LIMIT $2 OFFSET $3`,
        [status ?? null, limit, (page - 1) * limit],
      ),
      query<{ total: number }>(
        'SELECT count(*)::int AS total FROM appointments WHERE ($1::text IS NULL OR status = $1)',
        [status ?? null],
      ),
    ]);
    return { rows, total: count[0]?.total ?? 0 };
  },

  /** Confirmed or pending appointments that have not started. */
  upcoming: (limit: number) =>
    query<Appointment & Record<string, unknown>>(
      `${SELECT} WHERE a.${LIVE} AND a.starts_at >= now() ORDER BY a.starts_at LIMIT $1`,
      [limit],
    ),

  /**
   * Free slots that fit the service: in one business-local day (YYYY-MM-DD) or a window of at most 14 days, in the
   * future, at most MAX_ADVANCE_DAYS ahead. Once opening hours are configured, slots step every SLOT_MINUTES from
   * opening time and end by closing time; without them (as before Stage 1), any time of day on the same grid.
   */
  async checkAvailability(serviceId: string, range: { day: string } | { from: Date; to: Date }): Promise<TimeRange[]> {
    const { start: from, end: to } = 'day' in range ? await businessDay(range.day) : { start: range.from, end: range.to };
    if (to <= from || to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw new AppError(400, 'BAD_WINDOW', 'Choose a window that ends after it starts and spans at most 14 days.');
    }
    const { durationMinutes } = await activeService(null, serviceId);
    // A slot may start right up to the advance limit, so the window ends one duration later.
    const window = {
      start: new Date(Math.max(from.getTime(), Date.now())),
      end: new Date(Math.min(to.getTime(), Date.now() + MAX_ADVANCE_MS + durationMinutes * 60_000)),
    };
    if (window.end <= window.start) return [];
    const buffer = (await bufferMinutes(null)) * 60_000;
    const around = { start: new Date(window.start.getTime() - buffer), end: new Date(window.end.getTime() + buffer) };
    const taken = await query<{ start: Date; end: Date }>(
      `SELECT starts_at AS "start", ends_at AS "end" FROM appointments WHERE ${LIVE} AND tstzrange(starts_at, ends_at) && tstzrange($1::timestamptz, $2::timestamptz)`,
      [around.start, around.end],
    );
    const blocked = [...taken, ...((await calendarBusy(around)) ?? [])];
    const open = (await openingIntervals(null, window)) ?? [
      { start: new Date(Math.ceil(window.start.getTime() / SLOT_STEP_MS) * SLOT_STEP_MS), end: window.end },
    ];
    const latestStart = Date.now() + MAX_ADVANCE_MS;
    return slotsWithin(open, blocked, { durationMs: durationMinutes * 60_000, bufferMs: buffer, stepMs: SLOT_STEP_MS, window }).filter(
      (s) => s.start.getTime() <= latestStart,
    );
  },

  /**
   * Saves a pending or confirmed appointment. Only a confirmed one gets a Google Calendar event (when connected): it is
   * created inside the transaction and deleted again if saving fails, so a failed booking leaves nothing behind.
   * A pending one holds the slot until staff confirm it.
   */
  async book(input: BookingInput, staffId: string): Promise<Appointment> {
    requireBookable(input.startsAt);
    const confirmed = input.status === 'confirmed';
    const id = await withCalendarToken(() => inTransaction(async (c) => {
      await lockBookings(c);
      const service = await activeService(c, input.serviceId);
      const slot = { start: input.startsAt, end: new Date(input.startsAt.getTime() + service.durationMinutes * 60_000) };
      const useCalendar = await assertFree(c, slot);
      const customer = (
        await c.query<{ id: string; name: string | null }>(
          `INSERT INTO customers (phone_number, name) VALUES ($1, $2)
           ON CONFLICT (phone_number) DO UPDATE SET name = COALESCE(EXCLUDED.name, customers.name)
           RETURNING id, name`,
          [input.customerPhone, input.customerName],
        )
      ).rows[0]!;
      const eventId = useCalendar && confirmed
        ? (await calendarService.createEvent(eventFor(service.name, { name: customer.name, phone: input.customerPhone }, slot, input.notes))).eventId
        : null;
      try {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO appointments (customer_id, service_id, starts_at, ends_at, status, notes, google_calendar_event_id, confirmed_at, confirmed_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END, CASE WHEN $8 THEN $9::uuid END) RETURNING id`,
          [customer.id, input.serviceId, slot.start, slot.end, input.status, input.notes, eventId, confirmed, staffId],
        );
        return rows[0]!.id;
      } catch (err) {
        if (eventId) await calendarService.deleteEvent(eventId).catch(() => console.error(`Booking failed and its calendar event ${eventId} could not be removed`));
        throw err;
      }
    }));
    console.info(`Appointment ${id} booked (${input.status}) by staff ${staffId}`);
    return fetchOne(id);
  },

  /**
   * Staff confirmation of a pending appointment. Checks the slot again (hours, closed dates, overlaps and Google may have
   * changed since it was requested), then creates the calendar event and records who confirmed it. On any failure the
   * appointment stays pending and no event is left behind.
   */
  async confirm(id: string, staffId: string): Promise<Appointment> {
    await withCalendarToken(() => inTransaction(async (c) => {
      await lockBookings(c);
      const a = await loadLive(c, id);
      if (a.status !== 'pending') throw new AppError(409, 'NOT_PENDING', 'Only a pending appointment can be confirmed.');
      requireFuture(a.startsAt);
      const slot = { start: a.startsAt, end: a.endsAt };
      const useCalendar = await assertFree(c, slot, { id });
      const eventId = useCalendar
        ? (await calendarService.createEvent(eventFor(a.serviceName ?? 'Appointment', { name: a.customerName, phone: a.phone }, slot, a.notes))).eventId
        : null;
      try {
        await c.query(
          `UPDATE appointments SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2, google_calendar_event_id = $3 WHERE id = $1`,
          [id, staffId, eventId],
        );
      } catch (err) {
        if (eventId) await calendarService.deleteEvent(eventId).catch(() => console.error(`Confirming failed and its calendar event ${eventId} could not be removed`));
        throw err;
      }
    }));
    console.info(`Appointment ${id} confirmed by staff ${staffId}`);
    return fetchOne(id);
  },

  /** Keeps the service's duration. The calendar event moves before the database commits; a failed move changes nothing. */
  async reschedule(id: string, startsAt: Date, staffId: string): Promise<Appointment> {
    requireBookable(startsAt);
    await withCalendarToken(() => inTransaction(async (c) => {
      await lockBookings(c);
      const a = await loadLive(c, id);
      const duration = a.durationMinutes ? a.durationMinutes * 60_000 : a.endsAt.getTime() - a.startsAt.getTime();
      const slot = { start: startsAt, end: new Date(startsAt.getTime() + duration) };
      // Only an appointment with a calendar event has its own busy block in Google to look past.
      await assertFree(c, slot, { id, old: a.eventId ? { start: a.startsAt, end: a.endsAt } : undefined });
      await c.query('UPDATE appointments SET starts_at = $2, ends_at = $3, reminder_sent_at = NULL WHERE id = $1', [id, slot.start, slot.end]);
      if (a.eventId) await syncEvent(id, () => calendarService.updateEvent(a.eventId!, eventFor(a.serviceName ?? 'Appointment', { name: a.customerName, phone: a.phone }, slot, a.notes)));
    }));
    console.info(`Appointment ${id} rescheduled by staff ${staffId}`);
    return fetchOne(id);
  },

  /** Removes the calendar event (already gone counts as removed), then marks the appointment cancelled. */
  async cancel(id: string, staffId: string): Promise<Appointment> {
    await withCalendarToken(() => inTransaction(async (c) => {
      await lockBookings(c);
      const a = await loadLive(c, id);
      await c.query(`UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [id]);
      if (a.eventId) await syncEvent(id, () => calendarService.deleteEvent(a.eventId!));
    }));
    console.info(`Appointment ${id} cancelled by staff ${staffId}`);
    return fetchOne(id);
  },
};
