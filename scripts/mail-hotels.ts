/**
 * Hotel bookings found by the local mail review (scripts/mail-review-local.ts).
 *
 * For each booking confirmation the host adds, without asking (act, then tell with Undo):
 *   - an all-day event for the stay (check-in through check-out day) with the confirmation number and address,
 *   - an all-day "free cancellation ends in 3 days" event 3 days before the last day to cancel,
 *   - a reminder at 21:00 two days before the last day to cancel.
 * Time zones: stay dates are the hotel's own (all-day, no zone). The cancellation deadline is a moment in the
 * hotel's time zone (or the zone the email states it in), worked out from the date and time or from a rule like
 * "48 hours before check-in"; the "last day" for the event and reminder is that moment's date in the home time
 * zone. A missing time counts as the start of that hotel day, so the reminder is never late.
 * A later mail for the same booking (same confirmation number) with other dates replaces them; a cancellation
 * mail removes them. One ledger for every mailbox (data/mail-review/hotels.json), so the same booking in both
 * parents' inboxes is added once. Undo (`hotel:<key>` item in the app) is queued by the host in
 * data/mail-review/hotel-undo.json and applied here.
 *
 * Config: the "hotels" section of ~/.config/nanoclaw/mail-review.json:
 *   {"calendar": "<write calendar id from home.yaml>", "reminders_url": "https://<bridge>/mcp",
 *    "reminders_list": "Family", "bridge_key_file": "~/.config/nanoclaw/travel-bridge.key"}
 * Without it, bookings stay ordinary "info" mail.
 */
import fs from 'fs';

export interface Booking {
  hotel: string;
  check_in: string; // YYYY-MM-DD
  check_out: string; // YYYY-MM-DD
  confirmation?: string;
  address?: string;
  /** IANA zone of the hotel. */
  time_zone?: string;
  /** Check-in time, hotel local "HH:MM". */
  check_in_time?: string;
  /** Last day free cancellation is possible, hotel local (YYYY-MM-DD), when there is one. */
  cancel_by?: string;
  /** Time on cancel_by when free cancellation ends ("HH:MM", in cancel_zone); unknown = start of that day. */
  cancel_time?: string;
  /** Zone the deadline is stated in (defaults to the hotel's). */
  cancel_zone?: string;
  /** The deadline as a UTC instant (ISO), from the fields above. */
  cancel_at?: string;
  cancel_policy?: string;
  status: 'confirmed' | 'changed' | 'cancelled';
}

export interface LedgerEntry {
  key: string;
  hotel: string;
  check_in: string;
  check_out: string;
  cancel_by?: string;
  cancel_at?: string;
  confirmation?: string;
  mailbox: string;
  messageId: string;
  at: string;
  /** Google event ids in the hotels calendar. */
  events: string[];
  /** EventKit id of the 9 pm reminder. */
  reminder?: string;
  /** removed = undone by a person or cancelled by mail; a re-sent mail does not add it again. */
  state: 'active' | 'removed';
}

export interface Ledger {
  bookings: Record<string, LedgerEntry>;
}

