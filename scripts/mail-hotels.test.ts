import { describe, expect, it } from 'vitest';

import {
  applyUndo,
  type Booking,
  bookingKey,
  cancelDeadline,
  findConfirmation,
  handleBooking,
  type HotelDeps,
  type Ledger,
  planBooking,
  pruneLedger,
} from './mail-hotels.js';
import { type Deps, parseReview, runOnce, toBooking } from './mail-review-local.js';

const booking: Booking = {
  hotel: 'Hotel Del Mar',
  check_in: '2027-01-20',
  check_out: '2027-01-23',
  confirmation: 'ABC12345',
  address: '1 Ocean Ave, San Diego',
  cancel_by: '2027-01-15',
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

describe('cancellation deadline', () => {
  it('takes the model date when it is not after check-in', () => {
    expect(cancelDeadline('2027-01-15', undefined, '', '2027-01-20')).toBe('2027-01-15');
    expect(cancelDeadline('2027-02-01', undefined, '', '2027-01-20')).toBeUndefined();
  });
  it('counts hours and days back from check-in', () => {
    expect(cancelDeadline(undefined, 'Free cancellation until 48 hours before check-in', '', '2027-01-20')).toBe(
      '2027-01-18',
    );
    expect(cancelDeadline(undefined, undefined, 'Cancel up to 30 hours prior to arrival', '2027-01-20')).toBe(
      '2027-01-18',
    );
    expect(cancelDeadline(undefined, '7 days before check-in', '', '2027-01-20')).toBe('2027-01-13');
  });
  it('has none for non-refundable bookings', () => {
    expect(cancelDeadline(undefined, 'Non-refundable rate', '48 hours before check-in', '2027-01-20')).toBeUndefined();
  });
});

describe('plan', () => {
  it('adds the stay through check-out, an event 3 days before and a 9 pm reminder 2 days before', () => {
    const p = planBooking(booking, '2026-12-16', '2026-12-16T10:00', 'alex');
    expect(p.stay).toMatchObject({ start: '2027-01-20', end: '2027-01-24', location: '1 Ocean Ave, San Diego' });
    expect(p.stay.description).toContain('Confirmation: ABC12345');
    expect(p.cancelEvent).toMatchObject({ start: '2027-01-12', end: '2027-01-13' });
    expect(p.reminder?.due).toBe('2027-01-13 21:00');
  });
  it('skips dates already past and says why', () => {
    const late = planBooking({ ...booking, cancel_by: '2026-12-17' }, '2026-12-16', '2026-12-16T22:00', 'alex');
    expect(late.cancelEvent).toBeUndefined();
    expect(late.reminder).toBeUndefined();
    expect(late.note).toMatch(/ends soon/);
    const none = planBooking({ ...booking, cancel_by: undefined }, '2026-12-16', '2026-12-16T10:00', 'alex');
    expect(none.note).toMatch(/No free-cancellation date/);
  });
});

describe('bookings ledger', () => {
  it('adds once across mailboxes, replaces on a change, removes on cancellation', async () => {
    const f = fakeDeps();
    const ledger: Ledger = { bookings: {} };
    const errors: string[] = [];
    const mail = { messageId: 'm1', from: 'Hotel Del Mar', mailbox: 'alex' };
    expect(await handleBooking(ledger, booking, mail, f.deps, '2026-12-16', '2026-12-16T10:00', errors)).toBe('added');
    expect(f.events).toHaveLength(2);
    expect(f.reminders).toHaveLength(1);
    expect(f.notes[0].items?.[0]).toMatchObject({ id: 'hotel:c-abc12345', actions: ['undo'] });
    // Same booking in the other parent's inbox.
    expect(
      await handleBooking(
        ledger,
        booking,
        { ...mail, mailbox: 'sam' },
        f.deps,
        '2026-12-16',
        '2026-12-16T10:00',
        errors,
      ),
    ).toBe('already added');
    // Dates changed.
    const changed = { ...booking, check_out: '2027-01-24', status: 'changed' as const };
    expect(await handleBooking(ledger, changed, mail, f.deps, '2026-12-16', '2026-12-16T10:00', errors)).toBe(
      'updated',
    );
    expect(f.deleted).toEqual(['ev1', 'ev2', 'R3']);
    expect(f.events).toHaveLength(4);
    // Cancelled.
    const cancelled = { ...booking, status: 'cancelled' as const };
    expect(await handleBooking(ledger, cancelled, mail, f.deps, '2026-12-16', '2026-12-16T10:00', errors)).toBe(
      'cancelled: removed',
    );
    expect(ledger.bookings['c-abc12345'].state).toBe('removed');
    expect(errors).toEqual([]);
  });

  it('undo is only for the mailbox owner, and a re-sent mail does not add it back', async () => {
    const f = fakeDeps();
    const ledger: Ledger = { bookings: {} };
    const mail = { messageId: 'm1', from: 'Hotel', mailbox: 'alex' };
    await handleBooking(ledger, booking, mail, f.deps, '2026-12-16', '2026-12-16T10:00', []);
    await applyUndo(ledger, [{ key: 'c-abc12345', user: 'sam' }], f.deps, []);
    expect(ledger.bookings['c-abc12345'].state).toBe('active');
    await applyUndo(ledger, [{ key: 'c-abc12345', user: 'alex' }], f.deps, []);
    expect(ledger.bookings['c-abc12345'].state).toBe('removed');
    expect(f.deleted).toHaveLength(3);
    expect(await handleBooking(ledger, booking, mail, f.deps, '2026-12-16', '2026-12-16T10:00', [])).toBe(
      'removed earlier: skipped',
    );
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
    cancel_policy: 'Free cancellation until 48 hours before check-in',
    booking_status: 'confirmed',
  });

  it('parses hotel fields and builds a booking', () => {
    const r = parseReview(hotelJson)!;
    expect(r.category).toBe('hotel');
    expect(toBooking(r, '')).toMatchObject({ hotel: 'Hotel Del Mar', cancel_by: '2027-01-18', status: 'confirmed' });
    expect(toBooking({ ...r, check_out: undefined }, '')).toBeNull();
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
