import { describe, expect, it } from 'vitest';

import {
  addExtract,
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
});
