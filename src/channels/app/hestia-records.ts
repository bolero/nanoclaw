/**
 * Household records behind Hestia (nanoclaw:local). The model sees titles and field labels only;
 * values are fetched by code after the choice is made and never go to a model, log or audit line.
 *
 * The records are one shared household set: every Hestia user may read every record.
 */
export interface RecordInfo {
  id: string;
  title: string;
  fields: string[];
  /** YYYY-MM-DD. */
  expires?: string;
}

export interface RecordStore {
  list(): Promise<RecordInfo[]>;
  read(recordId: string, field: string): Promise<string>;
}

/** Made-up records for trying the chat before a real store is connected. */
export const demoRecords: RecordStore = (() => {
  const rows: Array<RecordInfo & { values: Record<string, string> }> = [
    {
      id: 'demo-passport',
      title: 'Demo passport',
      expires: '2031-05-14',
      fields: ['number', 'issue date'],
      values: { number: 'DEMO-000123', 'issue date': '2021-05-15' },
    },
    {
      id: 'demo-car',
      title: 'Demo car insurance',
      expires: '2027-01-31',
      fields: ['policy number', 'phone'],
      values: { 'policy number': 'DEMO-POL-77', phone: '555-0100' },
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
})();
