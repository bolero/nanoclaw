import { describe, expect, it } from 'vitest';

import {
  addExtract,
  baseDomains,
  parsePayment,
  paymentFits,
  paymentLine,
  paymentQueries,
  paymentResult,
  withPaymentLine,
  consolidate,
  maskSubject,
  ranked,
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

describe('payment check', () => {
  const text = 'Thank you! We received your payment of $1,234.56 on Nov 3 for the card ending in 1111.';
  it('keeps only last 4 and amount the mail shows', () => {
    const p = parsePayment(
      '{"is_payment":true,"payee":"Chase","last4":"1111","amount":"$1,234.56","paid_on":"2026-11-03","autopay":false}',
      text,
      '2026-11-04',
    );
    expect(p).toMatchObject({ last4: '1111', amount: '$1,234.56', paid_on: '2026-11-03' });
    const bad = parsePayment(
      '{"is_payment":true,"last4":"9999","amount":"$5.00","paid_on":"","autopay":true}',
      text,
      '2026-11-04',
    );
    expect(bad).toMatchObject({ last4: '', amount: '', paid_on: '2026-11-04' });
    expect(parsePayment('{"is_payment":false}', text, '2026-11-04')).toBeNull();
  });
  it('matches by last 4, ignores a funding account, and is unsure between same-company cards', () => {
    const p = { is_payment: true, payee: '', last4: '', amount: '', paid_on: '2026-11-03', autopay: false };
    const a = { issuer: 'Chase', last4: '1111' };
    const b = { issuer: 'Chase', last4: '2222' };
    expect(paymentFits(a, { ...p, last4: '2222' }, [a, b])).toBe('no');
    expect(paymentFits(a, { ...p, last4: '1111' }, [a, b])).toBe('yes');
    expect(paymentFits(a, { ...p, last4: '9876' }, [a])).toBe('yes'); // paid from a bank account
    expect(paymentFits(a, p, [a, b])).toBe('unsure');
    expect(paymentFits({ issuer: 'PG&E', last4: '' }, p, [{ last4: '' }])).toBe('yes');
  });
  it('compares with the last statement and writes one notes line', () => {
    const p = { is_payment: true, payee: '', last4: '', amount: '$10', paid_on: '2026-11-03', autopay: true };
    expect(paymentResult({ last_seen: '2026-11-01' }, 'X', [p]).status).toBe('paid');
    expect(paymentResult({ last_seen: '2026-11-20' }, 'X', [p]).status).toBe('not_since_statement');
    expect(paymentResult({ last_seen: '2026-11-20' }, 'X', []).status).toBe('none_found');
    const unsure = paymentResult({ last_seen: '2026-11-01', issuer: 'Chase' }, 'X', [{ ...p, card_unknown: true }]);
    expect(unsure.status).toBe('issuer_only');
    expect(paymentLine(unsure, '2026-11-30')).toContain(
      "latest payment to Chase 2026-11-03 $10, but the mail doesn't say",
    );
    const line = paymentLine(paymentResult({ last_seen: '2026-11-01' }, 'X', [p]), '2026-11-30');
    expect(line).toBe('Payment check (2026-11-30): last confirmation 2026-11-03 $10 (autopay).');
    expect(withPaymentLine('From mail.\nPayment check (2026-11-01): old.', line)).toBe(`From mail.\n${line}`);
    expect(baseDomains(['alerts.chase.com', 'chase.com', 'pge.com'])).toEqual(['chase.com', 'pge.com']);
  });

  it('requires the payee for mail found by name, and builds both queries', () => {
    const p = { is_payment: true, payee: '', last4: '', amount: '', paid_on: '2026-11-03', autopay: false };
    expect(paymentFits({ issuer: 'PG&E', last4: '' }, p, [], true)).toBe('no');
    expect(paymentFits({ issuer: 'PG&E', last4: '' }, { ...p, payee: 'Pacific Gas & Electric' }, [], true)).toBe('yes');
    expect(paymentFits({ issuer: 'Chase', last4: '1111' }, { ...p, payee: 'Citi', last4: '1111' }, [])).toBe('no');
    const qs = paymentQueries({ issuer: 'Amex', senders: ['welcome.americanexpress.com'] }, 'newer_than:90d', true);
    expect(qs).toHaveLength(2);
    expect(qs[0]).toContain('from:(americanexpress.com)');
    expect(qs[1]).toContain('"American Express"');
  });
});

describe('email map helpers', () => {
  it('masks numbers and amounts in subjects', () => {
    expect(maskSubject('We received your $1,234.56 payment for account ending 1111 on 11/03')).toBe(
      'We received your $# payment for account ending # on #',
    );
  });
  it('ranks by count', () => {
    expect(ranked(['a', 'b', 'a', '', 'c', 'b', 'a'], 2)).toEqual(['a', 'b']);
  });
});
