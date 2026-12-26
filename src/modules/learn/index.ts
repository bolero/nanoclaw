/**
 * Approval-gated `/learn` loop (`ncl groups learn` + `ncl groups lessons`).
 *
 * Inspired by Hermes's closed-loop skill refinement ("lessons, not logs"):
 * when a user corrects a repeatable mistake or a weekly feedback review spots
 * a pattern, the agent proposes a concise 1-line lesson targeting one of its
 * own playbooks (`tools/<slug>.md`), private skills (`skill/<slug>/SKILL.md`),
 * or its general `tools/lessons.md` file.
 *
 * Safety invariants:
 * - Approval-gated for agent callers (`access: 'approval'`); `preApproval`
 *   validates target, cap, and duplicates before sending a Relay card.
 * - Never modifies `instructions.prepend.md`, `CLAUDE.md`, or `AGENTS.md`.
 * - Strict slug validation + realpath containment prevents path traversal or
 *   symlink escapes outside the group's own `tools/` or `.claude-shared/skills/`.
 * - Bounded cap (`MAX_LESSONS_PER_FILE = 20`) forces pruning/merging via
 *   `--replace` instead of unbounded prompt bloat.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import type { CallerContext } from '../../cli/frame.js';

export const LEARN_SECTION_HEADING = '## Pitfalls & Learned Rules';
export const MAX_LESSONS_PER_FILE = 20;
export const LESSON_MIN_CHARS = 10;
export const LESSON_MAX_CHARS = 300;
export const WHY_MAX_CHARS = 200;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ResolvedLearnTarget {
  target: string;
  filePath: string;
  exists: boolean;
  displayLabel: string;
}

export interface LearnApplyResult {
  target: string;
  action: 'added' | 'replaced';
  lesson: string;
  count: number;
  max: number;
}

export interface TargetLessonsSummary {
  target: string;
  count: number;
  max: number;
  lessons: string[];
}

function normalizeSingleLine(raw: unknown, field: string, minLen: number, maxLen: number): string {
  const value = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (value.length < minLen) {
    throw new Error(`--${field} must be at least ${minLen} characters.`);
  }
  if (value.length > maxLen) {
    throw new Error(`--${field} must be at most ${maxLen} characters (got ${value.length}).`);
  }
  if (/^#{1,6}\s/.test(value)) {
    throw new Error(`--${field} must be a plain lesson line, not a Markdown heading.`);
  }
  return value;
}

function resolveNearestRealpath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function assertContained(baseDir: string, candidatePath: string): void {
  const resolvedBase = resolveNearestRealpath(baseDir);
  const resolvedCandidate = resolveNearestRealpath(candidatePath);

  if (resolvedCandidate !== resolvedBase && !resolvedCandidate.startsWith(resolvedBase + path.sep)) {
    throw new Error('Target path escapes the allowed group directory.');
  }
}

export function resolveLearnTarget(agentGroupId: string, groupFolder: string, rawTarget: unknown): ResolvedLearnTarget {
  const target = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : 'lessons';

  if (target === 'lessons') {
    const toolsDir = path.join(GROUPS_DIR, groupFolder, 'tools');
    const filePath = path.join(toolsDir, 'lessons.md');
    assertContained(toolsDir, filePath);
    return {
      target: 'lessons',
      filePath,
      exists: fs.existsSync(filePath),
      displayLabel: `groups/${groupFolder}/tools/lessons.md`,
    };
  }

  if (target.startsWith('tools/')) {
    const slug = target.slice('tools/'.length).replace(/\.md$/i, '');
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Invalid tools target "${target}". Use tools/<slug> (lowercase letters, digits, ., _, -).`);
    }
    const toolsDir = path.join(GROUPS_DIR, groupFolder, 'tools');
    const filePath = path.join(toolsDir, `${slug}.md`);
    assertContained(toolsDir, filePath);
    const exists = fs.existsSync(filePath);
    if (!exists && slug !== 'lessons') {
      throw new Error(
        `Playbook not found: tools/${slug}.md. Target an existing file in tools/ or use --target lessons.`,
      );
    }
    return {
      target: `tools/${slug}`,
      filePath,
      exists,
      displayLabel: `groups/${groupFolder}/tools/${slug}.md`,
    };
  }

  if (target.startsWith('skill/')) {
    const slug = target.slice('skill/'.length);
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Invalid skill target "${target}". Use skill/<slug> (lowercase letters, digits, ., _, -).`);
    }
    const skillsDir = path.join(DATA_DIR, 'v2-sessions', agentGroupId, '.claude-shared', 'skills');
    const filePath = path.join(skillsDir, slug, 'SKILL.md');
    assertContained(skillsDir, filePath);
    const exists = fs.existsSync(filePath);
    if (!exists) {
      throw new Error(`Private skill not found: skill/${slug}. Only existing private skills can be updated.`);
    }
    return {
      target: `skill/${slug}`,
      filePath,
      exists,
      displayLabel: `skill/${slug}/SKILL.md`,
    };
  }

  throw new Error(
    `Unsupported --target "${target}". Use "lessons", "tools/<slug>", or "skill/<slug>" (instructions.prepend.md cannot be edited via learn).`,
  );
}

/** Extract the `## Pitfalls & Learned Rules` section lines and bullet entries. */
export function extractLearnedBullets(content: string): {
  sectionStart: number;
  sectionEnd: number;
  bullets: Array<{ lineIndex: number; text: string }>;
  lines: string[];
} {
  const lines = content.split('\n');
  const headingIdx = lines.findIndex((l) => l.trim() === LEARN_SECTION_HEADING);
  if (headingIdx === -1) {
    return { sectionStart: -1, sectionEnd: -1, bullets: [], lines };
  }
  let endIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  const bullets: Array<{ lineIndex: number; text: string }> = [];
  for (let i = headingIdx + 1; i < endIdx; i++) {
    const m = /^\s*-\s+(.+?)\s*$/.exec(lines[i]);
    if (m) bullets.push({ lineIndex: i, text: m[1] });
  }
  return { sectionStart: headingIdx, sectionEnd: endIdx, bullets, lines };
}

