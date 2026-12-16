import { describe, expect, it } from 'vitest';

import {
  applyUndo,
  type Booking,
  bookingKey,
  cancelDeadline,
  cancelRule,
  deadlineText,
  findConfirmation,
  handleBooking,
  type HotelDeps,
  type Ledger,
  planBooking,
  pruneLedger,
  validZone,
  wallClock,
  zonedToUtc,
} from './mail-hotels.js';
import { type Deps, parseReview, runOnce, toBooking } from './mail-review-local.js';

const HOME = 'America/Los_Angeles';
const NOW = new Date('2026-12-16T18:00:00Z'); // 10 am Pacific
const booking: Booking = {
  hotel: 'Hotel Del Mar',
  check_in: '2027-01-20',
  check_out: '2027-01-23',
  confirmation: 'ABC12345',
  address: '1 Ocean Ave, San Diego',
  time_zone: HOME,
  cancel_by: '2027-01-15',
  cancel_time: '23:59',
  cancel_at: '2027-01-16T07:59:00.000Z',
  status: 'confirmed',
};

function fakeDeps() {
  const events: { id: string; title: string; start: string; end: string }[] = [];
  const reminders: { id: string; title: string; due: string }[] = [];
  const deleted: string[] = [];
  const notes: { handle: string; text: string; items?: object[] }[] = [];
  let n = 0;
  const deps: HotelDeps = {
    createEvent: async (ev) => {
      const id = `ev${++n}`;
      events.push({ id, ...ev });
      return id;
    },
    deleteEvent: async (id) => void deleted.push(id),
    addReminder: async (r) => {
      const id = `R${++n}`;
      reminders.push({ id, ...r });
      return id;
    },
    deleteReminder: async (id) => void deleted.push(id),
    notify: async (handle, text, items) => void notes.push({ handle, text, items }),
  };
  return { deps, events, reminders, deleted, notes };
}

describe('time zones', () => {
  it('converts hotel wall-clock times to instants, across DST', () => {
    expect(zonedToUtc('2027-01-15', '23:59', 'Asia/Tokyo').toISOString()).toBe('2027-01-15T14:59:00.000Z');
    expect(zonedToUtc('2027-07-15', '23:59', HOME).toISOString()).toBe('2027-07-16T06:59:00.000Z');
    expect(zonedToUtc('2027-01-15', '18:00', 'Europe/London').toISOString()).toBe('2027-01-15T18:00:00.000Z');
    // 2:30 am does not exist on the spring-forward day: lands within the hour after.
    const gap = zonedToUtc('2027-03-14', '02:30', HOME).getTime();
    expect(gap).toBeGreaterThanOrEqual(Date.parse('2027-03-14T09:30:00Z'));
    expect(gap).toBeLessThanOrEqual(Date.parse('2027-03-14T10:30:00Z'));
  });
  it('validates zones and times', () => {
    expect(validZone('Asia/Bangkok')).toBe('Asia/Bangkok');
    expect(validZone('Mars/Base')).toBeUndefined();
    expect(validZone('PST')).toBeUndefined();
    expect(validZone('IST')).toBeUndefined();
    expect(validZone('UTC')).toBe('UTC');
    expect(wallClock(new Date('2027-01-15T14:59:00Z'), HOME)).toEqual({ date: '2027-01-15', time: '06:59' });
  });
});

