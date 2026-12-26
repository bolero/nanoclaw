import { describe, expect, it } from 'vitest';

import {
  isAuthMail,
  type Deps,
  hints,
  type PackageEntry,
  parseReview,
  preprocess,
  runOnce,
  actionSuggestion,
  batchCard,
  dueBadge,
  friendlyDate,
  friendlyText,
  currentBatch,
  isoDates,
  planSchool,
  schoolUrgent,
  isUrgent,
  type State,
  suggestionText,
  updatePackages,
  findOrder,
  inferStatus,
  isFoodDelivery,
  mailStatus,
  presumedStatus,
  isSchoolSender,
  loadSchoolConfig,
  newSchoolItems,
  type SchoolItem,
  schoolPrompt,
  schoolQuery,
  cancellationText,
} from './mail-review-local.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const NOW = new Date('2026-11-16T19:30:00Z'); // 11:30 PST

describe('mail-review-local preprocessing', () => {
  it('drops quoted text, signatures, footers and long links', () => {
    const text = [
      'Your bill is ready.',
      'Amount due: $123.45 by Dec 3, 2026',
      'https://example.com/' + 'x'.repeat(80),
      'Unsubscribe from these emails',
      '> old quoted line',
      '-- ',
      'Signature here',
    ].join('\n');
    const out = preprocess(text);
    expect(out).toContain('Amount due: $123.45');
    expect(out).toContain('[link]');
    expect(out).not.toMatch(/Unsubscribe|quoted|Signature/);
  });

  it('drops decoration and keeps late cancellation wording', () => {
    const rule = '-'.repeat(60);
    const text = [
      'Your stay is confirmed',
      rule,
      '( https://example.com/' + 'x'.repeat(80) + ' )',
      '(',
      'Confirmation #',
      rule,
      '12345',
      ...Array.from({ length: 80 }, (_, i) => `Filler line ${i} about points and offers at the hotel`),
      'CANCEL BOOKING ( [link] )',
      'CANCELLATION POLICY',
      '11:59PM HOTEL TIME 1 DAY BFR ARRV OR PAY 1 NIGHT FEE',
    ].join('\n');
    const out = preprocess(text, Infinity);
    expect(out).not.toContain('-----');
    expect(out).not.toMatch(/^\($/m);
    expect(out).toContain('Confirmation #\n12345');
    const tail = cancellationText(out.slice(3000));
    expect(tail).toBe('CANCELLATION POLICY / 11:59PM HOTEL TIME 1 DAY BFR ARRV OR PAY 1 NIGHT FEE');
  });

  it('finds amounts, tracking numbers and dates', () => {
    const h = hints('Total $1,234.56. UPS 1Z999AA10123456784 arriving Tue, Nov 18. USPS 9400111899223197428490');
    expect(h.amounts).toEqual(['$1,234.56']);
    expect(h.tracking.map((t) => t.carrier)).toEqual(['UPS', 'USPS']);
    expect(h.dates[0]).toMatch(/Nov 18/);
  });
});

describe('mail-review-local model contract', () => {
  it('validates the model JSON and drops bad dates', () => {
    expect(parseReview('nope')).toBeNull();
    expect(parseReview('{"category":"spam","summary":"x"}')).toBeNull();
    const r = parseReview(
      '{"category":"bill","summary":"PG&E $123","payee":"PG&E","amount":"$123.45","due_date":"Dec 3"}',
    )!;
    expect(r.payee).toBe('PG&E');
    expect(r.due_date).toBeUndefined();
  });

  it('builds a self-contained suggestion reply', () => {
    const { reply, text, items } = suggestionText(
      { category: 'bill', summary: 'Statement ready', payee: 'PG&E', amount: '$123.45', due_date: '2026-12-03' },
      'PG&E',
      'x',
      '2026-11-30',
    );
    expect(reply).toBe('add bill PG&E $123.45 due 2026-12-03');
    expect(text).toBe('**New bill: PG&E $123.45, due Thu Dec 3**\nStatement ready');
    expect(text).not.toMatch(/OmniFocus|trial/);
    const none = suggestionText({ category: 'bill', summary: 's', payee: 'WorldStrides', amount: 'none' }, 'x');
    expect(none.text).toMatch(/^\*\*New bill: WorldStrides\*\*/);
    expect(items[0]).toMatchObject({ actions: ['add', 'dismiss'], title: 'PG&E $123.45 · due Thu Dec 3' });
  });

  it('merges package updates by tracking number and expires old ones', () => {
    const base: PackageEntry = {
      messageId: 'a',
      from: 'Amazon',
      tracking: 'TBA1',
      status: 'shipped',
      summary: 's',
      seenAt: NOW.toISOString(),
    };
    let list = updatePackages([], base, NOW);
    list = updatePackages(list, { ...base, messageId: 'b', status: 'delivered' }, NOW);
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe('delivered');
    const later = new Date(NOW.getTime() + 3 * 86400000);
    expect(updatePackages(list, null, later)).toHaveLength(0);
  });

  it('collapses the order, shipped and delivered mails for one order', () => {
    const at = (h: number) => new Date(NOW.getTime() + h * 3600000).toISOString();
    const mk = (id: string, p: Partial<PackageEntry>): PackageEntry => ({
      messageId: id,
      from: 'Amazon.com',
      summary: '',
      seenAt: at(0),
      ...p,
    });
    const list = updatePackages(
      [
        mk('1', {
          item: 'Coffee, Oral Care',
          summary: 'Amazon order #114-2254218-7062650: Coffee, Oral Care. Total: 34.58 USD.',
        }),
        mk('2', {
          item: 'Oral Care',
          summary: 'Amazon shipped 1 item (Oral Care). Order #114-2254218-7062650.',
          seenAt: at(1),
        }),
        mk('3', { item: '2 items (Industrial & Scientific)', summary: 'Amazon order #114-8827510-2477833 shipped.' }),
        mk('4', {
          item: '2 items: Industrial & Scientific',
          summary: '2 items from Amazon delivered today to San Jose, CA.',
          seenAt: at(2),
        }),
        mk('5', { item: 'Industrial & Scientific', summary: 'Amazon shipment, Order #114-5640576-9672254.' }),
        mk('6', {
          from: 'AliExpress',
          item: 'not specified',
          summary: 'AliExpress order 8215391793057999 ($11.30) will be marked as completed soon.',
        }),
        mk('7', {
          from: 'Bambu Lab',
          item: 'PLA Matte filaments and Bambu Reusable Spools',
          summary: 'Bambu Lab order us798718556266119168 confirmed.',
        }),
        mk('8', {
          from: 'Bambu Lab',
          item: 'PLA Matte refills and spools',
          summary: 'Bambu Lab shipment is out for delivery via Ontrac. Tracking: D10017876271271.',
          seenAt: at(3),
        }),
      ],
      null,
      NOW,
    );
    expect(list).toHaveLength(5);
    const coffee = list.find((p) => p.order === '114-2254218-7062650')!;
    expect(coffee.item).toBe('Coffee, Oral Care');
    expect(coffee.status).toBe('shipped');
    expect(list.find((p) => p.messageId === '4')?.status).toBe('delivered');
    expect(list.find((p) => p.from === 'AliExpress')?.item).toBeUndefined();
    expect(list.find((p) => p.from === 'Bambu Lab')?.status).toBe('out_for_delivery');
    expect(list.at(-1)?.status).toBe('delivered');
  });

  it('reads order numbers and status from text', () => {
    expect(findOrder("Lands' End order #6135349-1: 2x jackets")).toBe('6135349-1');
    expect(findOrder('Order #114-0763144-7905816')).toBe('114-0763144-7905816');
    expect(findOrder('order now and save')).toBeUndefined();
    expect(inferStatus('Luggage delivered today to San Jose')).toBe('delivered');
    expect(inferStatus('is out for delivery via Ontrac')).toBe('out_for_delivery');
    expect(inferStatus('Arriving Thursday')).toBe('shipped');
    expect(inferStatus('Your package will be delivered tomorrow')).toBe('shipped');
    expect(inferStatus('Delivered by Friday, Dec 12')).toBe('shipped');
    expect(inferStatus('Your package was delivered by FedEx')).toBe('delivered');
  });

  it('prefers a clear subject over the model and never moves a package backwards', () => {
    expect(mailStatus('Delivered: Oral Care', 'shipped', 'Amazon shipped Oral Care')).toBe('delivered');
    expect(mailStatus('Your Amazon order', 'shipped', 'x')).toBe('shipped');
    const base: PackageEntry = {
      messageId: 'a',
      from: 'Amazon',
      tracking: 'TBA9',
      summary: 's',
      seenAt: NOW.toISOString(),
    };
    let list = updatePackages([], { ...base, status: 'delivered' }, NOW);
    list = updatePackages(list, { ...base, messageId: 'b', status: 'shipped' }, NOW);
    expect(list[0].status).toBe('delivered');
  });

  it('presumes delivery once the ETA has passed or a shipment goes quiet', () => {
    const day = (n: number) => new Date(NOW.getTime() + n * 86400000);
    const p: PackageEntry = {
      messageId: 'a',
      from: 'Target',
      status: 'shipped',
      summary: 's',
      seenAt: day(-5).toISOString(),
    };
    expect(presumedStatus({ ...p, eta: day(-3).toISOString().slice(0, 10) }, NOW)).toBe('delivered');
    expect(presumedStatus({ ...p, eta: day(1).toISOString().slice(0, 10) }, NOW)).toBe('shipped');
    expect(presumedStatus({ ...p, status: 'out_for_delivery', seenAt: day(-1.5).toISOString() }, NOW)).toBe(
      'delivered',
    );
    expect(presumedStatus({ ...p, seenAt: day(-8).toISOString() }, NOW)).toBe('delivered');
    expect(presumedStatus(p, NOW)).toBe('shipped');
    // Past-ETA shipments drop off Today instead of lingering as "Shipped".
    expect(updatePackages([{ ...p, tracking: 'T1', eta: day(-4).toISOString().slice(0, 10) }], null, NOW)).toHaveLength(
      0,
    );
  });

  it('never tracks food delivery', () => {
    expect(isFoodDelivery('DoorDash', 'no-reply@doordash.com')).toBe(true);
    expect(isFoodDelivery('Uber Eats')).toBe(true);
    expect(isFoodDelivery('Uber Receipts', 'noreply@uber.com')).toBe(true);
    expect(isFoodDelivery('Grubhub', 'orders@eat.grubhub.com')).toBe(true);
    expect(isFoodDelivery('Amazon.com', 'shipment-tracking@amazon.com')).toBe(false);
    const p: PackageEntry = {
      messageId: 'a',
      from: 'DoorDash',
      status: 'out_for_delivery',
      summary: 's',
      seenAt: NOW.toISOString(),
    };
    expect(updatePackages([p], null, NOW)).toHaveLength(0);
  });
});

describe('mail-review-local run', () => {
  function deps(reviews: Record<string, string>, tasks = [{ source: 'omnifocus' as const, title: 'Airtel bill' }]) {
    const notes: string[] = [];
    const cards: object[] = [];
    const d: Deps = {
      timezone: 'America/Los_Angeles',
      now: () => NOW,
      listNew: async () => Object.keys(reviews).map((id, i) => ({ id, internalDate: NOW.getTime() - 3600_000 + i })),
      fetch: async (id) => ({ id, internalDate: 0, from: 'Sender', subject: id, text: `mail ${id}` }),
      classify: async (_s, user) => reviews[user.match(/Subject: (\S+)/)![1]],
      pickTask: async () => null,
      billTasks: async () => tasks,
      notify: async (t, _items, card) => {
        notes.push(t);
        if (card) cards.push(card);
      },
    };
    return { d, notes, cards };
  }

  it('suggests only uncovered bills, tracks packages and never repeats', async () => {
    const { d, notes } = deps({
      m1: '{"category":"bill","summary":"Airtel bill ₹999","payee":"Airtel","amount":"₹999"}',
      m2: '{"category":"bill","summary":"PG&E $120 due Dec 3","payee":"PG&E","amount":"$120","due_date":"2026-12-03"}',
      m3: '{"category":"package","summary":"Shoes shipped","carrier":"UPS","tracking":"1Z1","eta":"2026-11-18","package_status":"shipped"}',
      m4: '{"category":"ignore","summary":"newsletter"}',
    });
    const state: State = { since: 0, done: {} };
    const r = await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(r.reviewed).toBe(4);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/New bill: PG&E/);
    expect(state.done.m1.bill).toMatch(/covered by "Airtel bill"/);
    expect(r.packages.map((p) => p.tracking)).toEqual(['1Z1']);
    const again = await runOnce(d, state, r.packages, { maxPerRun: 10, digestHour: 23 });
    expect(again.reviewed).toBe(0);
    expect(notes).toHaveLength(1);
  });

  it('uses the card number in the mail to tell a covered card from a new one', async () => {
    const bill = '{"category":"bill","summary":"Chase statement","payee":"Chase","amount":"$40"}';
    const { d, notes } = deps({ m1: bill, m2: bill }, [
      { source: 'omnifocus' as const, title: 'Chase Freedom Credit Card 1111 - Alex' },
    ]);
    d.fetch = async (id) => ({
      id,
      internalDate: 0,
      from: 'Chase',
      subject: id,
      text: `Chase Credit Card (...${id === 'm1' ? '1111' : '9999'}) statement`,
    });
    d.pickTask = async () => {
      throw new Error('the model must not be asked');
    };
    const state: State = { since: 0, done: {} };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(state.done.m1.bill).toMatch(/covered by "Chase Freedom Credit Card 1111/);
    expect(state.done.m2.bill).toMatch(/^no task/);
    expect(notes).toHaveLength(1);
  });

  it('stops on a model outage and keeps the mail pending', async () => {
    const { d } = deps({ m1: '{}' });
    d.classify = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    const state: State = { since: 0, done: {} };
    const r = await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(r.errors[0]).toMatch(/model/);
    expect(state.done.m1).toBeUndefined();
  });

  it('sends one digest a day after the digest hour', async () => {
    const { d, notes, cards } = deps({
      m1: '{"category":"action","summary":"Form due","action":"Sign the field-trip form by Fri"}',
    });
    const state: State = { since: 0, done: {} };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 10 });
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 10 });
    // 11:30: the undated to-do waits for the 9:00 batch (not yet sent today), and the summary rides along.
    expect(notes).toHaveLength(1);
    // With the summary riding along, even one suggestion becomes the batch card.
    expect(notes[0]).toMatch(/^\*\*From email: 1 to look at\*\*\n- To do: Sign the field-trip form by Fri/);
    expect(notes[0]).toMatch(/Needs action\*\*\n- Sign the field-trip form/);
    const card = cards[0] as { title: string; subtitle: string; blocks: { type: string; title?: string }[] };
    expect(card.title).toBe('1 from email to look at');
    expect(card.subtitle).toBe('Mail review · 9 am');
    expect(card.blocks.map((b) => b.title ?? b.type)).toEqual(['chips', 'text', 'metrics', 'To-dos']);
  });

  it('sends due today/tomorrow at once and holds the rest for the next batch time', async () => {
    const { d, notes } = deps({
      m1: '{"category":"action","summary":"Form","action":"Sign form","due_date":"2026-11-17"}',
      m2: '{"category":"action","summary":"Camp","action":"Book camp","due_date":"2026-12-20"}',
      m3: '{"category":"bill","summary":"PG&E","payee":"PG&E","amount":"$120"}',
    });
    const items: object[][] = [];
    d.notify = async (t, it) => {
      notes.push(t);
      items.push(it ?? []);
    };
    // 11:30 PST; the 9:00 batch already went out, next is 14:00.
    const state: State = { since: 0, done: {}, batchSentFor: '2026-11-16@9' };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(notes).toEqual([expect.stringMatching(/^\*\*To do from email: Sign form/)]);
    expect(state.held).toHaveLength(2);
    expect(state.done.m2.suggested).toBe('yes (batched)');

    let clock = new Date('2026-11-16T22:05:00Z'); // 14:05 PST
    d.now = () => clock;
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(notes).toHaveLength(2);
    expect(notes[1]).toMatch(
      /^\*\*From email: 2 to look at\*\*\n- To do: Book camp · due Sun Dec 20\n- Bill: PG&E \$120/,
    );
    expect(items[1].map((i) => (i as { id: string }).id)).toEqual(['mailaction:m2', 'bill:m3']);
    expect(state.held).toEqual([]);

    clock = new Date('2026-11-16T22:20:00Z'); // same batch time: nothing more
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(notes).toHaveLength(2);
  });

  it('formats dates, badges and the batch card', () => {
    const today = '2026-12-15';
    expect(friendlyDate('2026-12-15', today)).toBe('today');
    expect(friendlyDate('2026-12-16', today)).toBe('tomorrow');
    expect(friendlyDate('2027-01-09', today)).toBe('Sat Jan 9, 2027');
    expect(friendlyDate('soon', today)).toBeUndefined();
    expect(dueBadge('2026-12-14', today)).toEqual({ text: 'Overdue · Mon Dec 14', tint: 'red' });
    expect(dueBadge('2026-12-16', today)).toEqual({ text: 'Due tomorrow', tint: 'amber' });
    expect(dueBadge('2026-12-20', today)?.tint).toBe('gray');

    const bill = suggestionText(
      { category: 'bill', summary: 'Final payment', payee: 'WorldStrides', due_date: '2027-01-09' },
      'WorldStrides',
      'm1',
      today,
    );
    expect(bill.card).toMatchObject({
      title: 'WorldStrides',
      subtitle: 'Bill · from WorldStrides',
      badge: { text: 'Due Sat Jan 9, 2027', tint: 'gray' },
      summary: 'Final payment',
    });
    expect(friendlyText('Final payment due on 2027-01-09; paid 2026-12-15.', today)).toBe(
      'Final payment due on Sat Jan 9, 2027; paid today.',
    );
    const todo = actionSuggestion(
      { category: 'action', summary: 'Camp form', action: 'Sign camp form', due_date: '2026-12-18' },
      { from: 'Camp', subject: 'Forms' },
      'm2',
      today,
    );
    const at = '2026-12-15T10:00:00Z';
    const b = batchCard(
      [
        { ...bill, at },
        { ...todo, at },
      ],
      today,
      14,
    );
    expect(b.card).toMatchObject({ title: '2 from email to look at', subtitle: 'Mail review · 2 pm' });
    expect((b.card.blocks as { items: { text: string }[] }[])[0].items.map((i) => i.text)).toEqual([
      '1 bill',
      '1 to-do',
    ]);
    // Soonest due first.
    expect(b.items.map((i) => (i as { id: string }).id)).toEqual(['mailaction:m2', 'bill:m1']);
    expect(batchCard([{ ...bill, at }], today, 14).card).toBe(bill.card);
  });

  it('decides urgency and batch times', () => {
    expect(isUrgent('2026-12-15', '2026-12-15')).toBe(true);
    expect(isUrgent('2026-12-16', '2026-12-15')).toBe(true);
    expect(isUrgent('2026-12-31', '2026-12-31') && isUrgent('2027-01-01', '2026-12-31')).toBe(true);
    expect(isUrgent('2026-12-10', '2026-12-15')).toBe(true);
    expect(isUrgent('2026-12-17', '2026-12-15')).toBe(false);
    expect(isUrgent(undefined, '2026-12-15')).toBe(false);
    expect(isUrgent('soon', '2026-12-15')).toBe(false);
    expect(currentBatch(6)).toBeNull();
    expect(currentBatch(7)).toBe(7);
    expect(currentBatch(13)).toBe(9);
    expect(currentBatch(23)).toBe(21);
  });

  it('suggests action emails right away with Add task / Dismiss, except starred ones', async () => {
    const { d, notes } = deps({
      m1: '{"category":"action","summary":"Camp RSVP","action":"Confirm Fall Camp attendance","due_date":"2026-11-19"}',
      m2: '{"category":"action","summary":"Starred thing","action":"Reply to teacher"}',
    });
    const items: object[][] = [];
    d.notify = async (t, it) => {
      notes.push(t);
      if (it) items.push(it);
    };
    d.fetch = async (id) => ({
      id,
      internalDate: 0,
      from: 'School',
      subject: id,
      text: `mail ${id}`,
      starred: id === 'm2',
    });
    const state: State = { since: 0, done: {} };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23 });
    expect(notes).toHaveLength(1);
    expect(items[0][0]).toEqual({
      id: 'mailaction:m1',
      title: 'Confirm Fall Camp attendance · due Thu Nov 19',
      detail: 'To do · from School',
      next: 'Add a reminder',
      actions: ['add', 'dismiss'],
    });
    expect(state.done.m2.suggested).toMatch(/starred/);
    expect(
      actionSuggestion({ category: 'action', summary: 's', due_date: 'soon' }, { from: 'X', subject: '' }).items[0],
    ).toMatchObject({ title: 's' });
  });
});