function stripDatePrefix(bulletText: string): string {
  return bulletText.replace(/^\d{4}-\d{2}-\d{2}:\s*/, '').trim();
}

function validateAgainstExisting(
  content: string,
  lesson: string,
  replaceNeedle?: string,
): { count: number; matchIndex: number } {
  const { bullets } = extractLearnedBullets(content);
  const normalizedNew = lesson.toLowerCase();

  if (replaceNeedle) {
    const needleLower = replaceNeedle.toLowerCase();
    const matches = bullets.filter((b) => b.text.toLowerCase().includes(needleLower));
    if (matches.length === 0) {
      throw new Error(`--replace "${replaceNeedle}" did not match any existing lesson in ${LEARN_SECTION_HEADING}.`);
    }
    if (matches.length > 1) {
      throw new Error(
        `--replace "${replaceNeedle}" matched ${matches.length} lessons; provide a more specific substring.`,
      );
    }
    return { count: bullets.length, matchIndex: matches[0].lineIndex };
  }

  for (const b of bullets) {
    if (stripDatePrefix(b.text).toLowerCase() === normalizedNew) {
      throw new Error('That lesson is already recorded in this file.');
    }
  }

  if (bullets.length >= MAX_LESSONS_PER_FILE) {
    throw new Error(
      `This file already has ${bullets.length}/${MAX_LESSONS_PER_FILE} learned rules. Consolidate or replace an existing one with --replace "<substring>".`,
    );
  }

  return { count: bullets.length, matchIndex: -1 };
}

export interface ValidatedLearnRequest {
  groupId: string;
  groupName: string;
  groupFolder: string;
  resolved: ResolvedLearnTarget;
  lesson: string;
  why?: string;
  replace?: string;
  existingContent: string;
  currentCount: number;
  matchIndex: number;
}

export async function validateLearnRequest(rawArgs: Record<string, unknown>): Promise<ValidatedLearnRequest> {
  const groupId = typeof rawArgs.id === 'string' && rawArgs.id.trim() ? rawArgs.id.trim() : '';
  if (!groupId) throw new Error('--id (agent group id) is required.');

  const group = await getAgentGroup(groupId);
  if (!group) throw new Error(`Agent group not found: ${groupId}`);

  const lesson = normalizeSingleLine(rawArgs.lesson, 'lesson', LESSON_MIN_CHARS, LESSON_MAX_CHARS);
  const why =
    rawArgs.why !== undefined && rawArgs.why !== null && String(rawArgs.why).trim().length > 0
      ? normalizeSingleLine(rawArgs.why, 'why', 3, WHY_MAX_CHARS)
      : undefined;
  const replace =
    rawArgs.replace !== undefined && rawArgs.replace !== null && String(rawArgs.replace).trim().length > 0
      ? normalizeSingleLine(rawArgs.replace, 'replace', 3, LESSON_MAX_CHARS)
      : undefined;

  const resolved = resolveLearnTarget(group.id, group.folder, rawArgs.target);
  const existingContent = resolved.exists ? fs.readFileSync(resolved.filePath, 'utf8') : '';
  const { count, matchIndex } = validateAgainstExisting(existingContent, lesson, replace);

  return {
    groupId: group.id,
    groupName: group.name,
    groupFolder: group.folder,
    resolved,
    lesson,
    why,
    replace,
    existingContent,
    currentCount: count,
    matchIndex,
  };
}

/** `preApproval` hook: validates inputs and formats the Relay Approve/Deny card text. */
export async function describeLearnProposal(rawArgs: Record<string, unknown>): Promise<string> {
  const req = await validateLearnRequest(rawArgs);
  const nextCount = req.replace ? req.currentCount : req.currentCount + 1;
  const lines = [
    `Agent: ${req.groupName} (${req.groupFolder})`,
    `Target: ${req.resolved.displayLabel} (${nextCount}/${MAX_LESSONS_PER_FILE} lessons)`,
    req.replace ? `Replace matching: "${req.replace}"` : 'Action: append learned rule',
    `Lesson: ${req.lesson}`,
  ];
  if (req.why) lines.push(`Why: ${req.why}`);
  return lines.join('\n');
}

