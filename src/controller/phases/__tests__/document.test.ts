import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync, rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { runDocumentPhase, NO_OP_GATES, type DocumentPhaseContext, type DocumentGates } from '../document.js';
import { openRunLedger } from '../../ledger.js';
import type { RunRecord } from '../../state.js';
import { approvalsHandler } from '../../../tools/approvals.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const STUB = join(HERE, '..', '..', '..', '..', 'scripts', 'stub-claude.mjs');
const SPEC = 'ctrl-doc';
const DOC_REL = `.spec-workflow/specs/${SPEC}/requirements.md`;
const CTX_REL = `.spec-workflow/specs/${SPEC}/codebase-context.md`;
const analysisFor = (phase: string, suffix: string) =>
  `.spec-workflow/specs/${SPEC}/reviews/adversarial-analysis-${phase}${suffix}.md`;
const ANALYSIS = (suffix: string) => analysisFor('requirements', suffix);
const docRel = (phase: string) => `.spec-workflow/specs/${SPEC}/${phase}.md`;

const savedEnv = { ...process.env };

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

/** A lint-clean requirements document carrying a v1..version Revision History. */
function cleanDoc(version: number): string {
  const history = ['- **v1** (2026-10-11) — Initial draft.'];
  for (let v = 2; v <= version; v++) history.push(`- **v${v}** (2026-10-11) — Round response.`);
  return [
    '# Requirements Document', '',
    '## Introduction',
    'The controller drafts documents. It serves the operator. It changes nothing else.', '',
    '## Requirements',
    'The controller SHALL draft, review and approve each document in order.', '',
    '## Revision History', ...history, '',
  ].join('\n');
}

/** v1 with a bare angle bracket outside code: one MDX `error` finding. */
function dirtyDoc(): string {
  return cleanDoc(1).replace('It changes nothing else.', 'It changes the <WidgetState> shape outside code.');
}

const USAGE = {
  input_tokens: 5, output_tokens: 50, cache_read_input_tokens: 10,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 },
};

interface StubRun {
  edits?: { path: string; content: string }[];
  result: Record<string, unknown>;
}

function drafterRun(content: string): StubRun {
  return {
    edits: [
      { path: DOC_REL, content },
      { path: CTX_REL, content: `# Codebase context — ${SPEC}\n` },
    ],
    result: {
      subtype: 'success', is_error: false, num_turns: 3, session_id: 's', result: 'drafted',
      structured_output: { wordCount: 40, decisions: [], contextFileWritten: true }, usage: USAGE,
    },
  };
}

function reviewerRun(opts: {
  verdict: 'converged' | 'iterate'; mustFix?: string[]; shouldFix?: string[];
  recurring?: string[]; escalate?: string; suffix: string; phase?: string;
}): StubRun {
  return {
    edits: [{ path: analysisFor(opts.phase ?? 'requirements', opts.suffix), content: `analysis\nVERDICT: ${opts.verdict}\n` }],
    result: {
      subtype: 'success', is_error: false, num_turns: 2, session_id: 's', result: 'reviewed',
      structured_output: {
        verdict: opts.verdict, mustFix: opts.mustFix ?? [], shouldFix: opts.shouldFix ?? [],
        recurring: opts.recurring ?? [], escalate: opts.escalate ?? 'none', analysisPath: '',
      },
      usage: USAGE,
    },
  };
}

/** A post-cap adjudicator run: writes v(D+1) and reports fixed/ruledOut/carried. */
function adjudicatorRun(content: string, report: {
  fixed?: string[]; ruledOut?: { item: string; reason: string }[]; carried?: string[];
}): StubRun {
  return {
    edits: [{ path: DOC_REL, content }],
    result: {
      subtype: 'success', is_error: false, num_turns: 2, session_id: 's', result: 'adjudicated',
      structured_output: {
        fixed: report.fixed ?? [], ruledOut: report.ruledOut ?? [], carried: report.carried ?? [],
      },
      usage: USAGE,
    },
  };
}

function reviserRun(content: string, path: string = DOC_REL): StubRun {
  return {
    edits: [{ path, content }],
    result: { subtype: 'success', is_error: false, num_turns: 2, session_id: 's', result: 'revised', usage: USAGE },
  };
}

function checkerRun(suffix: string, phase: string = 'requirements'): StubRun {
  return {
    edits: [{ path: analysisFor(phase, suffix), content: 'narrow check\nVERIFIED: 1/1\n' }],
    result: {
      subtype: 'success', is_error: false, num_turns: 1, session_id: 's', result: 'checked',
      structured_output: { verified: true, items: [{ item: 'S-1', status: 'addressed' }] }, usage: USAGE,
    },
  };
}

