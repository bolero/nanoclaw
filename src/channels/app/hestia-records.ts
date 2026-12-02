/**
 * Household records behind Hestia (nanoclaw:local). The model sees titles and field labels only;
 * values are fetched by code after the choice is made and never go to a model, log or audit line.
 */
export interface RecordInfo {
  id: string;
  title: string;
  /** Whose record it is: an app handle or a child's name. */
  person: string;
  fields: string[];
  /** YYYY-MM-DD. */
  expires?: string;
}

export interface RecordStore {
  list(): Promise<RecordInfo[]>;
  read(recordId: string, field: string): Promise<string>;
}

/** A person sees their own records and the children's. */
export function mayRead(handle: string, children: string[], record: RecordInfo): boolean {
  return record.person === handle || children.includes(record.person);
}

/** Made-up records for trying the chat before a real store is connected. */
export function demoRecords(handle: string): RecordStore {
  const rows: Array<RecordInfo & { values: Record<string, string> }> = [
    {
      id: 'demo-passport',
      title: 'Demo passport',
      person: handle,
      expires: '2031-05-14',
      fields: ['number', 'issue date'],
      values: { number: 'DEMO-000123', 'issue date': '2021-05-15' },
    },
    {
      id: 'demo-car',
      title: 'Demo car insurance',
      person: handle,
      expires: '2027-01-31',
      fields: ['policy number', 'phone'],
      values: { 'policy number': 'DEMO-POL-77', phone: '555-0100' },
    },
    {
      id: 'demo-other',
      title: 'Demo record of someone else',
      person: 'nobody',
      fields: ['number'],
      values: { number: 'DEMO-HIDDEN' },
    },
  ];
  return {
    async list() {
      return rows.map(({ values: _values, ...info }) => info);
    },
    async read(id, field) {
      const value = rows.find((r) => r.id === id)?.values[field];
      if (value === undefined) throw new Error('no such field');
      return value;
    },
  };
}