describe('cancellation deadline', () => {
  const b = { check_in: '2027-01-20' };
  it('reads the date and time in the hotel zone, or the zone the email states', () => {
    expect(cancelDeadline({ ...b, cancel_by: '2027-01-15', cancel_time: '23:59' }, '', 'Asia/Tokyo')).toBe(
      '2027-01-15T14:59:00.000Z',
    );
    expect(
      cancelDeadline({ ...b, cancel_by: '2027-01-15', cancel_time: '23:59', cancel_zone: HOME }, '', 'Asia/Tokyo'),
    ).toBe('2027-01-16T07:59:00.000Z');
    // No time: the start of that hotel day, so nothing is late.
    expect(cancelDeadline({ ...b, cancel_by: '2027-01-15' }, '', 'Asia/Tokyo')).toBe('2027-01-14T15:00:00.000Z');
    expect(cancelDeadline({ ...b, cancel_by: '2027-02-01' }, '', 'Asia/Tokyo')).toBeUndefined();
  });
  it('counts a rule back from check-in, hotel time', () => {
    const rule = { ...b, check_in_time: '15:00', cancel_policy: 'Free cancellation until 48 hours before check-in' };
    expect(cancelDeadline(rule, '', 'Asia/Tokyo')).toBe('2027-01-18T06:00:00.000Z');
    expect(cancelDeadline({ ...b }, 'Cancel up to 30 hours prior to arrival', 'Europe/Paris')).toBe(
      '2027-01-18T17:00:00.000Z',
    );
    expect(cancelDeadline({ ...b, cancel_policy: '7 days before check-in' }, '', HOME)).toBe(
      '2027-01-13T08:00:00.000Z',
    );
  });
  it('reads terse rate-code policies', () => {
    // Hyatt style: a clock time on the day before arrival, hotel time.
    const day = { ...b, check_in_time: '15:00', cancel_policy: '11:59PM HOTEL TIME 1 DAY BFR ARRV OR PAY 1 NIGHT FEE' };
    expect(cancelDeadline(day, '', HOME)).toBe('2027-01-20T07:59:00.000Z');
    expect(cancelRule(day.cancel_policy, false)).toEqual({ n: 1, unit: 'd', time: '23:59' });
    const hrs = { ...b, check_in_time: '15:00', cancel_policy: '48H PRIOR OR 1NT FEE/ 1NT DEPOSIT AT BOOKING' };
    expect(cancelDeadline(hrs, '', 'America/Denver')).toBe('2027-01-18T22:00:00.000Z');
    expect(cancelRule('Cancel by 6 pm the day before arrival', true)).toEqual({ n: 1, unit: 'd', time: '18:00' });
    // In the body (not the policy line) the arrival word is required.
    expect(cancelRule('Payment is taken 48 hours prior.', true)).toBeUndefined();
  });
  it('has none for non-refundable bookings', () => {
    expect(cancelDeadline({ ...b, cancel_policy: 'Non-refundable rate' }, '48 hours before check-in', HOME)).toBe(
      undefined,
    );
  });
  it('shows hotel time and home time when they differ', () => {
    expect(deadlineText('2027-01-15T14:59:00.000Z', 'Asia/Tokyo', HOME, '2026-12-16', true)).toBe(
      'Fri Jan 15, 2027, 11:59 pm hotel time (Fri Jan 15, 2027, 6:59 am your time)',
    );
    expect(deadlineText('2027-01-16T07:59:00.000Z', HOME, HOME, '2026-12-16', true)).toBe('Fri Jan 15, 2027, 11:59 pm');
    expect(deadlineText('2027-01-14T15:00:00.000Z', 'Asia/Tokyo', HOME, '2026-12-16', false)).toMatch(
      /Jan 15, 2027 \(hotel date; time not stated\)/,
    );
  });
});

describe('plan', () => {
  it('adds the stay through check-out, an event 3 days before and a 9 pm reminder 2 days before', () => {
    const p = planBooking(booking, NOW, HOME, 'alex');
    expect(p.stay).toMatchObject({ start: '2027-01-20', end: '2027-01-24', location: '1 Ocean Ave, San Diego' });
    expect(p.stay.description).toContain('Confirmation: ABC12345');
    expect(p.cancelEvent).toMatchObject({ start: '2027-01-12', end: '2027-01-13' });
    expect(p.reminder?.due).toBe('2027-01-13 21:00');
    expect(p.note).toBeUndefined();
  });
  it('uses the last day as it falls at home: an Asian deadline lands a day earlier in Pacific time', () => {
    // 00:30 Jan 15 in Bangkok = 9:30 am Jan 14 Pacific.
    const bkk = {
      ...booking,
      time_zone: 'Asia/Bangkok',
      cancel_time: '00:30',
      cancel_at: zonedToUtc('2027-01-15', '00:30', 'Asia/Bangkok').toISOString(),
    };
    const p = planBooking(bkk, NOW, HOME, 'alex');
    expect(p.cancelEvent?.start).toBe('2027-01-11');
    expect(p.reminder?.due).toBe('2027-01-12 21:00');
    expect(p.reminder?.notes).toContain('hotel time (Thu Jan 14, 2027, 9:30 am your time)');
  });
  it('skips what is already past and says why', () => {
    const soon = { ...booking, cancel_by: '2026-12-17', cancel_at: '2026-12-18T07:59:00.000Z' };
    const late = planBooking(soon, new Date('2026-12-17T06:00:00Z'), HOME, 'alex');
    expect(late.cancelEvent).toBeUndefined();
    expect(late.reminder).toBeUndefined();
    expect(late.note).toMatch(/ends soon/);
    const gone = planBooking({ ...booking, cancel_at: '2026-12-01T00:00:00.000Z' }, NOW, HOME, 'alex');
    expect(gone.note).toMatch(/ended/);
    expect(gone.cancelEvent).toBeUndefined();
    expect(gone.reminder).toBeUndefined();
    expect(gone.stay.description).toMatch(/Free cancellation ended/);
    // Booked late: "48 hours before check-in" for a stay that starts tomorrow is already past.
    const lateBook = {
      ...booking,
      check_in: '2026-12-17',
      check_out: '2026-12-18',
      check_in_time: '15:00',
      cancel_by: undefined,
    };
    lateBook.cancel_at = cancelDeadline({ ...lateBook, cancel_policy: '48 hours before check-in' }, '', HOME);
    const lb = planBooking(lateBook, NOW, HOME, 'alex');
    expect(lb.stay.start).toBe('2026-12-17');
    expect(lb.cancelEvent).toBeUndefined();
    expect(lb.reminder).toBeUndefined();
    expect(lb.note).toMatch(/ended/);
    const none = planBooking({ ...booking, cancel_by: undefined, cancel_at: undefined }, NOW, HOME, 'alex');
    expect(none.note).toMatch(/No free-cancellation date/);
  });
  it('says when the hotel zone is unknown', () => {
    const p = planBooking({ ...booking, time_zone: undefined }, NOW, HOME, 'alex');
    expect(p.note).toMatch(/time zone not known/);
  });
});

