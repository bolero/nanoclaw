import { describe, expect, it } from 'vitest';

import { accountNumbersInText, billTasksFromReminders, matchBill, namesCompany } from './bill-match.js';

const refs = (...titles: string[]) => titles.map((title) => ({ source: 'reminders' as const, title }));

describe('bill matching', () => {
  const tasks = refs(
    'Transfer from Bank of America to Fidelity',
    'Chase Unlimited Credit Card 1111 - Alex',
    'Chase Amazon Credit Card 2222 - Alex',
    'Bank of America payment',
    'Amex Gold - Jordan',
    'Kia Finance America auto loan 3333 - Jordan',
    'US Bank mortgage 4444 - Home',
    'Xfinity 5555 - Alex',
    'Porkbun bill',
    'Airtel bill',
  );
  const covered = (payee: string, last4s: string[] = []) => {
    const m = matchBill(payee, last4s, tasks);
    return m.kind === 'covered' ? m.task.title : m.kind;
  };

  it('picks the reminder for the card in the mail', () => {
    expect(covered('Chase', ['2222'])).toBe('Chase Amazon Credit Card 2222 - Alex');
    expect(covered('Chase', ['9999'])).toBe('new_account');
    expect(covered('Chase', ['2027'])).toBe('Chase Unlimited Credit Card 1111 - Alex'); // a year
    expect(covered('Chase')).toBe('Chase Unlimited Credit Card 1111 - Alex');
  });

  it('reads the five digits Amex uses', () => {
    expect(accountNumbersInText('Account ending : 71002')).toEqual(['71002']);
    expect(accountNumbersInText('Card ending in 1234, San Jose CA 95123')).toEqual(['1234']);
    const amex = refs('Amex Gold 71002 - Jordan', 'Amex Platinum 3003 - Jordan');
    const pick = (n: string) => matchBill('American Express', [n], amex);
    expect(pick('71002')).toEqual({ kind: 'covered', task: amex[0] });
    expect(pick('83003')).toEqual({ kind: 'covered', task: amex[1] }); // title has only the last four
    expect(pick('94004').kind).toBe('new_account');
  });

  it('matches companies by name and alias, not by shared generic words', () => {
    expect(covered('American Express', ['8888'])).toBe('Amex Gold - Jordan');
    expect(covered('Bank of America')).toBe('Bank of America payment');
    expect(covered('U.S. Bank')).toBe('US Bank mortgage 4444 - Home');
    expect(covered('Comcast Cable')).toBe('Xfinity 5555 - Alex');
    expect(covered('Airtel Payments Bank')).toBe('Airtel bill');
    expect(covered('Porkbun Support Dept.')).toBe('Porkbun bill');
    expect(covered('PG&E')).toBe('unknown');
    expect(covered('Credit Card Bill')).toBe('unknown');
    expect(covered('First National Bank')).toBe('unknown');
    // Another company that happens to share the last four digits.
    expect(covered('Nationwide', ['1111'])).toBe('unknown');
    expect(namesCompany('Amex', 'American Express payment')).toBe(true);
  });
});

describe('bill reminders', () => {
  const bridge = (lists: string[]) => {
    const calls: string[] = [];
    const call = async (tool: string, args: Record<string, unknown>) => {
      calls.push(tool);
      if (tool === 'reminder_lists') return { items: lists.map((title) => ({ title })) };
      if (tool === 'reminders_in_list') {
        expect(args.list_name).toBe('Bills');
        return {
          items: [
            { id: 'a', title: 'Chase 1111' },
            { id: 'b', title: 'Porkbun bill' },
          ],
        };
      }
      return {
        items: [
          { id: 'b', title: 'Porkbun bill' },
          { id: 'c', title: 'Vet bill' },
        ],
      };
    };
    return { calls, call };
  };

  it('reads the whole bills list, not only titles that say "bill"', async () => {
    const { call } = bridge(['Family', 'Bills']);
    expect((await billTasksFromReminders(call)).map((t) => t.title)).toEqual([
      'Chase 1111',
      'Porkbun bill',
      'Vet bill',
    ]);
  });

  it('falls back to the search for someone without a bills list', async () => {
    const { call, calls } = bridge(['Family']);
    expect((await billTasksFromReminders(call)).map((t) => t.title)).toEqual(['Porkbun bill', 'Vet bill']);
    expect(calls).not.toContain('reminders_in_list');
  });
});
