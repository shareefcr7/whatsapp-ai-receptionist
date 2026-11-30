/**
 * Every time in the dashboard is shown in the business timezone, whatever timezone the staff device is set to.
 * The same zone as BUSINESS_TIMEZONE in backend/src/services/schedule/index.ts (GET /schedule reports it).
 */
export const BUSINESS_TIME_ZONE = 'Asia/Kolkata';
export const BUSINESS_TIME_ZONE_LABEL = 'IST';

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const text = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: BUSINESS_TIME_ZONE }).format(new Date(iso));
  return `${text} ${BUSINESS_TIME_ZONE_LABEL}`;
}

/** A time of day in the business timezone, such as 10:30. */
export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: BUSINESS_TIME_ZONE }).format(new Date(iso));
}

/** The business-local date (YYYY-MM-DD) `days` days from `now`: what a date input means. */
export function businessDate(days = 0, now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE }).format(new Date(now + days * 86_400_000));
}

/** The start times (HH:MM) of every slot that fits between opening and closing. */
export function daySlots(opensAt: string, closesAt: string, minutes: number): string[] {
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const starts: string[] = [];
  for (let m = toMin(opensAt); m + minutes <= toMin(closesAt); m += minutes) {
    starts.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return starts;
}

export function formatStatus(status: string): string {
  // 'waiting' is a conversation list filter, not a stored status: a requested handover, or open while the AI is off.
  if (status === 'waiting') return 'Waiting for staff';
  const words = status.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