describe('bookings ledger', () => {
  it('adds only the stay when free cancellation has already ended', async () => {
    const f = fakeDeps();
    const ledger: Ledger = { bookings: {} };
    const past = { ...booking, cancel_at: '2026-12-15T07:59:00.000Z' };
    const mail = { messageId: 'm9', from: 'Hotel Del Mar', mailbox: 'alex' };
    expect(await handleBooking(ledger, past, mail, f.deps, NOW, HOME, [])).toBe('added');
    expect(f.events).toHaveLength(1);
    expect(f.reminders).toHaveLength(0);
  });
  it('adds once across mailboxes, replaces on a change, removes on cancellation', async () => {
    const f = fakeDeps();
    const ledger: Ledger = { bookings: {} };
    const errors: string[] = [];
    const mail = { messageId: 'm1', from: 'Hotel Del Mar', mailbox: 'alex' };
    expect(await handleBooking(ledger, booking, mail, f.deps, NOW, HOME, errors)).toBe('added');
    expect(f.events).toHaveLength(2);
    expect(f.reminders).toHaveLength(1);
    expect(f.notes[0].items?.[0]).toMatchObject({ id: 'hotel:c-abc12345', actions: ['undo'] });
    // Same booking in the other parent's inbox.
    expect(await handleBooking(ledger, booking, { ...mail, mailbox: 'sam' }, f.deps, NOW, HOME, errors)).toBe(
      'already added',
    );
    // Dates changed.
    const changed = { ...booking, check_out: '2027-01-24', status: 'changed' as const };
    expect(await handleBooking(ledger, changed, mail, f.deps, NOW, HOME, errors)).toBe('updated');
    expect(f.deleted).toEqual(['ev1', 'ev2', 'R3']);
    expect(f.events).toHaveLength(4);
    // Cancelled.
    const cancelled = { ...booking, status: 'cancelled' as const };
    expect(await handleBooking(ledger, cancelled, mail, f.deps, NOW, HOME, errors)).toBe('cancelled: removed');
    expect(ledger.bookings['c-abc12345'].state).toBe('removed');
    expect(errors).toEqual([]);
  });

  it('undo is only for the mailbox owner, and a re-sent mail does not add it back', async () => {
    const f = fakeDeps();
    const ledger: Ledger = { bookings: {} };
    const mail = { messageId: 'm1', from: 'Hotel', mailbox: 'alex' };
    await handleBooking(ledger, booking, mail, f.deps, NOW, HOME, []);
    await applyUndo(ledger, [{ key: 'c-abc12345', user: 'sam' }], f.deps, []);
    expect(ledger.bookings['c-abc12345'].state).toBe('active');
    await applyUndo(ledger, [{ key: 'c-abc12345', user: 'alex' }], f.deps, []);
    expect(ledger.bookings['c-abc12345'].state).toBe('removed');
    expect(f.deleted).toHaveLength(3);
    expect(await handleBooking(ledger, booking, mail, f.deps, NOW, HOME, [])).toBe('removed earlier: skipped');
  });

  it('prunes 30 days after check-out', () => {
    const ledger: Ledger = { bookings: {} };
    ledger.bookings.k = {
      key: 'k',
      hotel: 'x',
      check_in: '2026-10-01',
      check_out: '2026-10-03',
      mailbox: 'alex',
      messageId: 'm',
      at: '2026-09-01T00:00:00Z',
      events: [],
      state: 'active',
    };
    pruneLedger(ledger, '2026-12-16');
    expect(ledger.bookings).toEqual({});
  });

  it('keys by confirmation number, else hotel and check-in', () => {
    expect(bookingKey(booking)).toBe('c-abc12345');
    expect(bookingKey({ ...booking, confirmation: undefined })).toBe('h-hotel-del-mar-2027-01-20');
    expect(findConfirmation('Your confirmation number: 83412976')).toBe('83412976');
    expect(findConfirmation('Thanks for your reservation at our hotel')).toBeUndefined();
  });
});

