/**
 * Tests for the approval-gated `/learn` loop (`ncl groups learn` and `ncl groups lessons`).
 */
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = '/tmp/nanoclaw-test-learn';
const TEST_DATA = path.join(TEST_ROOT, 'data');
const TEST_GROUPS = path.join(TEST_ROOT, 'groups');

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-learn/data',
    GROUPS_DIR: '/tmp/nanoclaw-test-learn/groups',
  };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import type { CallerContext } from '../../cli/frame.js';
import {
  applyLearn,
  describeLearnProposal,
  formatLessonsList,
  LEARN_SECTION_HEADING,
  listGroupLessons,
  MAX_LESSONS_PER_FILE,
} from './index.js';

const AG = 'ag-learn-1';
const FOLDER = 'bono-test';

const HOST: CallerContext = { caller: 'host' };
const AGENT: CallerContext = {
  caller: 'agent',
  sessionId: 'sess-1',
  agentGroupId: AG,
  messagingGroupId: 'mg-1',
};

beforeEach(async () => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(TEST_GROUPS, FOLDER, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(TEST_DATA, 'v2-sessions', AG, '.claude-shared', 'skills', 'mail-intake'), {
    recursive: true,
  });

  fs.writeFileSync(
    path.join(TEST_GROUPS, FOLDER, 'tools', 'trip-mail.md'),
    '# Trip mail\n\nCheck travel emails.\n\n## Notes\nKeep it brief.\n',
  );
  fs.writeFileSync(
    path.join(TEST_DATA, 'v2-sessions', AG, '.claude-shared', 'skills', 'mail-intake', 'SKILL.md'),
    '---\nname: mail-intake\n---\n\n# Mail intake\n\nProcess starred mail.\n',
  );

  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({
    id: AG,
    name: 'bono',
    folder: FOLDER,
    agent_provider: null,
    created_at: '2026-12-01T00:00:00.000Z',
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('learn module', () => {
  it('auto-creates tools/lessons.md on default target and lists lessons', async () => {
    const preview = await describeLearnProposal({
      id: AG,
      lesson: 'Never flag promotional credit-card offers as bills.',
      why: 'Owner dismissed 3 card offers this week.',
    });
    expect(preview).toContain('Target: groups/bono-test/tools/lessons.md (1/20 lessons)');
    expect(preview).toContain('Why: Owner dismissed 3 card offers this week.');

    const res = await applyLearn({ id: AG, lesson: 'Never flag promotional credit-card offers as bills.' }, AGENT);
    expect(res).toEqual({
      target: 'lessons',
      action: 'added',
      lesson: 'Never flag promotional credit-card offers as bills.',
      count: 1,
      max: MAX_LESSONS_PER_FILE,
    });

    const list = await listGroupLessons({}, AGENT);
    expect(list).toHaveLength(1);
    expect(list[0].target).toBe('lessons');
    expect(formatLessonsList(list)).toContain('Never flag promotional credit-card offers as bills.');
  });

  it('appends to existing tools/<slug>.md and private skill/<slug>/SKILL.md', async () => {
    await applyLearn(
      { id: AG, target: 'tools/trip-mail', lesson: 'Ignore airline credit-card promos when scanning trip mail.' },
      HOST,
    );
    await applyLearn({ id: AG, target: 'skill/mail-intake', lesson: 'Skip Uber receipts unless starred twice.' }, HOST);

    const tripContent = fs.readFileSync(path.join(TEST_GROUPS, FOLDER, 'tools', 'trip-mail.md'), 'utf8');
    expect(tripContent).toContain(LEARN_SECTION_HEADING);
    expect(tripContent).toContain('Ignore airline credit-card promos when scanning trip mail.');

    const skillContent = fs.readFileSync(
      path.join(TEST_DATA, 'v2-sessions', AG, '.claude-shared', 'skills', 'mail-intake', 'SKILL.md'),
      'utf8',
    );
    expect(skillContent).toContain(LEARN_SECTION_HEADING);
    expect(skillContent).toContain('Skip Uber receipts unless starred twice.');

    const list = await listGroupLessons({ id: AG }, HOST);
    expect(list.map((i) => i.target).sort()).toEqual(['skill/mail-intake', 'tools/trip-mail']);
  });

  it('rejects duplicate lessons and enforces the 20-lesson cap unless --replace is used', async () => {
    await applyLearn({ id: AG, target: 'lessons', lesson: 'Always check Family calendar first.' }, AGENT);
    await expect(
      describeLearnProposal({ id: AG, target: 'lessons', lesson: 'always check family calendar first.' }),
    ).rejects.toThrow(/already recorded/i);

    for (let i = 2; i <= MAX_LESSONS_PER_FILE; i++) {
      await applyLearn({ id: AG, target: 'lessons', lesson: `Distinct learned rule number ${i} here.` }, AGENT);
    }

    // 21st lesson without --replace is rejected
    await expect(
      describeLearnProposal({ id: AG, target: 'lessons', lesson: 'Twenty-first rule should fail cap.' }),
    ).rejects.toThrow(/20\/20/);

    // Replacing an existing lesson succeeds even at cap
    const rep = await applyLearn(
      {
        id: AG,
        target: 'lessons',
        replace: 'Family calendar first',
        lesson: 'Check Family and School calendars before proposing events.',
      },
      AGENT,
    );
    expect(rep.action).toBe('replaced');
    expect(rep.count).toBe(MAX_LESSONS_PER_FILE);
  });

  it('blocks path traversal, instructions.prepend.md, and missing targets', async () => {
    await expect(
      describeLearnProposal({ id: AG, target: 'instructions.prepend.md', lesson: 'Bypass safety rules please.' }),
    ).rejects.toThrow(/Unsupported --target/);

    await expect(
      describeLearnProposal({ id: AG, target: 'tools/../instructions.prepend', lesson: 'Traversal attempt here.' }),
    ).rejects.toThrow(/Invalid tools target/);

    await expect(
      describeLearnProposal({ id: AG, target: 'tools/nonexistent', lesson: 'Missing file should fail.' }),
    ).rejects.toThrow(/Playbook not found/);

    await expect(
      describeLearnProposal({ id: AG, target: 'skill/nonexistent', lesson: 'Missing skill should fail.' }),
    ).rejects.toThrow(/Private skill not found/);

    await expect(describeLearnProposal({ id: AG, target: 'lessons', lesson: '## Injected heading' })).rejects.toThrow(
      /not a Markdown heading/,
    );
  });
});
