import { CalendarCheck, CalendarX, ChevronLeft, ChevronRight, Clock, Plus } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  Card,
  CustomerCell,
  DataStateNotice,
  DataTable,
  EmptyState,
  ErrorState,
  Field,
  FormError,
  iconButtonClass,
  inputClass,
  PageHeader,
  primaryButtonClass,
  secondaryButtonClass,
  Skeleton,
  StatusBadge,
  SuccessNotice,
} from '../components/ui';
import type { Column } from '../components/ui';
import { apiRequest, useApi } from '../lib/api';
import type { Appointment, Conversation, Lead, Service, Slot } from '../lib/api';
import { BUSINESS_TIME_ZONE_LABEL, businessDate, formatDateTime, formatStatus, formatTime } from '../lib/format';
import { useSubmit } from '../lib/useSubmit';
import { HandledByBadge, OptedOutBadge, useAiAutoReplyEnabled } from './ConversationDetail';

const PAGE_SIZE = 20;

function ListPage<T extends { id: string }>(props: {
  title: string;
  description: string;
  endpoint: string;
  statuses: readonly string[];
  /** A function when cells need to reload the list after an action. */
  columns: Column<T>[] | ((refetch: () => void) => Column<T>[]);
  noun: string;
  emptyDetail: string;
  actions?: ReactNode;
  /** Shown above the table, e.g. a form; gets refetch so it can reload the list. */
  top?: (refetch: () => void) => ReactNode;
}) {
  // Filter and page live in the URL, so they survive reloads and can be shared.
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const query = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE), ...(status && { status }) });
  const { result, error, loading, refetch } = useApi<T[]>(`${props.endpoint}?${query}`);
  const total = result?.meta.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const update = (next: { status?: string; page?: number }) => {
    const nextStatus = next.status ?? status;
    const nextPage = next.page ?? 1;
    setParams({ ...(nextStatus && { status: nextStatus }), ...(nextPage > 1 && { page: String(nextPage) }) });
  };

  return (
    <>
      <PageHeader title={props.title} description={props.description}>
        <label className="flex items-center gap-2 text-sm text-stone-600">
          Status
          <select
            value={status}
            onChange={(e) => update({ status: e.target.value })}
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-sm text-stone-900"
          >
            <option value="">All</option>
            {props.statuses.map((s) => (
              <option key={s} value={s}>
                {formatStatus(s)}
              </option>
            ))}
          </select>
        </label>
        {props.actions}
      </PageHeader>
      <DataStateNotice state={result?.meta.dataState} />
      <Card>
        {props.top?.(refetch)}
        {loading ? (
          <Skeleton rows={6} />
        ) : error ? (
          <ErrorState error={error} onRetry={refetch} />
        ) : result?.data.length ? (
          <>
            <DataTable columns={typeof props.columns === 'function' ? props.columns(refetch) : props.columns} rows={result.data} />
            <div className="flex items-center justify-between border-t border-stone-100 px-5 py-3 text-sm text-stone-600">
              <span className="tabular-nums">
                {total} {total === 1 ? props.noun : `${props.noun}s`} · page {page} of {lastPage}
              </span>
              <span className="flex gap-1">
                <button aria-label="Previous page" disabled={page <= 1} onClick={() => update({ page: page - 1 })} className="rounded-lg border border-stone-300 p-1.5 hover:bg-stone-50 disabled:opacity-40">
                  <ChevronLeft className="size-4" aria-hidden />
                </button>
                <button aria-label="Next page" disabled={page >= lastPage} onClick={() => update({ page: page + 1 })} className="rounded-lg border border-stone-300 p-1.5 hover:bg-stone-50 disabled:opacity-40">
                  <ChevronRight className="size-4" aria-hidden />
                </button>
              </span>
            </div>
          </>
        ) : result?.meta.dataState === 'database_not_configured' ? (
          <EmptyState title={`Cannot load ${props.noun}s`}>Connect a database to see real records.</EmptyState>
        ) : status || page > 1 ? (
          <EmptyState title={`No matching ${props.noun}s`}>Try a different status or page.</EmptyState>
        ) : (
          <EmptyState title={`No ${props.noun}s yet`}>{props.emptyDetail}</EmptyState>
        )}
      </Card>
    </>
  );
}

