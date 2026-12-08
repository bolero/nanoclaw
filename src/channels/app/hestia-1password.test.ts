/** Hestia's 1Password store: labels and expiry from the vault, values fresh per read, secrets never offered. */
import { describe, expect, it } from 'vitest';
import { ItemFieldType, type Item } from '@1password/sdk';

import { itemExpiry, itemFields, onePasswordRecords, toDay } from './hestia-1password.js';

const field = (id: string, title: string, value: string, fieldType = ItemFieldType.Text, sectionId?: string) => ({
  id,
  title,
  value,
  fieldType,
  ...(sectionId ? { sectionId } : {}),
});

const passport = {
  id: 'i1',
  title: 'Passport (Alex)',
  notes: '',
  sections: [{ id: 's1', title: 'Issuer' }],
  fields: [
    field('number', 'number', 'P123'),
    field('expiry_date', 'expiry date', '2031-05-14', ItemFieldType.Date),
    field('password', 'password', 'hunter2', ItemFieldType.Concealed),
    field('otp', 'one-time password', 'otpauth://x', ItemFieldType.Totp),
    field('pin', 'PIN', '4321', ItemFieldType.Concealed),
    field('number2', 'number', 'P999', ItemFieldType.Text, 's1'),
    field('blank', 'empty', ''),
  ],
} as unknown as Item;

describe('hestia 1password', () => {
  it('offers labelled fields but never one-time codes, passwords or empty ones', () => {
    expect([...itemFields(passport).keys()]).toEqual(['number', 'expiry date', 'PIN', 'Issuer number']);
  });

  it('reads expiry from dates and month-years', () => {
    expect(itemExpiry(passport)).toBe('2031-05-14');
    expect(toDay('03/2027')).toBe('2027-03-31');
    expect(toDay('202702')).toBe('2027-02-28');
    expect(toDay('nope')).toBeUndefined();
  });

  it('lists the named vault only, then reads a value fresh', async () => {
    let gets = 0;
    const store = onePasswordRecords({
      tokenFile: '/nonexistent',
      vault: 'Household Records',
      client: async () =>
        ({
          vaults: {
            list: async () => [
              { id: 'v0', title: 'Other' },
              { id: 'v1', title: 'Household Records' },
            ],
          },
          items: {
            list: async (v: string) => (v === 'v1' ? [{ id: 'i1' }] : []),
            getAll: async (v: string) => ({ individualResponses: v === 'v1' ? [{ content: passport }] : [] }),
            get: async (v: string) => {
              gets++;
              if (v !== 'v1') throw new Error('wrong vault');
              return passport;
            },
          },
        }) as never,
    });
    const records = await store.list();
    expect(records).toEqual([
      {
        id: 'i1',
        title: 'Passport (Alex)',
        fields: ['number', 'expiry date', 'PIN', 'Issuer number'],
        expires: '2031-05-14',
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('P123');
    expect(await store.read('i1', 'number')).toBe('P123');
    await expect(store.read('i1', 'password')).rejects.toThrow();
    expect(gets).toBe(2);
  });

  it('fails when the vault is not shared with the service account', async () => {
    const store = onePasswordRecords({
      tokenFile: '/nonexistent',
      vault: 'Household Records',
      client: async () => ({ vaults: { list: async () => [] }, items: {} }) as never,
    });
    await expect(store.list()).rejects.toThrow('vault not visible');
  });
});
