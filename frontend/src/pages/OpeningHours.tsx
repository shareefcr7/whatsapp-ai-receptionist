import { CircleAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Card, EmptyState, ErrorState, Field, FormError, iconButtonClass, inputClass, PageHeader, primaryButtonClass, Skeleton, SuccessNotice } from '../components/ui';
import { apiRequest, useApi } from '../lib/api';
import type { Schedule } from '../lib/api';
import { useAuth } from '../lib/auth';
import { BUSINESS_TIME_ZONE, BUSINESS_TIME_ZONE_LABEL, businessDate, daySlots } from '../lib/format';
import { useSubmit } from '../lib/useSubmit';

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "1 December 2026", from a YYYY-MM-DD business-local date (formatted as a date only, so no timezone shift). */
const longDate = (day: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));

function Warning({ children }: { children: ReactNode }) {
  return (
    <p className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

function WeekForm({ schedule, isAdmin, onSaved }: { schedule: Schedule; isAdmin: boolean; onSaved: (message: string) => void }) {
  const [days, setDays] = useState(() =>
    WEEKDAYS.map((_, i) => {
      const saved = schedule.weeklyHours.find((h) => h.weekday === i + 1);
      return { open: Boolean(saved), opensAt: saved?.opensAt ?? '10:00', closesAt: saved?.closesAt ?? '17:00' };
    }),
  );
  const { busy, error, run } = useSubmit();
  const set = (i: number, change: Partial<(typeof days)[number]>) => setDays((d) => d.map((day, j) => (j === i ? { ...day, ...change } : day)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const hours = days.flatMap((d, i) => (d.open ? [{ weekday: i + 1, opensAt: d.opensAt, closesAt: d.closesAt }] : []));
    const ok = await run(async () => {
      await apiRequest('/schedule/hours', { method: 'PUT', body: { hours } });
    });
    if (ok) onSaved('Opening hours saved.');
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={!isAdmin || busy} className="space-y-4 p-5">
        <FormError error={error} />
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-stone-500">
            <tr>
              <th className="pb-2 font-medium">Day</th>
              <th className="pb-2 font-medium">Open</th>
              <th className="pb-2 font-medium">Opens</th>
              <th className="pb-2 font-medium">Closes</th>
              <th className="hidden pb-2 font-medium sm:table-cell">{schedule.slotMinutes}-minute slots</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {days.map((d, i) => {
              const slots = d.open ? daySlots(d.opensAt, d.closesAt, schedule.slotMinutes) : [];
              return (
                <tr key={WEEKDAYS[i]}>
                  <td className="py-2 pr-3 font-medium">{WEEKDAYS[i]}</td>
                  <td className="py-2 pr-3">
                    <input type="checkbox" aria-label={`${WEEKDAYS[i]} open`} checked={d.open} onChange={(e) => set(i, { open: e.target.checked })} />
                  </td>
                  <td className="py-2 pr-3">
                    <input className={inputClass} type="time" step={300} aria-label={`${WEEKDAYS[i]} opens`} disabled={!d.open} value={d.opensAt} onChange={(e) => set(i, { opensAt: e.target.value })} />
                  </td>
                  <td className="py-2 pr-3">
                    <input className={inputClass} type="time" step={300} aria-label={`${WEEKDAYS[i]} closes`} disabled={!d.open} value={d.closesAt} onChange={(e) => set(i, { closesAt: e.target.value })} />
                  </td>
                  <td className="hidden py-2 text-stone-600 sm:table-cell">
                    {d.open ? (slots.length ? `${slots.length} slots, ${slots[0]} to ${slots.at(-1)}` : 'No slot fits') : 'Closed'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {isAdmin && (
          <div className="flex items-center gap-3">
            <button type="submit" className={primaryButtonClass}>
              {busy ? 'Saving…' : 'Save opening hours'}
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

function BufferForm({ schedule, isAdmin, onSaved }: { schedule: Schedule; isAdmin: boolean; onSaved: (message: string) => void }) {
  const [minutes, setMinutes] = useState(String(schedule.bufferMinutes));
  const { busy, error, run } = useSubmit();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const ok = await run(async () => {
      await apiRequest('/schedule/settings', { method: 'PUT', body: { bufferMinutes: minutes === '' ? null : Number(minutes) } });
    });
    if (ok) onSaved('Buffer saved.');
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={!isAdmin || busy} className="space-y-3 p-5">
        <p className="text-sm text-stone-600">Free time kept before and after every appointment. 0 allows back-to-back appointments.</p>
        <FormError error={error} />
        <div className="flex items-end gap-3">
          <div className="w-40">
            <Field label="Buffer (minutes)" errors={error?.details?.bufferMinutes}>
              <input className={inputClass} type="number" min={0} max={240} step={5} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
            </Field>
          </div>
          {isAdmin && (
            <button type="submit" className={primaryButtonClass}>
              {busy ? 'Saving…' : 'Save buffer'}
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function ClosedDates({ schedule, isAdmin, onSaved }: { schedule: Schedule; isAdmin: boolean; onSaved: (message: string) => void }) {
  const [day, setDay] = useState('');
  const [reason, setReason] = useState('');
  const add = useSubmit();
  const remove = useSubmit();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const ok = await add.run(async () => {
      await apiRequest('/schedule/closed-dates', { method: 'POST', body: { day, reason } });
    });
    if (ok) {
      setDay('');
      setReason('');
      onSaved(`Closed on ${longDate(day)}.`);
    }
  }

  async function reopen(closed: string) {
    if (!window.confirm(`Open again on ${longDate(closed)}? Its normal weekday hours apply.`)) return;
    const ok = await remove.run(async () => {
      await apiRequest(`/schedule/closed-dates/${closed}`, { method: 'DELETE' });
    });
    if (ok) onSaved(`Open again on ${longDate(closed)}.`);
  }

  return (
    <div className="space-y-4 p-5">
      <p className="text-sm text-stone-600">Whole days with no appointments, such as public holidays. Existing appointments on a closed day are not cancelled.</p>
      <FormError error={remove.error} />
      {schedule.closedDates.length ? (
        <ul className="divide-y divide-stone-100 text-sm">
          {schedule.closedDates.map((c) => (
            <li key={c.day} className="flex items-center justify-between gap-3 py-2">
              <span>
                <span className="font-medium">{longDate(c.day)}</span>
                {c.reason && <span className="text-stone-600"> · {c.reason}</span>}
              </span>
              {isAdmin && (
                <button aria-label={`Remove closed date ${c.day}`} className={iconButtonClass} disabled={remove.busy} onClick={() => reopen(c.day)}>
                  <Trash2 className="size-4" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState title="No closed dates">{isAdmin ? 'Add holidays below.' : 'An admin can add holidays.'}</EmptyState>
      )}
      {isAdmin && (
        <form onSubmit={submit} noValidate>
          <fieldset disabled={add.busy} className="space-y-3">
            <FormError error={add.error} />
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-48">
                <Field label={`Date (${BUSINESS_TIME_ZONE_LABEL})`} errors={add.error?.details?.day}>
                  <input className={inputClass} type="date" min={businessDate()} value={day} onChange={(e) => setDay(e.target.value)} />
                </Field>
              </div>
              <div className="min-w-48 flex-1">
                <Field label="Reason (optional)" errors={add.error?.details?.reason}>
                  <input className={inputClass} maxLength={200} placeholder="e.g. Onam" value={reason} onChange={(e) => setReason(e.target.value)} />
                </Field>
              </div>
              <button type="submit" className={primaryButtonClass} disabled={!day}>
                {add.busy ? 'Adding…' : 'Add closed date'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}

export function OpeningHours() {
  const { isAdmin } = useAuth();
  const { result, error, loading, refetch, reload } = useApi<Schedule>('/schedule');
  const schedule = result?.data;
  const [notice, setNotice] = useState('');
  const saved = (message: string) => {
    setNotice(message);
    reload();
  };

  return (
    <>
      <PageHeader
        title="Opening Hours"
        description={`When appointments can be booked. All times are ${BUSINESS_TIME_ZONE} (${BUSINESS_TIME_ZONE_LABEL}).${isAdmin ? '' : ' Only an admin can change this page.'}`}
      />
      {loading ? (
        <Card>
          <Skeleton rows={7} />
        </Card>
      ) : error && !schedule ? (
        <Card>
          <ErrorState error={error} onRetry={refetch} />
        </Card>
      ) : (
        schedule && (
          <div className="space-y-6">
            {notice && <SuccessNotice>{notice}</SuccessNotice>}
            {schedule.timezone !== BUSINESS_TIME_ZONE && (
              <Warning>
                The server uses {schedule.timezone}, but this dashboard shows {BUSINESS_TIME_ZONE}. Times will not match until both are the same.
              </Warning>
            )}
            {!schedule.hoursConfigured && <Warning>No opening hours are saved yet, so bookings are accepted at any future time. Save the weekly hours below to enforce them.</Warning>}
            <Card title="Booking rules">
              <dl className="grid gap-4 p-5 text-sm sm:grid-cols-3">
                <div>
                  <dt className="text-stone-500">Timezone</dt>
                  <dd className="font-medium">
                    {schedule.timezone} ({BUSINESS_TIME_ZONE_LABEL})
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500">Slot length</dt>
                  <dd className="font-medium">{schedule.slotMinutes} minutes, from opening time</dd>
                </div>
                <div>
                  <dt className="text-stone-500">Booking ahead</dt>
                  <dd className="font-medium">Up to {schedule.maxAdvanceDays} days</dd>
                </div>
              </dl>
              <p className="border-t border-stone-100 px-5 py-3 text-xs text-stone-600">
                The AI reads the free-text working hours on Business Information, not this page. Keep them the same.
              </p>
            </Card>
            {/* Keyed by the saved values, so a save (or another admin's change) resets the form to what the server holds. */}
            <Card title="Weekly hours">
              <WeekForm key={JSON.stringify(schedule.weeklyHours)} schedule={schedule} isAdmin={isAdmin} onSaved={saved} />
            </Card>
            <Card title="Buffer between appointments">
              <BufferForm key={schedule.bufferMinutes} schedule={schedule} isAdmin={isAdmin} onSaved={saved} />
            </Card>
            <Card title="Closed dates">
              <ClosedDates schedule={schedule} isAdmin={isAdmin} onSaved={saved} />
            </Card>
          </div>
        )
      )}
    </>
  );
}