export function Conversations() {
  const aiAutoReplyEnabled = useAiAutoReplyEnabled();
  return (
    <ListPage<Conversation>
      title="Conversations"
      description="Customer threads handled by the AI and your staff."
      endpoint="/conversations"
      noun="conversation"
      statuses={['waiting', 'open', 'handover_requested', 'human_active', 'closed']}
      emptyDetail="Threads appear here once WhatsApp messaging is connected."
      columns={[
        {
          header: 'Customer',
          cell: (c) => (
            <Link to={`/conversations/${c.id}`} className="block rounded hover:text-brand-700 hover:underline" aria-label={`Open conversation with ${c.customerName ?? c.customerPhone}`}>
              <CustomerCell name={c.customerName} phone={c.customerPhone} />
            </Link>
          ),
        },
        { header: 'Last message', cell: (c) => <p className="line-clamp-2 max-w-sm text-stone-600">{c.lastMessage ?? '—'}</p> },
        { header: 'Messages', cell: (c) => <span className="tabular-nums">{c.messageCount}</span> },
        {
          header: 'Status',
          cell: (c) => (
            <div className="flex flex-col items-start gap-1">
              <StatusBadge status={c.status} />
              {c.optedOut && <OptedOutBadge />}
            </div>
          ),
        },
        { header: 'Handled by', cell: (c) => <HandledByBadge status={c.status} staffName={c.assignedStaffName} aiAutoReplyEnabled={aiAutoReplyEnabled} /> },
        { header: 'Last activity', cell: (c) => <span className="whitespace-nowrap text-stone-600">{formatDateTime(c.lastMessageAt)}</span> },
      ]}
    />
  );
}

export function Leads() {
  return (
    <ListPage<Lead>
      title="Leads"
      description="Potential customers captured from conversations."
      endpoint="/leads"
      noun="lead"
      statuses={['new', 'contacted', 'qualified', 'converted', 'lost']}
      emptyDetail="Leads appear here once lead capture is built."
      columns={[
        { header: 'Customer', cell: (l) => <CustomerCell name={l.customerName} phone={l.customerPhone} /> },
        { header: 'Interest', cell: (l) => <p className="line-clamp-2 max-w-sm text-stone-600">{l.interest ?? l.serviceName ?? '—'}</p> },
        { header: 'Source', cell: (l) => <span className="text-stone-600">{formatStatus(l.source)}</span> },
        { header: 'Status', cell: (l) => <StatusBadge status={l.status} /> },
        { header: 'Created', cell: (l) => <span className="whitespace-nowrap text-stone-600">{formatDateTime(l.createdAt)}</span> },
      ]}
    />
  );
}

const MAX_ADVANCE_DAYS = 14;

/**
 * A business-local date, then the free slots the server offers for it. The browser does no timezone maths: the date is
 * sent as YYYY-MM-DD and the chosen slot's start goes back exactly as the server sent it.
 */
function SlotPicker({ serviceId, value, onChange, errors }: { serviceId: string; value: string; onChange: (start: string) => void; errors?: string[] | undefined }) {
  const [day, setDay] = useState(businessDate());
  const slots = useApi<Slot[]>(`/appointments/availability?${new URLSearchParams({ serviceId, day })}`);
  const pill = 'rounded-lg border px-2.5 py-1 text-sm tabular-nums';
  return (
    <div className="grid gap-3 sm:col-span-2 sm:grid-cols-[12rem_1fr] lg:col-span-3">
      <Field label={`Date (${BUSINESS_TIME_ZONE_LABEL})`}>
        <input
          className={inputClass}
          type="date"
          min={businessDate()}
          max={businessDate(MAX_ADVANCE_DAYS)}
          value={day}
          onChange={(e) => {
            setDay(e.target.value);
            onChange('');
          }}
        />
      </Field>
      <div className="text-sm font-medium">
        <span className="mb-1 block">Free times ({BUSINESS_TIME_ZONE_LABEL})</span>
        {slots.loading ? (
          <p className="py-1.5 text-xs font-normal text-stone-500">Loading free times…</p>
        ) : slots.error ? (
          <FormError error={slots.error} />
        ) : !slots.result?.data.length ? (
          <p className="py-1.5 text-xs font-normal text-stone-600">No free times on this day: it may be closed, fully booked or more than {MAX_ADVANCE_DAYS} days ahead.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5 font-normal">
            {slots.result.data.map((s) => (
              <button
                type="button"
                key={s.start}
                aria-pressed={value === s.start}
                onClick={() => onChange(s.start)}
                className={value === s.start ? `${pill} border-brand-600 bg-brand-600 text-white` : `${pill} border-stone-300 bg-white hover:bg-stone-50`}
              >
                {formatTime(s.start)}–{formatTime(s.end)}
              </button>
            ))}
          </div>
        )}
        {errors?.map((message) => (
          <span key={message} role="alert" className="mt-1 block text-xs font-normal text-red-700">
            {message}
          </span>
        ))}
      </div>
    </div>
  );
}