export interface HotelDeps {
  createEvent(ev: {
    title: string;
    start: string;
    end: string;
    location?: string;
    description: string;
  }): Promise<string>;
  deleteEvent(id: string): Promise<void>;
  addReminder(r: { title: string; due: string; notes: string }): Promise<string | undefined>;
  deleteReminder(id: string): Promise<void>;
  notify(handle: string, text: string, items: object[] | undefined, card: object): Promise<void>;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "Mon Dec 22" (with the year when it is not this year). */
export function shortDate(iso: string, today: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  const wd = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const md = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${wd} ${md}${iso.slice(0, 4) !== today.slice(0, 4) ? `, ${iso.slice(0, 4)}` : ''}`;
}

/** Confirmation / reservation / itinerary numbers a regex finds reliably. */
export function findConfirmation(text: string): string | undefined {
  const m = text.match(
    /\b(?:confirmation|reservation|booking|itinerary)\s*(?:number|no\.?|code|id|#)?\s*(?:is)?\s*[:#]?\s*#?\s*([A-Z0-9][A-Z0-9-]{4,24})\b/i,
  );
  return m && /\d/.test(m[1]) ? m[1].toUpperCase() : undefined;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The zone when Intl knows it, else undefined. */
export function validZone(tz: string | undefined): string | undefined {
  // Region/City names only (and UTC): bare abbreviations like "IST" are ambiguous.
  if (!tz || (tz !== 'UTC' && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2}$/.test(tz))) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}

export const validTime = (t: string | undefined): string | undefined => (t && HHMM.test(t) ? t : undefined);

/** Wall-clock date and time of an instant in a zone. */
export function wallClock(d: Date, tz: string): { date: string; time: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The instant when the clock in `tz` shows `date` `time` (DST gaps resolve forward, overlaps to the first). */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const want = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms: number) => {
    const w = wallClock(new Date(ms), tz);
    const [wy, wmo, wd] = w.date.split('-').map(Number);
    const [wh, wmi] = w.time.split(':').map(Number);
    return Date.UTC(wy, wmo - 1, wd, wh, wmi) - Math.floor(ms / 60000) * 60000;
  };
  let t = want - offset(want);
  t = want - offset(t);
  return new Date(t);
}

/**
 * When free cancellation ends, as a UTC instant (ISO). The model's date (with its time, in the stated zone or the
 * hotel's) wins when it is not after check-in; else a rule like "free cancellation until 48 hours before
 * check-in" is counted back from check-in (hotel time). A missing time is the start of that hotel day.
 * Non-refundable bookings have none.
 */
export function cancelDeadline(
  b: Pick<Booking, 'check_in' | 'check_in_time' | 'cancel_by' | 'cancel_time' | 'cancel_zone' | 'cancel_policy'>,
  text: string,
  hotelTz: string,
): string | undefined {
  const all = `${b.cancel_policy ?? ''}\n${text}`;
  if (/non[- ]?refundable|no (free )?cancell?ation|cannot be cancell?ed/i.test(b.cancel_policy ?? '') && !b.cancel_by)
    return undefined;
  if (b.cancel_by && ISO.test(b.cancel_by) && b.cancel_by <= b.check_in) {
    const zone = validZone(b.cancel_zone) ?? hotelTz;
    return zonedToUtc(b.cancel_by, validTime(b.cancel_time) ?? '00:00', zone).toISOString();
  }
  // A rule relative to arrival. The policy line may be terse ("48H PRIOR", "11:59PM HOTEL TIME 1 DAY BFR
  // ARRV"), so there the arrival word is optional; in the rest of the email it is required.
  const rule = cancelRule(b.cancel_policy ?? '', false) ?? cancelRule(text, true);
  if (rule) {
    if (rule.unit === 'd' && rule.time) {
      // "by 11:59 pm one day before arrival": a clock time on a hotel date.
      return zonedToUtc(addDays(b.check_in, -rule.n), rule.time, hotelTz).toISOString();
    }
    const hours = rule.unit === 'd' ? rule.n * 24 : rule.n;
    const checkIn = zonedToUtc(b.check_in, validTime(b.check_in_time) ?? '00:00', hotelTz);
    return new Date(checkIn.getTime() - hours * 3600_000).toISOString();
  }
  return undefined;
}

const ARRIVAL = String.raw`(?:your\s+|the\s+|scheduled\s+)*(?:check[- ]?in|arrival|arrv?\b|arr\b)`;
const BEFORE = String.raw`(?:before|prior(?:\s+to)?|bfr|b4|in advance of)`;

/** "N hours/days before arrival" (or "the day before arrival"), with a clock time if one is stated. */
export function cancelRule(s: string, needArrival: boolean): { n: number; unit: 'h' | 'd'; time?: string } | undefined {
  const arrival = needArrival ? `\\s*${ARRIVAL}` : `(?:\\s*${ARRIVAL})?`;
  const m =
    new RegExp(String.raw`(\d{1,3})\s*(h|hrs?|hours?|d|days?)\b\s*(?:\(\d+\s*\w+\)\s*)?${BEFORE}` + arrival, 'i').exec(
      s,
    ) ?? new RegExp(String.raw`\b(the|one)\s+(day)\s+${BEFORE}` + arrival, 'i').exec(s);
  if (!m) return undefined;
  const n = /^\d/.test(m[1]) ? Number(m[1]) : 1;
  const unit = /^d/i.test(m[2]) ? 'd' : 'h';
  if (n < 0 || (unit === 'h' ? n : n * 24) > 60 * 24) return undefined;
  // A clock time in the same stretch of text ("11:59PM HOTEL TIME 1 DAY BFR ARRV", "until 6 pm the day before").
  const near = s.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25);
  const t = /\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\b/i.exec(near);
  let time: string | undefined;
  if (t && Number(t[1]) >= 1 && Number(t[1]) <= 12) {
    const h = (Number(t[1]) % 12) + (/p/i.test(t[3]) ? 12 : 0);
    time = `${String(h).padStart(2, '0')}:${t[2] ?? '00'}`;
  }
  return { n, unit, time };
}

/** "11:59 pm" from "23:59". */
export function clock(t: string): string {
  const [h, m] = t.split(':').map(Number);
  const ap = h < 12 ? 'am' : 'pm';
  const hh = h % 12 === 0 ? 12 : h % 12;
  return m ? `${hh}:${String(m).padStart(2, '0')} ${ap}` : `${hh} ${ap}`;
}

/**
 * The deadline as people read it: in hotel time, and in home time when that differs. `exact` = the email gave a
 * time (or a rule from a stated check-in time); otherwise only the hotel date is shown.
 */
export function deadlineText(at: string, hotelTz: string, homeTz: string, today: string, exact: boolean): string {
  const d = new Date(at);
  const hotel = wallClock(d, hotelTz);
  const home = wallClock(d, homeTz);
  if (!exact) return `${shortDate(hotel.date, today)} (hotel date; time not stated)`;
  const hotelStr = `${shortDate(hotel.date, today)}, ${clock(hotel.time)}`;
  if (hotel.date === home.date && hotel.time === home.time) return hotelStr;
  return `${hotelStr} hotel time (${shortDate(home.date, today)}, ${clock(home.time)} your time)`;
}

/** One key per booking: the confirmation number, else hotel name + check-in. */
export function bookingKey(b: Pick<Booking, 'hotel' | 'check_in' | 'confirmation'>): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const k = b.confirmation ? `c-${clean(b.confirmation)}` : `h-${clean(b.hotel).slice(0, 60)}-${b.check_in}`;
  return k.slice(0, 100);
}

export interface Plan {
  stay: { title: string; start: string; end: string; location?: string; description: string };
  cancelEvent?: { title: string; start: string; end: string; description: string };
  reminder?: { title: string; due: string; notes: string };
  /** Why a cancellation entry was left out (deadline passed, none found). */
  note?: string;
}

/** Hotel zone: the booking's own when known, else home (with a note). */
const zoneOf = (b: Booking, homeTz: string) => validZone(b.time_zone) ?? homeTz;
// A date deadline is exact with its time; a rule is exact with the rule's own clock time or the check-in time.
const exactOf = (b: Booking) =>
  !!(b.cancel_by ? validTime(b.cancel_time) : validTime(b.cancel_time) || validTime(b.check_in_time));

/** What to add for one booking. Anything already past is skipped. */
export function planBooking(b: Booking, now: Date, homeTz: string, mailbox: string): Plan {
  const today = wallClock(now, homeTz).date;
  const hotelTz = zoneOf(b, homeTz);
  const deadline = b.cancel_at ? deadlineText(b.cancel_at, hotelTz, homeTz, today, exactOf(b)) : undefined;
  const lines = [
    b.confirmation ? `Confirmation: ${b.confirmation}` : '',
    b.address ? `Address: ${b.address}` : '',
    `Check-in ${shortDate(b.check_in, today)}${validTime(b.check_in_time) ? ` ${clock(b.check_in_time!)}` : ''} · check-out ${shortDate(b.check_out, today)}`,
    b.time_zone && validZone(b.time_zone) ? `Hotel time zone: ${b.time_zone}` : '',
    deadline ? `Free cancellation ${new Date(b.cancel_at!) <= now ? 'ended' : 'until'} ${deadline}` : '',
    b.cancel_policy ? `Cancellation policy: ${b.cancel_policy}` : '',
    `Added by the mail review from ${mailbox}'s email.`,
  ].filter(Boolean);
  const description = lines.join('\n');
  const plan: Plan = {
    // All-day events end the day after: the check-out day shows too. Hotel dates, no zone.
    stay: {
      title: `🏨 ${b.hotel}`,
      start: b.check_in,
      end: addDays(b.check_out, 1),
      location: b.address,
      description,
    },
  };
  const notes: string[] = [];
  if (!validZone(b.time_zone) && b.cancel_at)
    notes.push('Hotel time zone not known: the deadline is read in your time zone.');
  if (!b.cancel_at) {
    plan.note = 'No free-cancellation date found in the email.';
    return plan;
  }
  const at = new Date(b.cancel_at);
  if (at <= now) {
    plan.note = [`Free cancellation ended ${deadline}.`, ...notes].join(' ');
    return plan;
  }
  // The last day to cancel, as a date on the home calendar.
  const lastDay = wallClock(at, homeTz).date;
  const eventDay = addDays(lastDay, -3);
  if (eventDay >= today)
    plan.cancelEvent = {
      title: `Free cancellation ends in 3 days: ${b.hotel}`,
      start: eventDay,
      end: addDays(eventDay, 1),
      description: description,
    };
  // RemCTL takes home-local "YYYY-MM-DD HH:MM" (the bridge Mac is in the home time zone).
  const dueDay = addDays(lastDay, -2);
  if (zonedToUtc(dueDay, '21:00', homeTz) > now)
    plan.reminder = {
      title: `Cancel ${b.hotel}? Free cancellation ends ${shortDate(lastDay, today)}`,
      due: `${dueDay} 21:00`,
      notes: description,
    };
  if (!plan.cancelEvent && !plan.reminder) notes.unshift(`Free cancellation ends soon: ${deadline}.`);
  if (notes.length) plan.note = notes.join(' ');
  return plan;
}