/** Host-side apply handler (runs directly for host, or after owner approval for agents). */
export async function applyLearn(rawArgs: Record<string, unknown>, ctx: CallerContext): Promise<LearnApplyResult> {
  const effectiveArgs = ctx.caller === 'agent' ? { ...rawArgs, id: ctx.agentGroupId } : rawArgs;
  const req = await validateLearnRequest(effectiveArgs);

  const dateStamp = new Date().toISOString().slice(0, 10);
  const bulletLine = `- ${dateStamp}: ${req.lesson}`;

  let nextContent: string;
  if (!req.resolved.exists) {
    // Auto-initialize groups/<folder>/tools/lessons.md
    fs.mkdirSync(path.dirname(req.resolved.filePath), { recursive: true });
    nextContent = `# Learned Lessons (${req.groupName})\n\nRead on demand when handling recurring tasks or corrections.\n\n${LEARN_SECTION_HEADING}\n\n${bulletLine}\n`;
  } else {
    const { sectionStart, sectionEnd, lines } = extractLearnedBullets(req.existingContent);
    if (req.matchIndex >= 0) {
      lines[req.matchIndex] = bulletLine;
      nextContent = lines.join('\n');
    } else if (sectionStart === -1) {
      const trimmed = req.existingContent.replace(/\s+$/, '');
      nextContent = `${trimmed}\n\n${LEARN_SECTION_HEADING}\n\n${bulletLine}\n`;
    } else {
      // Insert right before any trailing blank lines at the end of the section
      let insertAt = sectionEnd;
      while (insertAt > sectionStart + 1 && lines[insertAt - 1].trim() === '') {
        insertAt--;
      }
      lines.splice(insertAt, 0, bulletLine);
      nextContent = lines.join('\n');
    }
  }

  if (!nextContent.endsWith('\n')) nextContent += '\n';

  // Atomic write in the same directory
  const tmpPath = `${req.resolved.filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, nextContent, 'utf8');
  fs.renameSync(tmpPath, req.resolved.filePath);

  const newCount = extractLearnedBullets(nextContent).bullets.length;
  return {
    target: req.resolved.target,
    action: req.replace ? 'replaced' : 'added',
    lesson: req.lesson,
    count: newCount,
    max: MAX_LESSONS_PER_FILE,
  };
}

export function formatLearnResult(res: LearnApplyResult): string {
  return `Saved (${res.action}) in ${res.target} (${res.count}/${res.max}): ${res.lesson}`;
}

/** Read-only listing of all `## Pitfalls & Learned Rules` across a group's tools and private skills. */
export async function listGroupLessons(
  rawArgs: Record<string, unknown>,
  ctx: CallerContext,
): Promise<TargetLessonsSummary[]> {
  const groupId =
    ctx.caller === 'agent'
      ? ctx.agentGroupId
      : typeof rawArgs.id === 'string' && rawArgs.id.trim()
        ? rawArgs.id.trim()
        : '';
  if (!groupId) throw new Error('--id (agent group id) is required.');

  const group = await getAgentGroup(groupId);
  if (!group) throw new Error(`Agent group not found: ${groupId}`);

  const results: TargetLessonsSummary[] = [];

  const toolsDir = path.join(GROUPS_DIR, group.folder, 'tools');
  if (fs.existsSync(toolsDir)) {
    const entries = fs
      .readdirSync(toolsDir)
      .filter((f) => f.endsWith('.md') && !f.includes('.bak'))
      .sort();
    for (const file of entries) {
      const content = fs.readFileSync(path.join(toolsDir, file), 'utf8');
      const { bullets } = extractLearnedBullets(content);
      if (bullets.length > 0) {
        const slug = file.replace(/\.md$/i, '');
        results.push({
          target: slug === 'lessons' ? 'lessons' : `tools/${slug}`,
          count: bullets.length,
          max: MAX_LESSONS_PER_FILE,
          lessons: bullets.map((b) => b.text),
        });
      }
    }
  }

  const skillsDir = path.join(DATA_DIR, 'v2-sessions', group.id, '.claude-shared', 'skills');
  if (fs.existsSync(skillsDir)) {
    const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
      const skillFile = path.join(skillsDir, d.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      const { bullets } = extractLearnedBullets(content);
      if (bullets.length > 0) {
        results.push({
          target: `skill/${d.name}`,
          count: bullets.length,
          max: MAX_LESSONS_PER_FILE,
          lessons: bullets.map((b) => b.text),
        });
      }
    }
  }

  return results;
}

export function formatLessonsList(items: TargetLessonsSummary[]): string {
  if (items.length === 0) return 'No learned rules recorded yet.';
  return items
    .map((item) => {
      const header = `${item.target} (${item.count}/${item.max})`;
      const bullets = item.lessons.map((l) => `  - ${l}`).join('\n');
      return `${header}\n${bullets}`;
    })
    .join('\n\n');
}
