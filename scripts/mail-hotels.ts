/**
 * Hotel bookings found by the local mail review (scripts/mail-review-local.ts).
 *
 * For each booking confirmation the host adds, without asking (act, then tell with Undo):
 *   - an all-day event for the stay (check-in through check-out day) with the confirmation number and address,
 *   - an all-day "free cancellation ends in 3 days" event 3 days before the last day to cancel,
 *   - a reminder at 21:00 two days before the last day to cancel.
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
  /** Last day free cancellation is possible (YYYY-MM-DD), when there is one. */
  cancel_by?: string;
  cancel_policy?: string;
  status: 'confirmed' | 'changed' | 'cancelled';
}

export interface LedgerEntry {
  key: string;
  hotel: string;
  check_in: string;
  check_out: string;
  cancel_by?: string;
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

/**
 * The last day free cancellation is possible. The model's date wins when it is plausible (not after check-in);
 * else a rule like "free cancellation until 48 hours before check-in" is counted back from check-in, rounding
 * to the earlier day. Non-refundable bookings have none.
 */
export function cancelDeadline(
  model: string | undefined,
  policy: string | undefined,
  text: string,
  checkIn: string,
): string | undefined {
  const all = `${policy ?? ''}\n${text}`;
  if (/non[- ]?refundable|no (free )?cancell?ation|cannot be cancell?ed/i.test(policy ?? '') && !model)
    return undefined;
  if (model && ISO.test(model) && model <= checkIn) return model;
  const rel = all.match(
    /(\d{1,3})\s*(hours?|hrs?|days?)\s*(?:\(\d+\s*\w+\)\s*)?(?:before|prior to|in advance of)\s*(?:your\s*|the\s*)?(?:check[- ]?in|arrival)/i,
  );
  if (rel) {
    const n = Number(rel[1]);
    const days = /^d/i.test(rel[2]) ? n : Math.ceil(n / 24);
    if (days >= 0 && days <= 60) return addDays(checkIn, -days);
  }
  return undefined;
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

/** What to add for one booking. Dates in the past are skipped; `now` is local "YYYY-MM-DDTHH:MM". */
export function planBooking(b: Booking, today: string, nowLocal: string, mailbox: string): Plan {
  const lines = [
    b.confirmation ? `Confirmation: ${b.confirmation}` : '',
    b.address ? `Address: ${b.address}` : '',
    `Check-in ${shortDate(b.check_in, today)} · check-out ${shortDate(b.check_out, today)}`,
    b.cancel_by ? `Free cancellation until ${shortDate(b.cancel_by, today)}` : '',
    b.cancel_policy ? `Cancellation policy: ${b.cancel_policy}` : '',
    `Added by the mail review from ${mailbox}'s email.`,
  ].filter(Boolean);
  const description = lines.join('\n');
  const plan: Plan = {
    // All-day events end the day after: the check-out day shows too.
    stay: {
      title: `🏨 ${b.hotel}`,
      start: b.check_in,
      end: addDays(b.check_out, 1),
      location: b.address,
      description,
    },
  };
  if (!b.cancel_by) {
    plan.note = 'No free-cancellation date found in the email.';
    return plan;
  }
  if (b.cancel_by < today) {
    plan.note = `Free cancellation ended ${shortDate(b.cancel_by, today)}.`;
    return plan;
  }
  const eventDay = addDays(b.cancel_by, -3);
  if (eventDay >= today)
    plan.cancelEvent = {
      title: `Free cancellation ends in 3 days: ${b.hotel}`,
      start: eventDay,
      end: addDays(eventDay, 1),
      description: `Last day to cancel for free: ${shortDate(b.cancel_by, today)}.\n${description}`,
    };
  // RemCTL takes local "YYYY-MM-DD HH:MM" (the bridge Mac is in the same time zone).
  const dueDay = addDays(b.cancel_by, -2);
  if (`${dueDay}T21:00` > nowLocal)
    plan.reminder = {
      title: `Cancel ${b.hotel}? Free cancellation ends ${shortDate(b.cancel_by, today)}`,
      due: `${dueDay} 21:00`,
      notes: description,
    };
  if (!plan.cancelEvent && !plan.reminder) plan.note = `Free cancellation ends soon: ${shortDate(b.cancel_by, today)}.`;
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

function card(b: Booking, plan: Plan | null, verb: string, from: string, today: string): object {
  const fields = [
    { label: 'Dates', value: `${shortDate(b.check_in, today)} → ${shortDate(b.check_out, today)}` },
    ...(b.confirmation ? [{ label: 'Confirmation', value: b.confirmation }] : []),
    ...(b.address ? [{ label: 'Address', value: b.address }] : []),
    ...(b.cancel_by ? [{ label: 'Free cancellation until', value: shortDate(b.cancel_by, today) }] : []),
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
  today: string,
  nowLocal: string,
  errors: string[],
): Promise<string> {
  const key = bookingKey(b);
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
    const same = old.check_in === b.check_in && old.check_out === b.check_out && old.cancel_by === b.cancel_by;
    if (same || old.state === 'removed') return old.state === 'removed' ? 'removed earlier: skipped' : 'already added';
    await removeEntry(old, deps, errors);
  }

  const plan = planBooking(b, today, nowLocal, mail.mailbox);
  const entry: LedgerEntry = {
    key,
    hotel: b.hotel,
    check_in: b.check_in,
    check_out: b.check_out,
    cancel_by: b.cancel_by,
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
    ...(b.cancel_by ? [`Free cancellation until ${shortDate(b.cancel_by, today)}`] : []),
    ...(plan.note ? [plan.note] : []),
  ].join('\n');
  await deps.notify(mail.mailbox, text, itemFor(old ? 'Updated' : 'Added'), card(b, plan, verb, mail.from, today));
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