function BookingForm({ onDone, onCancel }: { onDone: (message: string) => void; onCancel: () => void }) {
  const services = useApi<Service[]>('/services?limit=100&status=active');
  const [serviceId, setServiceId] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [status, setStatus] = useState<'pending' | 'confirmed'>('pending');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [notes, setNotes] = useState('');
  const { busy, error, run } = useSubmit();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const ok = await run(async () => {
      await apiRequest('/appointments', { method: 'POST', body: { serviceId, startsAt, status, customerPhone, customerName, notes } });
    });
    const who = customerName.trim() || customerPhone.trim();
    if (ok) onDone(status === 'pending' ? `Saved a pending request for ${who} at ${formatDateTime(startsAt)}. Confirm it when agreed.` : `Booked ${who} for ${formatDateTime(startsAt)}.`);
  }

  return (
    <form onSubmit={submit} noValidate className="border-b border-stone-100 bg-stone-50 px-5 py-4">
      <fieldset disabled={busy} className="space-y-3">
        <h3 className="text-sm font-semibold">New appointment</h3>
        <p className="text-xs text-stone-600">
          A pending request holds the time but is not added to Google Calendar until a staff member confirms it. A confirmed booking is added straight away
          when Google Calendar is connected. No WhatsApp message is sent.
        </p>
        <FormError error={error} />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Service" errors={error?.details?.serviceId}>
            <select
              className={inputClass}
              value={serviceId}
              onChange={(e) => {
                setServiceId(e.target.value);
                setStartsAt('');
              }}
            >
              <option value="">Choose…</option>
              {services.result?.data.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.durationMinutes} min)
                </option>
              ))}
            </select>
          </Field>
          <Field label="Status" errors={error?.details?.status}>
            <select className={inputClass} value={status} onChange={(e) => setStatus(e.target.value as 'pending' | 'confirmed')}>
              <option value="pending">Pending: customer request, needs confirmation</option>
              <option value="confirmed">Confirmed now</option>
            </select>
          </Field>
          <div className="hidden lg:block" />
          {serviceId ? (
            <SlotPicker key={serviceId} serviceId={serviceId} value={startsAt} onChange={setStartsAt} errors={error?.details?.startsAt} />
          ) : (
            <p className="text-xs text-stone-600 sm:col-span-2 lg:col-span-3">Choose a service to see free times.</p>
          )}
          <Field label="Customer WhatsApp number" errors={error?.details?.customerPhone}>
            <input className={inputClass} type="tel" placeholder="+919876543210" value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} />
          </Field>
          <Field label="Customer name (optional)" errors={error?.details?.customerName}>
            <input className={inputClass} value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
          </Field>
          <Field label="Notes (optional)" errors={error?.details?.notes}>
            <input className={inputClass} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
        <div className="flex gap-2">
          <button type="submit" className={primaryButtonClass} disabled={!startsAt}>
            {busy ? 'Saving…' : status === 'pending' ? 'Save pending request' : 'Book and confirm'}
          </button>
          <button type="button" onClick={onCancel} className={secondaryButtonClass}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function RescheduleForm({ appointment, onDone, onCancel }: { appointment: Appointment; onDone: (message: string) => void; onCancel: () => void }) {
  const [startsAt, setStartsAt] = useState('');
  const { busy, error, run } = useSubmit();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const ok = await run(async () => {
      await apiRequest(`/appointments/${appointment.id}/reschedule`, { method: 'POST', body: { startsAt } });
    });
    if (ok) onDone(`Moved to ${formatDateTime(startsAt)}.`);
  }

  return (
    <form onSubmit={submit} noValidate className="border-b border-stone-100 bg-stone-50 px-5 py-4">
      <fieldset disabled={busy} className="space-y-3">
        <h3 className="text-sm font-semibold">
          Reschedule {appointment.customerName ?? appointment.customerPhone}, now {formatDateTime(appointment.startsAt)}
        </h3>
        <FormError error={error} />
        {appointment.serviceId ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <SlotPicker serviceId={appointment.serviceId} value={startsAt} onChange={setStartsAt} errors={error?.details?.startsAt} />
          </div>
        ) : (
          <p className="text-sm text-stone-600">This appointment's service has been deleted, so no free times can be found. Cancel it and book again.</p>
        )}
        <div className="flex gap-2">
          <button type="submit" className={primaryButtonClass} disabled={!startsAt}>
            {busy ? 'Saving…' : 'Reschedule'}
          </button>
          <button type="button" onClick={onCancel} className={secondaryButtonClass}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