interface Fixture { base: string; repo: string; specDir: string; home: string; logs: string; }

function setup(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'ctrl-doc-'));
  const repo = join(base, 'repo'); // spec store root == code root == worktree
  const specDir = join(repo, '.spec-workflow', 'specs', SPEC);
  mkdirSync(specDir, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@test']);
  git(repo, ['config', 'user.name', 'Tester']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'README.md'), 'init\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const home = join(base, 'home');
  const logs = join(base, 'logs');
  mkdirSync(home, { recursive: true });
  mkdirSync(logs, { recursive: true });
  return { base, repo, specDir, home, logs };
}

/**
 * Seed `<phase>.md` at v1 directly on disk (no drafter spawn), simulating a
 * document already drafted — and, for requirements, gate-A-resolved — in an
 * earlier session. `cleanDoc`'s content is phase-agnostic for spec-lint
 * purposes (word-cap, citations, mdx; no phase checks structural headers).
 */
function seedDoc(fx: Fixture, phase: string, version: number): void {
  writeFileSync(join(fx.specDir, `${phase}.md`), cleanDoc(version));
  writeFileSync(join(fx.specDir, 'codebase-context.md'), `# Codebase context — ${SPEC}\n`);
  git(fx.repo, ['add', '-A']);
  git(fx.repo, ['commit', '-q', '-m', `seed ${phase} v${version}`]);
}

function makeContext(fx: Fixture, runs: StubRun[], gates?: DocumentGates): DocumentPhaseContext {
  const scriptPath = join(fx.base, 'script.json');
  writeFileSync(scriptPath, JSON.stringify(runs));
  process.env.CONTROLLER_CLAUDE_BIN = STUB;
  process.env.STUB_CLAUDE_SCRIPT = scriptPath;
  process.env.SDD_HOME = fx.home;
  const runId = 'run-20261011-010101';
  const ledger = openRunLedger({ specDir: fx.specDir, runId, spec: SPEC });
  const run: RunRecord = {
    v: 1, id: runId, project: 'p', codeRoot: fx.repo, specStore: fx.repo, spec: SPEC,
    worktree: fx.repo, branch: 'main', status: 'running',
    created: '2026-10-11T00:00:00Z', updated: '2026-10-11T00:00:00Z',
    tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  };
  return {
    run, phase: 'requirements', specStoreRoot: fx.repo, specDir: fx.specDir, codeRoot: fx.repo,
    ledger, stepLogDir: fx.logs, mcpConfig: { mcpServers: {} }, gates: gates ?? NO_OP_GATES,
  };
}