export function readLedger(file: string): Ledger {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8')) as Ledger;
    return o && typeof o.bookings === 'object' ? o : { bookings: {} };
  } catch {
    return { bookings: {} };
  }
}

/** Remove what was added for an entry; a missing event or reminder counts as removed. */
async function removeEntry(e: LedgerEntry, deps: HotelDeps, errors: string[]): Promise<void> {
  for (const id of e.events) await deps.deleteEvent(id).catch((err) => errors.push(`hotel event: ${err.message}`));
  if (e.reminder) await deps.deleteReminder(e.reminder).catch((err) => errors.push(`hotel reminder: ${err.message}`));
  e.events = [];
  e.reminder = undefined;
  e.state = 'removed';
}

function card(b: Booking, plan: Plan | null, verb: string, from: string, today: string, deadline?: string): object {
  const fields = [
    { label: 'Dates', value: `${shortDate(b.check_in, today)} → ${shortDate(b.check_out, today)}` },
    ...(b.confirmation ? [{ label: 'Confirmation', value: b.confirmation }] : []),
    ...(b.address ? [{ label: 'Address', value: b.address }] : []),
    ...(deadline ? [{ label: 'Free cancellation until', value: deadline }] : []),
  ];
  const added = plan
    ? [
        'Stay on the Family calendar',
        ...(plan.cancelEvent ? [`Calendar: ${shortDate(plan.cancelEvent.start, today)} (3 days before)`] : []),
        ...(plan.reminder ? [`Reminder: ${shortDate(plan.reminder.due.slice(0, 10), today)}, 9 pm`] : []),
      ]
    : [];
  return {
    kind: 'event',
    subtitle: `Hotel · from ${from}`.slice(0, 80),
    title: `${verb}: ${b.hotel}`.slice(0, 120),
    blocks: [
      { type: 'fields', items: fields },
      ...(added.length
        ? [{ type: 'list', title: 'Added', style: 'plain', items: added.map((text) => ({ text })) }]
        : []),
      ...(plan?.note ? [{ type: 'note', text: plan.note, tint: 'amber' }] : []),
    ],
  };
}

