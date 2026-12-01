import { describe, expect, it } from 'vitest';

import type { Payment, Row } from './bills-bootstrap.js';
import { accountFor, confirmedLine, confirming, decide, gmailDate } from './bills-verify.js';

const pay = (paid_on: string, o: Partial<Payment> = {}): Payment => ({
  is_payment: true,
  payee: '',
  last4: '',
  amount: '',
  paid_on,
  autopay: false,
  ...o,
});

describe('bills-verify', () => {
  it('counts payments from 3 days before the tick on', () => {
    const done = new Date('2026-12-10T18:00:00Z');
    expect(confirming([pay('2026-12-01'), pay('2026-12-08'), pay('2026-12-11')], done)?.paid_on).toBe('2026-12-08');
    expect(confirming([pay('2026-12-01')], done)).toBeUndefined();
    const named = confirming([pay('2026-12-09', { card_unknown: true }), pay('2026-12-11')], done);
    expect(named?.paid_on).toBe('2026-12-11');
    expect(confirmedLine(pay('2026-12-09', { card_unknown: true }))).toContain('not the account');
  });
  it('alerts once after the grace period and gives up later', () => {
    expect(decide(undefined, pay('2026-12-10'), 1, 4, 14).kind).toBe('confirmed');
    expect(decide(undefined, undefined, 2, 4, 14).kind).toBe('wait');
    expect(decide(undefined, undefined, 5, 4, 14).kind).toBe('alert');
    expect(decide({ status: 'alerted', at: '' }, undefined, 6, 4, 14).kind).toBe('wait');
    expect(decide({ status: 'alerted', at: '' }, pay('2026-12-12'), 6, 4, 14).kind).toBe('confirmed');
    expect(decide({ status: 'alerted', at: '' }, undefined, 15, 4, 14).kind).toBe('give_up');
    expect(decide({ status: 'confirmed', at: '' }, undefined, 1, 4, 14).kind).toBe('skip');
  });
  it('ties renamed and recurring copies to the account', () => {
    const row = { title: 'PG&E - Home?' } as Row;
    const byId = new Map([['A', row]]);
    const byTitle = new Map([['PG&E - Home', row]]);
    const titles = { 'PG&E (gas+power) - Home': 'PG&E - Home' };
    expect(accountFor({ id: 'A', title: 'x' }, byId, titles, byTitle)).toBe(row);
    expect(accountFor({ id: 'B', title: 'PG&E (gas+power) - Home' }, byId, titles, byTitle)).toBe(row);
    expect(accountFor({ id: 'C', title: 'Other' }, byId, titles, byTitle)).toBeUndefined();
  });
  it('formats', () => {
    expect(gmailDate(new Date('2026-01-05T00:00:00Z'))).toBe('2026/01/05');
    expect(confirmedLine(pay('2026-12-08', { amount: '$10', autopay: true }))).toBe(
      'Payment confirmed: 2026-12-08 $10 (autopay) — from mail.',
    );
  });
});
