import { describe, expect, it } from 'vitest';

import { compose, evaluate, parseReport, type Report, type Result } from './patch-watch.js';

const rep = (o: Partial<Report> = {}): Report => ({
  host: 'h',
  platform: 'apt',
  version: 'Ubuntu 24.04',
  kernel: '6.8',
  pending: 0,
  security: 0,
  reboot: false,
  latest: '',
  listsAgeH: 1,
  note: '',
  packages: [],
  ...o,
});
const ok = (name: string, o: Partial<Report> = {}): Result => ({ name, report: rep(o) });
const now = new Date('2026-12-01T17:00:00Z');

describe('parseReport', () => {
  it('takes the last JSON line and ignores SSH banners', () => {
    const r = parseReport('** WARNING: post-quantum\n{"platform":"apt","pending":3}\n');
    expect(r.pending).toBe(3);
  });
  it('rejects output without a report', () => {
    expect(() => parseReport('argus-ro: refused')).toThrow();
  });
});

describe('evaluate', () => {
  it('alerts on new security updates, new releases and reboots; stays quiet when unchanged', () => {
    const first = evaluate(
      [
        ok('a', { pending: 5, security: 2 }),
        ok('u', { platform: 'unraid', version: '7.3.4', pending: 1, latest: '7.4.1' }),
        ok('b', { reboot: true }),
      ],
      {},
      now,
    );
    expect(first.alerts).toHaveLength(3);
    expect(first.alerts.join('\n')).toContain('7.3.4 → 7.4.1');
    const again = evaluate(
      [ok('a', { pending: 5, security: 2 }), ok('u', { pending: 1, latest: '7.4.1' }), ok('b', { reboot: true })],
      first.state,
      now,
    );
    expect(again.alerts).toEqual([]);
  });

  it('reminds once a week about updates left pending', () => {
    const old = '2026-11-20T17:00:00Z';
    const prev = {
      a: { pending: 4, security: 0, reboot: false, latest: '', pendingSince: old, remindedAt: null, failures: 0 },
    };
    const r = evaluate([ok('a', { pending: 4 })], prev, now);
    expect(r.alerts[0]).toContain('pending 11 days');
    const next = evaluate([ok('a', { pending: 4 })], r.state, new Date('2026-12-03T17:00:00Z'));
    expect(next.alerts).toEqual([]);
  });

  it('clears pending tracking once a host is up to date', () => {
    const prev = {
      a: {
        pending: 4,
        security: 1,
        reboot: false,
        latest: '',
        pendingSince: '2026-11-01T00:00:00Z',
        remindedAt: null,
        failures: 0,
      },
    };
    expect(evaluate([ok('a')], prev, now).state.a.pendingSince).toBeNull();
  });

  it('reports an unreachable host only on the second failed run', () => {
    const one = evaluate([{ name: 'a', error: 'timeout' }], {}, now);
    expect(one.alerts).toEqual([]);
    const two = evaluate([{ name: 'a', error: 'timeout' }], one.state, now);
    expect(two.alerts[0]).toContain('no report for two runs');
  });
});

describe('compose', () => {
  it('sends nothing on a quiet weekday and a summary on Sunday', () => {
    expect(compose([], ['a: up to date'], false)).toBeNull();
    expect(compose([], ['a: up to date'], true)).toContain('weekly summary');
  });
});