describe('mail review integration', () => {
  const hotelJson = JSON.stringify({
    category: 'hotel',
    summary: 'Hotel Del Mar booked Jan 20-23',
    hotel: 'Hotel Del Mar',
    check_in: '2027-01-20',
    check_out: '2027-01-23',
    confirmation: 'ABC12345',
    address: '1 Ocean Ave, San Diego',
    time_zone: 'Asia/Tokyo',
    check_in_time: '15:00',
    cancel_policy: 'Free cancellation until 48 hours before check-in',
    booking_status: 'confirmed',
  });

  it('parses hotel fields and builds a booking', () => {
    const r = parseReview(hotelJson)!;
    expect(r.category).toBe('hotel');
    expect(toBooking(r, '', HOME)).toMatchObject({
      hotel: 'Hotel Del Mar',
      time_zone: 'Asia/Tokyo',
      cancel_at: '2027-01-18T06:00:00.000Z',
      status: 'confirmed',
    });
    expect(toBooking({ ...r, check_out: undefined }, '', HOME)).toBeNull();
  });

  it('hands bookings to the hotel step, and treats them as info when hotels are off', async () => {
    const got: Booking[] = [];
    const base: Deps = {
      timezone: 'America/Los_Angeles',
      now: () => new Date('2026-12-16T18:00:00Z'),
      listNew: async () => [{ id: 'm1', internalDate: Date.parse('2026-12-16T17:00:00Z') }],
      fetch: async (id) => ({ id, internalDate: 0, from: 'Hotel Del Mar', subject: 'Booking confirmed', text: 'x' }),
      classify: async () => hotelJson,
      pickTask: async () => null,
      billTasks: async () => [],
      notify: async () => {},
    };
    const state = { since: 0, done: {} as Record<string, { category: string; hotel?: string }> };
    await runOnce(
      {
        ...base,
        hotel: async (b) => {
          got.push(b);
          return 'added';
        },
      },
      state as never,
      [],
      { maxPerRun: 5, digestHour: 25, batchHours: [] },
    );
    expect(got).toHaveLength(1);
    expect(state.done.m1).toMatchObject({ category: 'hotel', hotel: 'added' });

    const off = { since: 0, done: {} as Record<string, { category: string }> };
    await runOnce(base, off as never, [], { maxPerRun: 5, digestHour: 25, batchHours: [] });
    expect(off.done.m1.category).toBe('info');
  });

  it('leaves the mail pending when the calendar is down', async () => {
    const state = { since: 0, done: {} as Record<string, unknown> };
    const r = await runOnce(
      {
        timezone: 'America/Los_Angeles',
        now: () => new Date('2026-12-16T18:00:00Z'),
        listNew: async () => [{ id: 'm1', internalDate: 1 }],
        fetch: async (id) => ({ id, internalDate: 0, from: 'Hotel', subject: 'Booking', text: 'x' }),
        classify: async () => hotelJson,
        pickTask: async () => null,
        billTasks: async () => [],
        notify: async () => {},
        hotel: async () => {
          throw new Error('Calendar error 503');
        },
      },
      state as never,
      [],
      { maxPerRun: 5, digestHour: 25, batchHours: [] },
    );
    expect(state.done.m1).toBeUndefined();
    expect(r.errors[0]).toMatch(/hotel: Calendar error 503/);
  });
});
