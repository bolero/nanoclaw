import { describe, expect, it } from 'vitest';

import {
  addExtract,
  consolidate,
  createNotes,
  createTitle,
  tableMessages,
  type Extract,
  last4sInText,
  normIssuer,
  parseExtract,
  reminderCandidates,
  type Row,
} from './bills-bootstrap.js';

const ex = (o: Partial<Extract>): Extract => ({
  is_bill: true,
  issuer: 'Chase',
  card: '',
  last4: '',
  kind: 'card',
  ...o,
});

describe('last 4 checks', () => {
  it('finds last 4 in common shapes', () => {
    expect(last4sInText('Your card ending in 1234 is due')).toEqual(['1234']);
    expect(last4sInText('Account ...5678 and x9012')).toEqual(expect.arrayContaining(['5678', '9012']));
  });
  it('drops a last 4 the mail does not show', () => {
    const raw = '{"is_bill":true,"issuer":"Chase","card":"Freedom","last4":"4321","kind":"card"}';
    expect(parseExtract(raw, 'Statement for card ending in 1234')?.last4).toBe('');
    expect(parseExtract(raw.replace('4321', '1234'), 'Statement for card ending in 1234')?.last4).toBe('1234');
    expect(parseExtract('{"is_bill":false}', '')).toBeNull();
    expect(parseExtract('junk', '')).toBeNull();
  });
});

describe('table', () => {
  it('normalises issuers', () => {
    expect(normIssuer('American Express')).toBe('Amex');
    expect(normIssuer('JPMorgan Chase Bank, N.A.')).toBe('Chase');
  });
  it('keeps cards apart by last 4 and marks shared accounts', () => {
    const rows = new Map<string, Row>();
    addExtract(rows, ex({ card: 'Freedom', last4: '1111' }), 'Bavya', 'chase.com', '2026-11-01');
    addExtract(rows, ex({ card: 'Sapphire', last4: '2222' }), 'Bavya', 'chase.com', '2026-11-02');
    addExtract(rows, ex({ card: 'Freedom', last4: '3333' }), 'Abhijeet', 'chase.com', '2026-11-03');
    addExtract(rows, ex({ issuer: 'PG&E', card: '', kind: 'utility' }), 'Abhijeet', 'pge.com', '2026-11-04');
    addExtract(
      rows,
      ex({ issuer: 'Pacific Gas and Electric', card: '', kind: 'utility' }),
      'Bavya',
      'pge.com',
      '2026-11-05',
    );
    const titles = [...rows.values()].map((r) => r.title).sort();
    expect(titles).toEqual([
      'Chase Freedom 1111 - Bavya',
      'Chase Freedom 3333 - Abhijeet',
      'Chase Sapphire 2222 - Bavya',
      'PG&E - Home?',
    ]);
  });
  it('folds a mail without last 4 into the only matching card', () => {
    const rows = new Map<string, Row>();
    addExtract(rows, ex({ card: 'Freedom', last4: '1111' }), 'Bavya', 'chase.com', '2026-11-01');
    addExtract(rows, ex({ card: 'Freedom' }), 'Bavya', 'chase.com', '2026-11-09');
    expect(rows.size).toBe(1);
    expect([...rows.values()][0]).toMatchObject({ mails: 2, last_seen: '2026-11-09' });
    addExtract(rows, ex({ card: 'Freedom', last4: '2222' }), 'Bavya', 'chase.com', '2026-11-10');
    addExtract(rows, ex({ card: 'Freedom' }), 'Bavya', 'chase.com', '2026-11-11');
    expect(rows.size).toBe(3);
  });
  it('lists reminder candidates by issuer and last 4', () => {
    const row = { issuer: 'Chase', last4: '1111' } as Row;
    expect(
      reminderCandidates(row, ['Chase Freedom payment, 1111', 'Chase Sapphire payment, 2222', 'Chase payment', 'PG&E']),
    ).toEqual(['Chase Freedom payment, 1111', 'Chase payment']);
  });

  it('merges a no-last-4 row into the single card, in any order, and folds US/U.S.', () => {
    const rows = new Map<string, Row>();
    addExtract(rows, ex({ issuer: 'Xfinity' }), 'Abhijeet', 'xfinity.com', '2026-11-17');
    addExtract(rows, ex({ issuer: 'Comcast', last4: '0337' }), 'Abhijeet', 'xfinity.com', '2026-11-06');
    addExtract(
      rows,
      ex({ issuer: 'U.S. Bank', card: 'checking', last4: '0485' }),
      'Abhijeet',
      'usbank.com',
      '2026-09-26',
    );
    addExtract(
      rows,
      ex({ issuer: 'US Bank', card: 'checking', last4: '0485' }),
      'Abhijeet',
      'usbank.com',
      '2026-11-28',
    );
    const list = consolidate(rows);
    expect(list.map((r) => [r.title, r.mails])).toEqual([
      ['US Bank checking 0485 - Abhijeet', 2],
      ['Xfinity 0337 - Abhijeet', 2],
    ]);
  });
  it('splits the table into app-sized messages', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      title: `Issuer Card ${1000 + i} - Abhijeet`,
      mails: 3,
      last_seen: '2026-11-01',
      reminder_candidates: ['Issuer payment'],
    })) as Row[];
    const msgs = tableMessages(rows);
    expect(msgs.length).toBeGreaterThan(1);
    expect(msgs.every((m) => m.length <= 1900)).toBe(true);
    expect(msgs.join('\n').match(/^• /gm)).toHaveLength(60);
  });

  it('turns Home? into - Home and notes the reason', () => {
    const row = {
      title: 'PG&E - Home?',
      person: 'Home?',
      senders: ['pge.com'],
      mails: 4,
      last_seen: '2026-11-05',
    } as Row;
    expect(createTitle(row)).toBe('PG&E - Home');
    expect(createNotes(row)).toContain('both inboxes');
  });
});
