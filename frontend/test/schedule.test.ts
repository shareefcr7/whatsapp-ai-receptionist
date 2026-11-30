// Dashboard times are always IST (Asia/Kolkata), whatever timezone the staff device uses.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUSINESS_TIME_ZONE, businessDate, daySlots, formatDateTime, formatTime } from '../src/lib/format.ts';

describe('business timezone formatting', () => {
  it('shows instants in IST with the label, not in the device timezone', () => {
    assert.equal(BUSINESS_TIME_ZONE, 'Asia/Kolkata');
    // 04:30 UTC is 10:00 IST; 11:30 UTC is 17:00 IST.
    assert.equal(formatTime('2026-12-01T04:30:00Z'), '10:00');
    assert.equal(formatTime('2026-12-01T11:30:00Z'), '17:00');
    const text = formatDateTime('2026-12-01T04:30:00Z');
    assert.match(text, /IST$/);
    assert.match(text, /10:00/);
    assert.equal(formatDateTime(null), '—');
  });

  it('the business date changes at midnight IST, not at midnight UTC', () => {
    const late = Date.parse('2026-11-30T18:29:00Z'); // 23:59 IST on 30 November
    assert.equal(businessDate(0, late), '2026-11-30');
    assert.equal(businessDate(0, late + 60_000), '2026-12-01'); // 00:00 IST, still 30 November in UTC
    assert.equal(businessDate(14, late), '2026-12-14');
    assert.match(formatDateTime('2026-11-30T18:30:00Z'), /Dec/); // 1 December in IST
  });

  it('10:00 to 17:00 in 30-minute slots is 14 starts, the last at 16:30', () => {
    const starts = daySlots('10:00', '17:00', 30);
    assert.equal(starts.length, 14);
    assert.deepEqual([starts[0], starts.at(-1)], ['10:00', '16:30']);
    assert.deepEqual(daySlots('10:00', '10:20', 30), []);
  });
});