const isLive = (a: Appointment) => a.status === 'pending' || a.status === 'confirmed';

export function Appointments() {
  const [editing, setEditing] = useState<Appointment | 'new' | null>(null);
  const [notice, setNotice] = useState('');
  const cancel = useSubmit();
  const confirm = useSubmit();

  const finish = (refetch: () => void) => (message: string) => {
    setEditing(null);
    setNotice(message);
    refetch();
  };

  async function cancelAppointment(a: Appointment, refetch: () => void) {
    if (!window.confirm(`Cancel the appointment for ${a.customerName ?? a.customerPhone} on ${formatDateTime(a.startsAt)}? The customer is not messaged.`)) return;
    setNotice('');
    const ok = await cancel.run(async () => {
      await apiRequest(`/appointments/${a.id}/cancel`, { method: 'POST' });
    });
    if (ok) finish(refetch)('Appointment cancelled.');
  }

  async function confirmAppointment(a: Appointment, refetch: () => void) {
    if (!window.confirm(`Confirm the appointment for ${a.customerName ?? a.customerPhone} on ${formatDateTime(a.startsAt)}? It is added to Google Calendar if connected. The customer is not messaged.`)) return;
    setNotice('');
    const ok = await confirm.run(async () => {
      await apiRequest(`/appointments/${a.id}/confirm`, { method: 'POST' });
    });
    if (ok) finish(refetch)('Appointment confirmed.');
  }

  return (
    <ListPage<Appointment>
      title="Appointments"
      description={`Bookings made by staff, in ${BUSINESS_TIME_ZONE_LABEL}. Customer requests stay pending until a staff member confirms them; the AI never books or confirms.`}
      endpoint="/appointments"
      noun="appointment"
      statuses={['pending', 'confirmed', 'cancelled', 'completed', 'no_show']}
      emptyDetail="Use New appointment to book a customer."
      actions={
        <button
          onClick={() => {
            setNotice('');
            setEditing('new');
          }}
          className={primaryButtonClass}
        >
          <Plus className="size-4" aria-hidden /> New appointment
        </button>
      }
      top={(refetch) => (
        <>
          {notice && (
            <div className="px-5 pt-4">
              <SuccessNotice>{notice}</SuccessNotice>
            </div>
          )}
          {(cancel.error || confirm.error) && (
            <div className="px-5 pt-4">
              <FormError error={cancel.error ?? confirm.error} />
            </div>
          )}
          {editing === 'new' && <BookingForm onDone={finish(refetch)} onCancel={() => setEditing(null)} />}
          {editing && editing !== 'new' && <RescheduleForm key={editing.id} appointment={editing} onDone={finish(refetch)} onCancel={() => setEditing(null)} />}
        </>
      )}
      columns={(refetch) => [
        { header: 'Customer', cell: (a) => <CustomerCell name={a.customerName} phone={a.customerPhone} /> },
        { header: 'Service', cell: (a) => <span className="text-stone-600">{a.serviceName ?? '—'}</span> },
        { header: 'Starts', cell: (a) => <span className="whitespace-nowrap">{formatDateTime(a.startsAt)}</span> },
        { header: 'Ends', cell: (a) => <span className="whitespace-nowrap text-stone-600">{formatDateTime(a.endsAt)}</span> },
        { header: 'Status', cell: (a) => <StatusBadge status={a.status} /> },
        { header: 'Calendar', cell: (a) => <span className="text-stone-600">{a.googleCalendarEventId ? 'Added' : '—'}</span> },
        {
          header: 'Actions',
          cell: (a) =>
            isLive(a) && (
              <span className="flex gap-1">
                {a.status === 'pending' && (
                  <button
                    aria-label={`Confirm appointment for ${a.customerName ?? a.customerPhone}`}
                    title="Confirm"
                    className={iconButtonClass}
                    disabled={confirm.busy}
                    onClick={() => confirmAppointment(a, refetch)}
                  >
                    <CalendarCheck className="size-4" aria-hidden />
                  </button>
                )}
                <button
                  aria-label={`Reschedule ${a.customerName ?? a.customerPhone}`}
                  className={iconButtonClass}
                  onClick={() => {
                    setNotice('');
                    setEditing(a);
                  }}
                >
                  <Clock className="size-4" aria-hidden />
                </button>
                <button aria-label={`Cancel appointment for ${a.customerName ?? a.customerPhone}`} className={iconButtonClass} disabled={cancel.busy} onClick={() => cancelAppointment(a, refetch)}>
                  <CalendarX className="size-4" aria-hidden />
                </button>
              </span>
            ),
        },
      ]}
    />
  );
}