function ledgerRows(fx: Fixture): Record<string, string>[] {
  const text = readFileSync(join(fx.specDir, 'harness-events.jsonl'), 'utf8');
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function commitSubjects(fx: Fixture): string[] {
  return git(fx.repo, ['log', '--format=%s']).split('\n').filter(Boolean);
}

function reviews(fx: Fixture): string[] {
  try { return readdirSync(join(fx.specDir, 'reviews')); } catch { return []; }
}

function handoff(fx: Fixture): string {
  const inside = join(fx.repo, '.spec-workflow', 'HANDOFF.md');
  const outside = join(fx.repo, 'HANDOFF.md');
  return existsSync(inside) ? readFileSync(inside, 'utf8')
    : existsSync(outside) ? readFileSync(outside, 'utf8') : '';
}

async function approvedRecords(fx: Fixture) {
  const res = await approvalsHandler(
    { action: 'list', categoryName: SPEC, status: 'approved', projectPath: fx.repo },
    { projectPath: fx.repo, workspacePath: fx.repo },
  );
  return (res.data as { approvals: { filePath: string }[] }).approvals;
}

let fx: Fixture;

beforeEach(() => {
  chmodSync(STUB, 0o755);
  fx = setup();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
  try { rmSync(fx.base, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('runDocumentPhase', () => {
  it('converges at round 1 and approves', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'converged', suffix: '' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 1, rounds: 1 });
    expect(commitSubjects(fx)).toEqual([
      `docs(sdd): ${SPEC} requirements approved at v1`,
      `docs(sdd): ${SPEC} requirements v1`,
      'init',
    ]);

    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'phase.start')).toHaveLength(1);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent))
      .toEqual(['sdd-drafter', 'sdd-reviewer']);
    expect(rows.filter((r) => r.type === 'spawn.end')).toHaveLength(2);
    expect(rows.filter((r) => r.type === 'spawn.usage')).toHaveLength(2);
    const roundRows = rows.filter((r) => r.type === 'round');
    expect(roundRows).toHaveLength(1);
    expect(roundRows[0]).toMatchObject({ round: '1', version: 'v1', verdict: 'converged 0/0/0' });
    const end = rows.filter((r) => r.type === 'phase.end');
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({ phase: 'requirements', result: 'approved', state: 'v1' });

    const approvals = await approvedRecords(fx);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].filePath).toContain(`${SPEC}/requirements.md`);

    expect(handoff(fx)).toContain(`## ${SPEC} — requirements`);
    expect(handoff(fx)).toContain('| Approval |');

    const files = reviews(fx);
    expect(files.some((f) => f.startsWith('adversarial-prompt-'))).toBe(false);
    expect(files.some((f) => f.includes('-brief-'))).toBe(false);
    expect(files.some((f) => f.startsWith('adversarial-analysis-'))).toBe(true);
    expect(existsSync(join(fx.specDir, 'codebase-context.md'))).toBe(true);
  });

  it('iterates twice then converges', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M2'], suffix: '-r2' }),
      reviserRun(cleanDoc(3)),
      reviewerRun({ verdict: 'converged', suffix: '-r3' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 3, rounds: 3 });
    expect(commitSubjects(fx)).toEqual([
      `docs(sdd): ${SPEC} requirements approved at v3`,
      `docs(sdd): ${SPEC} requirements v3 after round 2`,
      `docs(sdd): ${SPEC} requirements v2 after round 1`,
      `docs(sdd): ${SPEC} requirements v1`,
      'init',
    ]);

    const rows = ledgerRows(fx);
    const roundRows = rows.filter((r) => r.type === 'round');
    expect(roundRows.map((r) => `${r.version}:${r.verdict}`)).toEqual([
      'v1:iterate 1/0/0', 'v2:iterate 1/0/0', 'v3:converged 0/0/0',
    ]);
    expect(rows.filter((r) => r.type === 'spawn.start')).toHaveLength(6);
    expect(rows.filter((r) => r.type === 'phase.end')[0]).toMatchObject({ result: 'approved', state: 'v3' });
    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('runs the SHOULD_FIX-only pass with a narrow check', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'iterate', shouldFix: ['S1'], suffix: '-r2' }),
      reviserRun(cleanDoc(3)),
      checkerRun('-r3'),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 3, rounds: 3 });
    expect(commitSubjects(fx)).toEqual([
      `docs(sdd): ${SPEC} requirements approved at v3`,
      `docs(sdd): ${SPEC} requirements v3 SHOULD_FIX-only corrective pass`,
      `docs(sdd): ${SPEC} requirements v2 after round 1`,
      `docs(sdd): ${SPEC} requirements v1`,
      'init',
    ]);

    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-drafter', 'sdd-reviewer', 'sdd-reviser', 'sdd-reviewer', 'sdd-reviser', 'sdd-checker',
    ]);
    // Two review rounds in the ledger; the narrow check is not a `round` row.
    expect(rows.filter((r) => r.type === 'round')).toHaveLength(2);
    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('fixes a lint finding before round 1', async () => {
    const ctx = makeContext(fx, [
      drafterRun(dirtyDoc()),
      reviserRun(cleanDoc(1)), // the lint-fix reviser
      reviewerRun({ verdict: 'converged', suffix: '' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 1, rounds: 1 });
    expect(commitSubjects(fx)).toEqual([
      `docs(sdd): ${SPEC} requirements approved at v1`,
      `docs(sdd): ${SPEC} requirements v1 lint`,
      `docs(sdd): ${SPEC} requirements v1`,
      'init',
    ]);
    // The lint-fix reviser ran between the drafter and the reviewer.
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-drafter', 'sdd-reviser', 'sdd-reviewer',
    ]);
    expect(readFileSync(join(fx.specDir, 'requirements.md'), 'utf8')).not.toContain('<WidgetState>');
    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('prefixes a bare citation path and leaves a warning to the reviewer, with no lint-fix step', async () => {
    mkdirSync(join(fx.repo, 'src', 'widget'), { recursive: true });
    writeFileSync(join(fx.repo, 'src', 'widget', 'shape.ts'), 'export const known = 1;\nconst outside = 2;\n');
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-q', '-m', 'init']);
    const cited = cleanDoc(1).replace('It changes nothing else.', 'It reads `known` and `outside` at `shape.ts:1`.');
    const ctx = makeContext(fx, [
      drafterRun(cited),
      reviewerRun({ verdict: 'converged', suffix: '' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 1, rounds: 1 });
    expect(commitSubjects(fx)).toContain(`docs(sdd): ${SPEC} requirements v1 lint`);
    expect(ledgerRows(fx).filter((r) => r.type === 'spawn.start').map((r) => r.agent))
      .toEqual(['sdd-drafter', 'sdd-reviewer']);
    expect(readFileSync(join(fx.specDir, 'requirements.md'), 'utf8')).toContain('`src/widget/shape.ts:1`');
    expect(ledgerRows(fx).filter((r) => r.type === 'note').map((r) => r.text)).toEqual([
      'lint v1: 1 bare citation path(s) prefixed without a model step',
      'lint v1: 1 warning(s) left to the reviewer, no lint step',
    ]);
  });

  it('lists the warnings it left open in the reviewer prompt', async () => {
    mkdirSync(join(fx.repo, 'src', 'widget'), { recursive: true });
    writeFileSync(join(fx.repo, 'src', 'widget', 'shape.ts'), 'export const known = 1;\nconst outside = 2;\n');
    const cited = cleanDoc(1).replace('It changes nothing else.', 'It reads `known` and `outside` at `src/widget/shape.ts:1`.');
    // An escalate ends the phase before cleanup, so the prompt file is still there.
    const ctx = makeContext(fx, [
      drafterRun(cited),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], escalate: 'security: a secret is logged', suffix: '' }),
    ]);
    await runDocumentPhase(ctx);

    const prompt = readFileSync(join(fx.specDir, 'reviews', 'adversarial-prompt-requirements.md'), 'utf8');
    expect(prompt).toContain("Still open (error = MUST_FIX candidate, warning = your call, info = a note): line 3 citation-identifier: Identifier 'outside'");
  });

  it('runs the lint-fix step for an over-cap document and lists the words per section', async () => {
    writeFileSync(join(fx.repo, '.spec-workflow', 'agent-rules.md'), '## Word caps\n- requirements: 10\n');
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviserRun(cleanDoc(1)), // the lint-fix reviser (the stub leaves the document over the cap)
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], escalate: 'security: a secret is logged', suffix: '' }),
    ]);
    await runDocumentPhase(ctx);

    expect(ledgerRows(fx).filter((r) => r.type === 'spawn.start').map((r) => r.agent))
      .toEqual(['sdd-drafter', 'sdd-reviser', 'sdd-reviewer']);
    const brief = readFileSync(join(fx.specDir, 'reviews', 'lint-brief-requirements-v1.md'), 'utf8');
    expect(brief).toContain('doc-words');
    expect(brief).toContain('Words per section (the count stops before Revision History): (intro) 3; Introduction 14; Requirements 13.');
    expect(brief).toContain('call `spec-lint` with specName `' + SPEC + '` and phase `requirements`');
  });

  it('prefixes a bare citation path and still runs the lint-fix step for an error', async () => {
    mkdirSync(join(fx.repo, 'src', 'widget'), { recursive: true });
    writeFileSync(join(fx.repo, 'src', 'widget', 'shape.ts'), 'export const known = 1;\n');
    const cited = dirtyDoc().replace('## Requirements', '`known` is at `shape.ts:1`.\n\n## Requirements');
    const ctx = makeContext(fx, [
      drafterRun(cited),
      reviserRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], escalate: 'security: a secret is logged', suffix: '' }),
    ]);
    await runDocumentPhase(ctx);

    expect(ledgerRows(fx).filter((r) => r.type === 'spawn.start').map((r) => r.agent))
      .toEqual(['sdd-drafter', 'sdd-reviser', 'sdd-reviewer']);
    // The untracked file counts as a candidate, and one lint commit holds both changes.
    expect(ledgerRows(fx).filter((r) => r.type === 'note').map((r) => r.text))
      .toContain('lint v1: 1 bare citation path(s) prefixed without a model step');
    expect(commitSubjects(fx).filter((m) => m.endsWith('v1 lint'))).toHaveLength(1);
  });

  it('escalates on an ESCALATE verdict', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], escalate: 'security: a secret is logged', suffix: '' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'escalate', version: 1, rounds: 1, reason: 'security: a secret is logged' });
    const rows = ledgerRows(fx);
    const notes = rows.filter((r) => r.type === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain('security: a secret is logged');
    // No approval, no phase.end on an escalate.
    expect(rows.filter((r) => r.type === 'phase.end')).toHaveLength(0);
    expect(await approvedRecords(fx)).toHaveLength(0);
    // Only the v1 checkpoint was committed.
    expect(commitSubjects(fx)).toEqual([`docs(sdd): ${SPEC} requirements v1`, 'init']);
  });

  it('adjudicates at the v4 cap: adjudicator, narrow check, approve, carried in HANDOFF', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M2'], suffix: '-r2' }),
      reviserRun(cleanDoc(3)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M3'], suffix: '-r3' }),
      reviserRun(cleanDoc(4)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M4'], suffix: '-r4' }),
      adjudicatorRun(cleanDoc(5), {
        fixed: ['M4'],
        ruledOut: [{ item: 'S-2', reason: 'word cap' }],
        carried: ['MINOR-1 — rejected for the word cap'],
      }),
      checkerRun('-r5'),
    ]);
    const outcome = await runDocumentPhase(ctx);

    // The cap at v4 ran the adjudicator (v5), the narrow check, then approval.
    expect(outcome).toMatchObject({ result: 'approved', version: 5 });
    const subjects = commitSubjects(fx);
    expect(subjects).toContain(`docs(sdd): ${SPEC} requirements v5 post-cap corrective pass`);
    expect(subjects).toContain(`docs(sdd): ${SPEC} requirements approved at v5`);

    const rows = ledgerRows(fx);
    const agents = rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent);
    expect(agents).toContain('sdd-adjudicator');
    expect(agents).toContain('sdd-checker');
    // Four review rounds, then the adjudicator/checker corrective pass (no round).
    expect(rows.filter((r) => r.type === 'round')).toHaveLength(4);

    // The ruled-out SHOULD_FIX and the carried MINOR reach the HANDOFF section.
    expect(handoff(fx)).toContain('S-2 — word cap');
    expect(handoff(fx)).toContain('MINOR-1 — rejected for the word cap');

    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('rules a standoff (Recurring MUST_FIX rejected twice): a note, dropped, then converges', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'iterate', mustFix: ['M1'], recurring: ['M1'], suffix: '-r2' }),
    ]);
    const outcome = await runDocumentPhase(ctx);

    // The standoff dropped the only open MUST_FIX, so v2 approved with the ruling.
    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    const notes = rows.filter((r) => r.type === 'note');
    expect(notes.some((n) => /standoff/.test(n.text) && /M1/.test(n.text))).toBe(true);
    // No reviser after round 2 (the item was ruled, not revised again).
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-drafter', 'sdd-reviewer', 'sdd-reviser', 'sdd-reviewer',
    ]);
    expect(handoff(fx)).toContain('M1: rejected (standoff)');
    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('returns an error when a step hits the usage limit', async () => {
    const ctx = makeContext(fx, [
      {
        edits: [{ path: DOC_REL, content: cleanDoc(1) }, { path: CTX_REL, content: `# Codebase context — ${SPEC}\n` }],
        result: {
          subtype: 'success', is_error: false, num_turns: 3, session_id: 's', result: 'drafted',
          structured_output: { wordCount: 40, decisions: [], contextFileWritten: true }, usage: USAGE,
        },
      },
      {
        edits: [{ path: ANALYSIS(''), content: 'x' }],
        // A rejecting rate_limit_event makes runStep classify this `usage-limit`.
        result: {
          subtype: 'error_during_execution', is_error: true, num_turns: 1, session_id: 's', result: '', usage: {},
        },
      } as StubRun,
    ]);
    // Inject the rate-limit stream event for the reviewer run.
    const script = JSON.parse(readFileSync(join(fx.base, 'script.json'), 'utf8')) as StubRun[];
    (script[1] as unknown as { stream: unknown[] }).stream = [{
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: 1 }, seven_day: { utilization: 0.5, resetsAt: 2 } } },
    }];
    writeFileSync(join(fx.base, 'script.json'), JSON.stringify(script));

    const outcome = await runDocumentPhase(ctx);
    expect(outcome.result).toBe('error');
    expect(outcome.reason).toBe('usage-limit');
    expect(await approvedRecords(fx)).toHaveLength(0);
  });

  it('stops at the first review-round top when shouldStop returns a reason (design C6)', async () => {
    const ctx = makeContext(fx, [
      drafterRun(cleanDoc(1)),
      reviewerRun({ verdict: 'converged', suffix: '' }),
    ]);

    const outcome = await runDocumentPhase({ ...ctx, shouldStop: () => 'operator' });

    expect(outcome).toMatchObject({ result: 'stopped', version: 1, rounds: 0, reason: 'operator' });
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual(['sdd-drafter']);
  });

  it('caps after round 1 when every item is drafting-only: one reviser, lint, one narrow check, approves v2, no second reviewer (requirement 5 AC 2, AC 7)', async () => {
    seedDoc(fx, 'requirements', 1);
    const ctx = makeContext(fx, [
      reviewerRun({ verdict: 'iterate', mustFix: ['[drafting] M1'], shouldFix: ['[drafting] S1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      checkerRun('-r2'),
    ]);

    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-reviewer', 'sdd-reviser', 'sdd-checker',
    ]);
    // Only one review round ran: the cap ended the phase with no second reviewer.
    expect(rows.filter((r) => r.type === 'spawn.start' && r.agent === 'sdd-reviewer')).toHaveLength(1);
    const notes = rows.filter((r) => r.type === 'note');
    expect(notes.some((n) => n.text === 'review cap: round 1 drafting-only, 2 item(s), v2 approved')).toBe(true);
    expect(await approvedRecords(fx)).toHaveLength(1);
  });

  it('caps after round 1 when every item is drafting-only (design)', async () => {
    seedDoc(fx, 'design', 1);
    const ctx: DocumentPhaseContext = {
      ...makeContext(fx, [
        reviewerRun({ verdict: 'iterate', mustFix: ['[drafting] M1'], suffix: '', phase: 'design' }),
        reviserRun(cleanDoc(2), docRel('design')),
        checkerRun('-r2', 'design'),
      ]),
      phase: 'design',
    };

    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-reviewer', 'sdd-reviser', 'sdd-checker',
    ]);
  });

  it('caps after round 1 when every item is drafting-only (tasks)', async () => {
    seedDoc(fx, 'tasks', 1);
    const ctx: DocumentPhaseContext = {
      ...makeContext(fx, [
        reviewerRun({ verdict: 'iterate', mustFix: ['[drafting] M1'], suffix: '', phase: 'tasks' }),
        reviserRun(cleanDoc(2), docRel('tasks')),
        checkerRun('-r2', 'tasks'),
      ]),
      phase: 'tasks',
    };

    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).toEqual([
      'sdd-reviewer', 'sdd-reviser', 'sdd-checker',
    ]);
  });

  it('does not cap when the ledger already holds a round from an earlier entry (design D9: ledgerRoundCount survives re-entry, reviewRounds resets)', async () => {
    seedDoc(fx, 'requirements', 1);
    const ctx = makeContext(fx, [
      reviewerRun({ verdict: 'iterate', mustFix: ['[drafting] M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'converged', suffix: '-r2' }),
    ]);
    // A prior round already recorded in this run's ledger, as if an earlier
    // process invocation ran round 1 before this one resumed.
    ctx.ledger.round({ phase: 'requirements', round: 1, verdict: 'iterate 1/0/0', version: 'v1' });

    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    // The base loop ran a plain reviser round, not the drafting-only cap: no
    // checker spawn, no cap note, a second reviewer round closed it out.
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).not.toContain('sdd-checker');
    expect(rows.filter((r) => r.type === 'note').some((n) => /review cap/.test(n.text))).toBe(false);
    expect(commitSubjects(fx)).toContain(`docs(sdd): ${SPEC} requirements v2 after round 1`);
  });

  it('does not cap on an explicit [design] item at round 1 (requirement 5 AC 3 regression guard)', async () => {
    seedDoc(fx, 'requirements', 1);
    const ctx = makeContext(fx, [
      reviewerRun({ verdict: 'iterate', mustFix: ['[design] M1'], suffix: '' }),
      reviserRun(cleanDoc(2)),
      reviewerRun({ verdict: 'converged', suffix: '-r2' }),
    ]);

    const outcome = await runDocumentPhase(ctx);

    expect(outcome).toMatchObject({ result: 'approved', version: 2 });
    const rows = ledgerRows(fx);
    expect(rows.filter((r) => r.type === 'spawn.start').map((r) => r.agent)).not.toContain('sdd-checker');
    expect(rows.filter((r) => r.type === 'note').some((n) => /review cap/.test(n.text))).toBe(false);
  });
});