/**
 * Handle one booking mail. Returns a short status for the run's record. `mailbox` is the person's app handle;
 * the card goes to them.
 */
export async function handleBooking(
  ledger: Ledger,
  b: Booking,
  mail: { messageId: string; from: string; mailbox: string },
  deps: HotelDeps,
  now: Date,
  homeTz: string,
  errors: string[],
): Promise<string> {
  const today = wallClock(now, homeTz).date;
  const key = bookingKey(b);
  const deadline = b.cancel_at ? deadlineText(b.cancel_at, zoneOf(b, homeTz), homeTz, today, exactOf(b)) : undefined;
  const old = ledger.bookings[key];
  const itemFor = (verb: string) => [
    {
      id: `hotel:${key}`,
      title: `${b.hotel} · ${shortDate(b.check_in, today)} → ${shortDate(b.check_out, today)}`.slice(0, 140),
      detail: `${verb} to the Family calendar and Reminders`.slice(0, 80),
      actions: ['undo'],
    },
  ];

  if (b.status === 'cancelled') {
    if (!old || old.state !== 'active') return 'cancellation: nothing to remove';
    await removeEntry(old, deps, errors);
    old.at = new Date().toISOString();
    await deps.notify(
      mail.mailbox,
      `**Hotel cancelled: ${b.hotel}**\nRemoved the stay, cancellation event and reminder.`,
      undefined,
      card({ ...b, check_in: old.check_in, check_out: old.check_out }, null, 'Cancelled', mail.from, today),
    );
    return 'cancelled: removed';
  }

  if (old) {
    const same = old.check_in === b.check_in && old.check_out === b.check_out && old.cancel_at === b.cancel_at;
    if (same || old.state === 'removed') return old.state === 'removed' ? 'removed earlier: skipped' : 'already added';
    await removeEntry(old, deps, errors);
  }

  const plan = planBooking(b, now, homeTz, mail.mailbox);
  const entry: LedgerEntry = {
    key,
    hotel: b.hotel,
    check_in: b.check_in,
    check_out: b.check_out,
    cancel_by: b.cancel_by,
    cancel_at: b.cancel_at,
    confirmation: b.confirmation,
    mailbox: mail.mailbox,
    messageId: mail.messageId,
    at: new Date().toISOString(),
    events: [],
    state: 'active',
  };
  // Recorded before the first write, so a crash halfway still leaves something Undo can find.
  ledger.bookings[key] = entry;
  entry.events.push(await deps.createEvent(plan.stay));
  if (plan.cancelEvent) entry.events.push(await deps.createEvent(plan.cancelEvent));
  if (plan.reminder) {
    try {
      entry.reminder = await deps.addReminder(plan.reminder);
    } catch (e) {
      errors.push(`hotel reminder: ${(e as Error).message}`);
      plan.reminder = undefined;
      plan.note = [plan.note, 'The reminder could not be added.'].filter(Boolean).join(' ');
    }
  }
  const verb = old ? 'Hotel updated' : 'Hotel added';
  const when = `${shortDate(b.check_in, today)} → ${shortDate(b.check_out, today)}`;
  const text = [
    `**${verb}: ${b.hotel}, ${when}**`,
    ...(b.confirmation ? [`Confirmation ${b.confirmation}`] : []),
    ...(deadline ? [`Free cancellation until ${deadline}`] : []),
    ...(plan.note ? [plan.note] : []),
  ].join('\n');
  await deps.notify(
    mail.mailbox,
    text,
    itemFor(old ? 'Updated' : 'Added'),
    card(b, plan, verb, mail.from, today, deadline),
  );
  return old ? 'updated' : 'added';
}

/** Undo requests queued by the app host: remove those bookings' entries. Returns the keys handled. */
export async function applyUndo(
  ledger: Ledger,
  requests: { key: string; user: string }[],
  deps: HotelDeps,
  errors: string[],
): Promise<string[]> {
  const done: string[] = [];
  for (const r of requests) {
    const e = ledger.bookings[r.key];
    // Only the person whose Home showed the card can undo it.
    if (e && e.state === 'active' && e.mailbox === r.user) {
      await removeEntry(e, deps, errors);
      e.at = new Date().toISOString();
      await deps
        .notify(e.mailbox, `Removed ${e.hotel} from the Family calendar and Reminders.`, undefined, {
          kind: 'event',
          subtitle: 'Hotel · undone',
          title: `Removed: ${e.hotel}`,
          blocks: [],
        })
        .catch(() => undefined);
    }
    done.push(r.key);
  }
  return done;
}

/** Drop ledger rows 30 days after check-out (or removal). */
export function pruneLedger(ledger: Ledger, today: string): void {
  for (const [k, e] of Object.entries(ledger.bookings)) {
    const last = e.state === 'removed' ? e.at.slice(0, 10) : e.check_out;
    if (addDays(last, 30) < today) delete ledger.bookings[k];
  }
}
