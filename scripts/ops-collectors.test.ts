import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'vitest';

import { collectExtraOpsSections, parseHomepageServicesYaml } from './ops-collectors.js';

describe('ops-collectors', () => {
  it('parses Homepage services.yaml into launchpad entries', () => {
    const yaml = `
- Infrastructure:
    - Forgejo:
        href: https://git.example.com
        description: Git server
    - Dockhand:
        href: https://docker.example.com
`;
    expect(parseHomepageServicesYaml(yaml)).toEqual([
      { group: 'Infrastructure', name: 'Forgejo', href: 'https://git.example.com', description: 'Git server' },
      { group: 'Infrastructure', name: 'Dockhand', href: 'https://docker.example.com', description: undefined },
    ]);
  });

  it('collects hosts, UPS, backups, stacks, open PRs, and launchpad with Gatus merge', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-col-'));
    const servicesYaml = path.join(tmp, 'services.yaml');
    fs.writeFileSync(
      servicesYaml,
      '- Apps:\n    - Forgejo:\n        href: https://git.example.com\n        description: Git\n',
    );

    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/api/v1/endpoints/statuses')) {
        return new Response(
          JSON.stringify([
            { name: 'Forgejo', group: 'Apps', results: [{ success: true, timestamp: '2026-12-08T10:00:00Z' }] },
            { name: 'Backrest DB', group: 'Backups', results: [{ success: true, timestamp: '2026-12-08T08:00:00Z' }] },
          ]),
          { status: 200 },
        );
      }
      if (u.includes('/api/collections/systems/records')) {
        return new Response(
          JSON.stringify({ items: [{ name: 'server-01', status: 'up', info: { cpu: 12.4, mp: 45.2, dp: 61.1, t: 48 } }] }),
          { status: 200 },
        );
      }
      if (u.includes('/api/v1/devices/ups')) {
        return new Response(
          JSON.stringify({ 'ups.status': 'OL', 'battery.charge': 100, 'ups.load': 24, 'battery.runtime': 1500 }),
          { status: 200 },
        );
      }
      if (u.includes('/api/git/stacks')) {
        return new Response(JSON.stringify([{ id: 1, stackName: 'gatus', branch: 'main', lastSyncStatus: 'ok' }]), {
          status: 200,
        });
      }
      if (u.includes('/api/v1/repos/owner/infra/pulls')) {
        return new Response(
          JSON.stringify([{ number: 52, title: 'Disable Gemini', user: { login: 'bot' }, html_url: 'https://git.example.com/owner/infra/pulls/52' }]),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const sections = await collectExtraOpsSections(
      {
        beszel: { url: 'http://beszel.local' },
        peanut: { url: 'http://peanut.local', ups: 'ups' },
        dockhand: { url: 'http://dockhand.local' },
        forgejo: { url: 'https://git.example.com', repos: ['owner/infra'] },
        homepage_services_yaml: servicesYaml,
      },
      'http://gatus.local',
      fakeFetch,
    );

    const byId = Object.fromEntries(sections.map((s) => [s.id, s]));
    expect(byId.hosts?.kind).toBe('rows');
    expect((byId.hosts as { rows: unknown[] }).rows).toHaveLength(2);
    expect(byId.backups?.summary).toBe('1/1 green');
    expect(byId.stacks?.summary).toBe('1 synced');
    expect(byId.prs?.summary).toBe('1 open');
    expect((byId.prs as { rows: Array<{ url?: string }> }).rows[0]?.url).toBe('https://git.example.com/owner/infra/pulls/52');
    expect((byId.launchpad as { rows: Array<{ status?: string }> }).rows[0]?.status).toBe('ok');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