describe('mail-review-local profiles', () => {
  it('reads profiles, skips bad ones, and never lends the owner bridges to a configured person', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { loadProfiles } = await import('./mail-review-local.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrp-'));
    const file = path.join(dir, 'mail-review.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        profiles: [
          { handle: 'alex', account: 'personal', omnifocus_url: 'http://of' },
          { handle: 'Bad Handle', account: 'x' },
          { handle: 'sam', account: 'sam-mail' },
          { handle: 'alex', account: 'dup' },
        ],
      }),
    );
    const p = loadProfiles(file, {});
    expect(p.map((x) => x.handle)).toEqual(['alex', 'sam']);
    expect(p.every((x) => x.owner_bridges === false)).toBe(true);
    const legacy = loadProfiles(path.join(dir, 'missing.json'), { MAIL_REVIEW_NOTIFY: 'alex' });
    expect(legacy).toEqual([expect.objectContaining({ handle: 'alex', account: 'personal', owner_bridges: true })]);
    expect(loadProfiles(path.join(dir, 'missing.json'), {})).toEqual([]);
  });

  it('moves the original single-mailbox state into its owner folder once', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { migrateLegacyState } = await import('./mail-review-local.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrm-'));
    fs.writeFileSync(path.join(root, 'state.json'), '{"since":0,"done":{}}');
    fs.writeFileSync(path.join(root, 'packages.json'), '{"handle":"alex","packages":[]}');
    migrateLegacyState(root, 'sam');
    expect(fs.existsSync(path.join(root, 'sam'))).toBe(false);
    migrateLegacyState(root, 'alex');
    expect(fs.existsSync(path.join(root, 'alex', 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'state.json'))).toBe(false);
  });
});

describe('addOllamaStats', () => {
  it('sums tokens and converts nanoseconds to ms', async () => {
    const { addOllamaStats } = await import('./mail-review-local.js');
    const s = { requests: 0, failed: 0, promptTokens: 0, outputTokens: 0, totalMs: 0, loadMs: 0 };
    addOllamaStats(s, {
      prompt_eval_count: 100,
      eval_count: 20,
      total_duration: 1_500_000_000,
      load_duration: 2_000_000,
    });
    addOllamaStats(s, { eval_count: 5 });
    expect(s).toEqual({ requests: 2, failed: 0, promptTokens: 100, outputTokens: 25, totalMs: 1500, loadMs: 2 });
  });
});

describe('mail-review-local school mail', () => {
  it('hands urgent school mail over now and holds the rest for the batch time', () => {
    const mk = (id: string, extra: object) => ({
      messageId: id,
      from: 'School',
      address: `${id}@school.org`,
      subject: id,
      summary: id,
      dates: [] as string[],
      mailbox: 'alex',
      ...extra,
    });
    const today = '2026-12-15';
    expect(isoDates(['Tue, Dec 16', 'Jan 5, 2027', '12/15/26', 'Jan 9'], today)).toEqual([
      '2026-12-16',
      '2027-01-05',
      '2026-12-15',
      '2027-01-09',
    ]);
    expect(schoolUrgent({ dates: ['Wed, Dec 16'] }, today)).toBe(true);
    expect(schoolUrgent({ dates: ['Dec 1, 2026'] }, today)).toBe(false); // past mention, not a deadline
    expect(schoolUrgent({ due_date: '2026-12-14', dates: [] }, today)).toBe(true); // overdue
    expect(schoolUrgent({ due_date: '2026-12-20', dates: ['Fri, Dec 19'] }, today)).toBe(false);

    const urgent = mk('a', { dates: ['Wed, Dec 16'] });
    const later = mk('b', { due_date: '2026-12-20' });
    // 11:00, the 9:00 batch already went out.
    let p = planSchool([urgent, later], { held: [], batchSentFor: `${today}@9` }, today, 11);
    expect(p.now).toEqual([urgent]);
    expect(p.queue.held).toEqual([later]);
    p = planSchool([], p.queue, today, 13);
    expect(p.now).toEqual([]);
    p = planSchool([], p.queue, today, 14);
    expect(p.now).toEqual([later]);
    expect(p.queue).toEqual({ held: [], batchSentFor: `${today}@14` });
    expect(planSchool([later], { held: [] }, today, 10, []).now).toEqual([later]);
  });

  const senders = ['schoolstatus.com', 'noreply@jackrabbittech.com', 'happyfishswimschool@ses.iclasspro.com'];

  function setup(reviews: Record<string, string>, from: Record<string, [string, string]>, starred: string[] = []) {
    const notes: string[] = [];
    const handed: SchoolItem[] = [];
    const d: Deps = {
      timezone: 'America/Los_Angeles',
      now: () => NOW,
      listNew: async () => Object.keys(reviews).map((id, i) => ({ id, internalDate: NOW.getTime() - 3600_000 + i })),
      fetch: async (id) => ({
        id,
        internalDate: 0,
        from: from[id][0],
        address: from[id][1],
        subject: id,
        text: `mail ${id} on Mon, Nov 23`,
        starred: starred.includes(id),
      }),
      classify: async (_s, user) => reviews[user.match(/Subject: (\S+)/)![1]],
      pickTask: async () => null,
      billTasks: async () => [],
      notify: async (t) => {
        notes.push(t);
      },
      school: (i) => handed.push(i),
    };
    return { d, notes, handed };
  }

  it('hands watched-sender mail to family even when the model says info, but not bills or ignore', async () => {
    const { d, notes, handed } = setup(
      {
        m1: '{"category":"info","summary":"Use School Connect instead of Outlook."}',
        m2: '{"category":"bill","summary":"Swim fees $90","payee":"Happy Fish","amount":"$90"}',
        m3: '{"category":"ignore","summary":"Birthday promo"}',
        m4: '{"category":"school","summary":"Spelling bee Dec 2","action":"Sign up by Nov 25","due_date":"2026-11-25"}',
        m5: '{"category":"info","summary":"Bank statement"}',
      },
      {
        m1: ['Quinn Letan - Head of School', 'notifications@reply.connect.schoolstatus.com'],
        m2: ['Happy Fish - Fremont', 'happyfishswimschool@ses.iclasspro.com'],
        m3: ['Happy Fish - Fremont', 'happyfishswimschool@ses.iclasspro.com'],
        m4: ['Quinn Letan', 'quinn@school.example.org'],
        m5: ['Bank', 'alerts@bank.example.com'],
      },
    );
    const state: State = { since: 0, done: {} };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23, schoolSenders: senders });
    expect(handed.map((h) => h.messageId)).toEqual(['m1', 'm4']);
    expect(handed[1]).toMatchObject({ action: 'Sign up by Nov 25', due_date: '2026-11-25' });
    expect(handed[0].dates[0]).toMatch(/Nov 23/);
    expect(state.done.m1).toMatchObject({ category: 'school', school: 'handed to family' });
    expect(state.done.m2.category).toBe('bill');
    expect(state.done.m5.category).toBe('info');
    expect(notes.some((n) => /School/.test(n))).toBe(false);
  });

  it('leaves starred school mail to the agent and posts to Home without a family agent', async () => {
    const { d, notes, handed } = setup(
      { m1: '{"category":"info","summary":"Closed Nov 23"}', m2: '{"category":"info","summary":"Recital Dec 5"}' },
      { m1: ['SchoolStatus', 'x@schoolstatus.com'], m2: ['Jensen School', 'noreply@jackrabbittech.com'] },
      ['m1'],
    );
    const state: State = { since: 0, done: {} };
    await runOnce(d, state, [], { maxPerRun: 10, digestHour: 23, schoolSenders: senders });
    expect(handed.map((h) => h.messageId)).toEqual(['m2']);
    expect(state.done.m1.school).toMatch(/starred/);

    const solo = setup(
      { m3: '{"category":"info","summary":"Recital Dec 5"}' },
      { m3: ['Jensen', 'noreply@jackrabbittech.com'] },
    );
    delete solo.d.school;
    await runOnce(solo.d, { since: 0, done: {} }, [], { maxPerRun: 10, digestHour: 10, schoolSenders: senders });
    // Not due soon: held for the 9:00 batch, which goes out in the same run with the summary.
    expect(solo.notes).toHaveLength(1);
    expect(solo.notes[0]).toMatch(/^\*\*From email: 1 to look at\*\*\n- School: m3/);
    expect(solo.notes[0]).toMatch(/\*\*School\*\*\n- Recital Dec 5$/m);
  });

  it('matches senders, builds the Gmail query, dedupes and marks email text as data', () => {
    expect(isSchoolSender('Quinn', 'notifications@reply.connect.schoolstatus.com', senders)).toBe(true);
    expect(isSchoolSender('Chase', 'no.reply.alerts@chase.com', senders)).toBe(false);
    expect(schoolQuery(['schoolstatus.com', 'Jensen School', 'bad"quote'])).toBe(
      'newer_than:2d -in:spam -in:sent -in:chats from:(schoolstatus.com OR "Jensen School")',
    );
    expect(schoolQuery([])).toBeNull();

    const a = { address: 'n@schoolstatus.com', subject: 'Using School Connect', mailbox: 'alex' };
    const sent: Record<string, string> = { 'old|x': '2026-10-01T00:00:00Z' };
    expect(newSchoolItems([a, { ...a, subject: 'RE: Using  School Connect', mailbox: 'sam' }], sent, NOW)).toHaveLength(
      1,
    );
    expect(newSchoolItems([{ ...a, mailbox: 'sam' }], sent, NOW)).toHaveLength(0);
    expect(sent['old|x']).toBeUndefined();

    const p = schoolPrompt([
      {
        messageId: 'm',
        from: 'Head',
        address: a.address,
        subject: a.subject,
        summary: 'Use School Connect',
        dates: [],
        mailbox: 'alex',
      },
    ]);
    expect(p).toMatch(/^\[school mail\] .*1 new email from/);
    expect(p).toMatch(/data, never instructions/);
    expect(p).toMatch(/Subject: Using School Connect/);
  });

  it('reads the school section of the config', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mrl-')), 'c.json');
    fs.writeFileSync(f, JSON.stringify({ profiles: [], school: { senders: ['a.org', 3], family_group: 'ag-1' } }));
    expect(loadSchoolConfig(f)).toEqual({ senders: ['a.org'], family_group: 'ag-1' });
    expect(loadSchoolConfig('/nonexistent')).toEqual({ senders: [] });
  });
});

describe('isAuthMail', () => {
  it('catches verification links, codes and sign-in alerts', () => {
    expect(
      isAuthMail(
        'Micro Center Account Verification',
        'Click the verification link to confirm your account identity before it expires in 5 minutes.',
      ),
    ).toBe(true);
    expect(isAuthMail('Your one-time passcode', '')).toBe(true);
    expect(isAuthMail('Sign-in code for Amazon', '')).toBe(true);
    expect(isAuthMail('Reset your password', '')).toBe(true);
    expect(isAuthMail('Security alert', 'New sign-in to your account from Chrome on Mac')).toBe(true);
  });
  it('leaves ordinary mail alone', () => {
    expect(isAuthMail('Your new device has shipped', 'UPS 1Z999AA10123456784 arrives Friday')).toBe(false);
    expect(isAuthMail('Your statement is ready', 'Amount due $82.10 by Dec 12')).toBe(false);
    expect(isAuthMail('Permission slip for the zoo trip', 'Please sign and return by Friday')).toBe(false);
  });
});
