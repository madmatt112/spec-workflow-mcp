import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ESM module namespaces are not spyable, so count reads by wrapping `readFile`
// with a mock that delegates to the real implementation (temp-dir I/O is real).
const { readFileSpy } = vi.hoisted(() => ({ readFileSpy: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      readFileSpy(...args);
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
    },
  };
});

import {
  CITATION_RE,
  BARE_RANGE_RE,
  extractCitations,
  identifierTokens,
  checkCitations,
  fixBareCitationPaths,
  type Citation,
} from '../lint-citations.js';
import { fencedLines, blocks } from '../lint-markdown.js';
import type { LintFinding } from '../lint-types.js';

const split = (s: string): string[] => s.split('\n');

/** Run the scanners the way `checkCitations` does. */
function extract(doc: string): Citation[] {
  const lines = split(doc);
  const fenced = fencedLines(lines);
  return extractCitations(lines, fenced, blocks(lines, fenced));
}

/** All matches of a global regex against a string. */
function matches(re: RegExp, s: string): RegExpMatchArray[] {
  return [...s.matchAll(re)];
}

// --- CITATION_RE / BARE_RANGE_RE (Component 4 examples) --------------------

describe('CITATION_RE', () => {
  it('matches a relative path and a range, capturing path, a and b', () => {
    const single = matches(CITATION_RE, '../x.ts:3');
    expect(single).toHaveLength(1);
    expect(single[0][1]).toBe('../x.ts');
    expect(single[0][2]).toBe('3');
    expect(single[0][3]).toBeUndefined();

    const range = matches(CITATION_RE, 'src/foo.ts:3-5');
    expect(range[0][1]).toBe('src/foo.ts');
    expect(range[0][2]).toBe('3');
    expect(range[0][3]).toBe('5');
  });

  it('does not match ports, versions, URLs or a wordy path:line', () => {
    for (const s of ['localhost:3000', 'v1.2:3', 'https://x.com:443', 'path:line']) {
      expect(matches(CITATION_RE, s)).toHaveLength(0);
    }
  });

  it('matches an absolute path so it can be flagged (requirement 1.9)', () => {
    const m = matches(CITATION_RE, 'see /tmp/abs.ts:1 here');
    expect(m).toHaveLength(1);
    expect(m[0][1]).toBe('/tmp/abs.ts');
  });
});

describe('BARE_RANGE_RE', () => {
  it('matches a bare backticked line and range', () => {
    expect(matches(BARE_RANGE_RE, '`:5`')[0][1]).toBe('5');
    const r = matches(BARE_RANGE_RE, '`:12-14`')[0];
    expect(r[1]).toBe('12');
    expect(r[2]).toBe('14');
  });
});

// --- extractCitations -------------------------------------------------------

describe('extractCitations', () => {
  it('scans inline code but not triple-backtick fences', () => {
    const doc = ['```', 'src/fenced.ts:1', '```', 'inline `src/inline.ts:2` here'].join('\n');
    const cits = extract(doc);
    expect(cits.map((c) => c.path)).toEqual(['src/inline.ts']);
    expect(cits[0].line).toBe(4);
    expect(cits[0].start).toBe(2);
  });

  it('borrows a bare range from the block’s nearest earlier path citation', () => {
    const cits = extract('`src/a.ts:1` and then `:7`');
    expect(cits).toHaveLength(2);
    const bare = cits.find((c) => c.bare)!;
    expect(bare.path).toBe('src/a.ts');
    expect(bare.start).toBe(7);
  });

  it('binds a bare range to a File: header, not an earlier ranged citation (retro P4)', () => {
    // `d/short.ts:1-3` names a file with a line; `d/long.ts` is a File: header
    // (a cited path with no line). The bare range borrows the nearer header, not
    // the earlier ranged citation of the other file.
    const cits = extract('`d/short.ts:1-3` then `d/long.ts` gains `:59-83`');
    const bare = cits.find((c) => c.bare)!;
    expect(bare.path).toBe('d/long.ts');
    expect(bare.start).toBe(59);
    expect(bare.end).toBe(83);
  });

  it('does not treat a `path:line` citation as a File: header (retro P4)', () => {
    // A `foo.test.ts:1-3` citation must not backtrack to a truncated `foo.test`
    // File: header; the bare range still borrows the full path.
    const cits = extract('`d/foo.test.ts:1-3` and `:7`');
    expect(cits.filter((c) => !c.bare).map((c) => c.path)).toEqual(['d/foo.test.ts']);
    expect(cits.find((c) => c.bare)!.path).toBe('d/foo.test.ts');
  });

  it('leaves a bare range with no earlier path in its block unresolved', () => {
    const bare = extract('a lonely `:5` here').find((c) => c.bare)!;
    expect(bare.path).toBe('');
    expect(bare.start).toBe(5);
  });

  it('does not borrow across a block boundary', () => {
    const bare = extract('`src/a.ts:1`\n\n`:9`').find((c) => c.bare)!;
    expect(bare.path).toBe('');
  });
});

// --- identifierTokens (the two 2.6 examples) --------------------------------

describe('identifierTokens', () => {
  it('takes the last dot-segment of a qualified name', () => {
    expect(identifierTokens('call `PathUtils.getWorkflowRoot` now')).toEqual(['getWorkflowRoot']);
  });

  it('rejects a quoted literal, a path, a citation and a file name', () => {
    expect(identifierTokens("the `'gate'` action")).toEqual([]);
    expect(identifierTokens('at `src/a.ts` and `real.ts:1` and `notes.md`')).toEqual([]);
  });

  it('strips a trailing call and de-duplicates', () => {
    expect(identifierTokens('`selectRoots()` then `selectRoots`')).toEqual(['selectRoots']);
  });
});

// --- checkCitations (temp dir, real fs) -------------------------------------

describe('checkCitations', () => {
  let root: string;
  let baseA: string;
  let baseB: string;
  let baseC: string;

  const rulesOn = (fs: LintFinding[], rule: string): LintFinding[] => fs.filter((f) => f.rule === rule);

  beforeEach(async () => {
    root = await fsp.mkdtemp(join(tmpdir(), 'lint-citations-'));
    baseA = join(root, 'a');
    baseB = join(root, 'b');
    baseC = join(root, 'c');
    for (const d of [baseA, baseB, baseC]) await fsp.mkdir(d, { recursive: true });
    readFileSpy.mockClear();
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('resolves first hit across the three bases in order', async () => {
    // Absent in baseA, five lines in baseB, one line in baseC: a correct
    // first-hit resolver picks baseB and finds line 3 in range. A directory
    // prefix is required now that a bare filename is rejected (retro P2).
    await fsp.mkdir(join(baseB, 'd'), { recursive: true });
    await fsp.mkdir(join(baseC, 'd'), { recursive: true });
    await fsp.writeFile(join(baseB, 'd', 'dup.ts'), 'l1\nl2\nl3\nl4\nl5\n');
    await fsp.writeFile(join(baseC, 'd', 'dup.ts'), 'only\n');
    const findings = await checkCitations(split('see `d/dup.ts:3`'), [baseA, baseB, baseC]);
    expect(findings).toHaveLength(0);
  });

  it('rejects a filename cited with no directory prefix, even if it exists (retro P2)', async () => {
    // Present under baseA, yet still rejected: the bare-filename rule is strict
    // and never reads the tree, so a lucky match cannot mask a missing dir.
    await fsp.writeFile(join(baseA, 'accounting.query.ts'), 'a\nb\nc\n');
    const findings = await checkCitations(split('see `accounting.query.ts:2`'), [baseA]);
    const path = rulesOn(findings, 'citation-path');
    expect(path).toHaveLength(1);
    expect(path[0].severity).toBe('error');
    expect(path[0].message).toContain('no directory prefix');
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('reports citation-path and never reads a `..` or absolute path', async () => {
    const findings = await checkCitations(split('bad `../escape.ts:1` and `/etc/abs.ts:1`'), [baseA]);
    expect(rulesOn(findings, 'citation-path')).toHaveLength(2);
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('reports citation-path when a path resolves under no base', async () => {
    const findings = await checkCitations(split('gone `src/missing.ts:1`'), [baseA]);
    expect(rulesOn(findings, 'citation-path')).toHaveLength(1);
    expect(findings[0].severity).toBe('error');
  });

  it('reports citation-range on 0, A > B and past EOF', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'small.ts'), 'one\ntwo\n'); // two lines
    const doc = ['`d/small.ts:3`', '`d/small.ts:0`', '`d/small.ts:2-1`', '`d/small.ts:1-2`'].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const range = rulesOn(findings, 'citation-range');
    expect(range.map((f) => f.line).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(range.every((f) => f.severity === 'error')).toBe(true);
  });

  it('a bare range binds to a File: header so it stays in bounds (retro P4)', async () => {
    // `:59-83` is out of bounds for short.ts (3 lines) but in bounds for the
    // File: header d/long.ts (90 lines); before the fix it bound to the earlier
    // ranged short.ts citation and fired a spurious citation-range error.
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'short.ts'), 'a\nb\nc\n');
    await fsp.writeFile(join(baseA, 'd', 'long.ts'), Array.from({ length: 90 }, (_, i) => `l${i + 1}`).join('\n') + '\n');
    const doc = '`d/short.ts:1-3` stays; `d/long.ts` gains `:59-83`';
    const findings = await checkCitations(split(doc), [baseA]);
    expect(rulesOn(findings, 'citation-range')).toHaveLength(0);
  });

  it('reports citation-unchecked for a directory and for non-UTF-8 bytes', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.mkdir(join(baseA, 'd', 'sub.ts'));
    await fsp.writeFile(join(baseA, 'd', 'bad.ts'), Buffer.from([0xff, 0xfe]));
    const findings = await checkCitations(split('`d/sub.ts:1`\n`d/bad.ts:1`'), [baseA]);
    const unchecked = rulesOn(findings, 'citation-unchecked');
    expect(unchecked).toHaveLength(2);
    expect(unchecked.every((f) => f.severity === 'info')).toBe(true);
  });

  it('reports citation-bare only when the block has no earlier path', async () => {
    await fsp.writeFile(join(baseA, 'a.ts'), 'x\ny\nz\n');
    // First block borrows the path (no citation-bare); second block has none.
    const doc = ['`a.ts:1` and `:2`', '', 'lonely `:3`'].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const bare = rulesOn(findings, 'citation-bare');
    expect(bare).toHaveLength(1);
    expect(bare[0].line).toBe(3);
    expect(bare[0].severity).toBe('info');
  });

  it('flags an identifier absent from its cited range, passes one present', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'real.ts'), 'function getWorkflowRoot() {}\nother stuff here\nconst missingId = 1;\n');
    const doc = [
      '`PathUtils.getWorkflowRoot` lives at `d/real.ts:1`',
      '',
      '`missingId` is at `d/real.ts:2`',
    ].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const ident = rulesOn(findings, 'citation-identifier');
    expect(ident).toHaveLength(1);
    expect(ident[0].line).toBe(3);
    expect(ident[0].severity).toBe('warning');
    expect(ident[0].message).toContain('missingId');
  });

  it('does not flag an identifier that no cited file holds', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'real.ts'), 'function known() {}\nconst elsewhere = 1;\n');
    // `toBeBuilt` is a name the document introduces: no cited file holds it.
    // `elsewhere` is in the cited file but outside the cited line: a wrong range.
    const doc = '`known` gains a `toBeBuilt` field next to `elsewhere` at `d/real.ts:1`';
    const findings = await checkCitations(split(doc), [baseA]);
    const flagged = rulesOn(findings, 'citation-identifier').map((f) => f.message);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toContain('elsewhere');
  });

  it('skips the identifier check when the block’s citations all failed (D4)', async () => {
    const findings = await checkCitations(split('`someIdent` at `nope.ts:1`'), [baseA]);
    expect(rulesOn(findings, 'citation-identifier')).toHaveLength(0);
    expect(rulesOn(findings, 'citation-path')).toHaveLength(1);
  });

  it('skips the identifier check on _Leverage and _Prompt lines but not plain lines (retro F5)', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'real.ts'), 'function known() {}\nconst plainMissing = 1;\n');
    // The block resolves d/real.ts:1, so the identifier check runs. Backticked
    // tokens on the _Leverage and _Prompt lines name to-be-built symbols and are
    // skipped; a token on a plain line is still flagged.
    const doc = [
      '`known` lives at `d/real.ts:1`',
      '_Leverage: the `buildFutureThing` helper_',
      '_Prompt: Task: call `anotherFutureSymbol` | Restrictions: none | Success: ok_',
      '`plainMissing` is also named here',
    ].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const flagged = rulesOn(findings, 'citation-identifier').map((f) => f.message);
    expect(flagged.some((m) => m.includes('buildFutureThing'))).toBe(false);
    expect(flagged.some((m) => m.includes('anotherFutureSymbol'))).toBe(false);
    expect(flagged.some((m) => m.includes('plainMissing'))).toBe(true);
  });

  it('skips the identifier check on the template’s indented sub-bullet _Prompt/_Leverage lines (retro F9)', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'real.ts'), 'function known() {}\nconst plainMissing = 1;\n');
    // tasks.md writes _Prompt/_Leverage as indented sub-bullets (`  - _Prompt:`).
    // Each list item is its own block, so the sub-bullet must carry its own
    // resolved citation for the identifier check to run on it. The _Leverage and
    // _Prompt sub-bullets name to-be-built symbols and must be skipped; the plain
    // Detail sub-bullet (a control that also resolves d/real.ts:1) is still
    // flagged, proving the check runs on indented sub-bullet blocks.
    const doc = [
      '- [ ] 1. Build the widget',
      '  - _Leverage: the `buildFutureThing` helper per `d/real.ts:1`_',
      '  - _Prompt: Task: call `anotherFutureSymbol` at `d/real.ts:1` | ok_',
      '  - Detail: `plainMissing` referenced at `d/real.ts:1`',
    ].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const flagged = rulesOn(findings, 'citation-identifier').map((f) => f.message);
    expect(flagged.some((m) => m.includes('buildFutureThing'))).toBe(false);
    expect(flagged.some((m) => m.includes('anotherFutureSymbol'))).toBe(false);
    expect(flagged.some((m) => m.includes('plainMissing'))).toBe(true);
  });

  it('treats a repo-root lockfile as a valid citation path (retro F5)', async () => {
    await fsp.writeFile(join(baseA, 'package-lock.json'), 'l1\nl2\nl3\n');
    await fsp.writeFile(join(baseA, 'pnpm-lock.yaml'), 'x\ny\nz\n');
    const doc = ['pinned at `package-lock.json:2`', '', 'and `pnpm-lock.yaml:3`'].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    expect(rulesOn(findings, 'citation-path')).toHaveLength(0);
    expect(findings).toHaveLength(0);
  });

  it('skips citation scanning in Revision History and decision-log sections (retro P4)', async () => {
    const doc = [
      '## Revision History',
      '',
      '- **v2** (2026-09-21) — fixed `src/ghost.ts:1` per F4',
      '',
      '## Decisions taken in this document',
      '',
      '- D1: kept `src/phantom.ts:9` as the boundary',
      '',
      '## Notes',
      '',
      'a real one at `src/outside.ts:1`',
    ].join('\n');
    const findings = await checkCitations(split(doc), [baseA]);
    const path = rulesOn(findings, 'citation-path');
    // Only the citation in the ordinary `## Notes` section is scanned.
    expect(path).toHaveLength(1);
    expect(path[0].message).toContain('src/outside.ts');
  });

  it('reads each cited file at most once per call (requirement 2.7)', async () => {
    await fsp.mkdir(join(baseA, 'd'), { recursive: true });
    await fsp.writeFile(join(baseA, 'd', 'once.ts'), 'a\nb\nc\n');
    await checkCitations(split('`d/once.ts:1` and `d/once.ts:2` and `d/once.ts:3`'), [baseA]);
    const onceReads = readFileSpy.mock.calls.filter((c) => String(c[0]).endsWith('once.ts')).length;
    expect(onceReads).toBe(1);
  });
});

describe('fixBareCitationPaths', () => {
  const tree: Record<string, string> = {
    'src/core/typecheck.ts': 'export function runTypecheck() {}\n',
    'src/a/position.ts': 'export const openLeg = 1;\n',
    'src/b/position.ts': 'export const closeLeg = 1;\n',
    'docs/design.md': 'runTypecheck is described here\n',
    'package.json': '{ "name": "runTypecheck" }\n',
  };
  const files = Object.keys(tree);
  const read = (path: string): string | null => tree[path] ?? null;

  it('prefixes a filename when its one candidate holds an identifier of the block', () => {
    const fix = fixBareCitationPaths('`runTypecheck` is at `typecheck.ts:1` and typecheck.ts:1-1', files, read);
    expect(fix.fixed).toBe(2);
    expect(fix.content).toBe('`runTypecheck` is at `src/core/typecheck.ts:1` and src/core/typecheck.ts:1-1');
  });

  it('leaves a citation whose block names no identifier the candidate holds', () => {
    // The one tracked `typecheck.ts` may not be the file the text means (a new
    // file, or one in another root), so without evidence nothing is rewritten.
    for (const doc of ['see `typecheck.ts:1`', '`somethingElse` is at `typecheck.ts:1`']) {
      expect(fixBareCitationPaths(doc, files, read)).toEqual({ content: doc, fixed: 0 });
    }
  });

  it('settles a filename several files carry by the identifier, not by another citation', () => {
    const doc = '`src/b/position.ts:1` aside, `openLeg` is at `position.ts:1`';
    const fix = fixBareCitationPaths(doc, files, read);
    expect(fix.fixed).toBe(1);
    expect(fix.content).toBe('`src/b/position.ts:1` aside, `openLeg` is at `src/a/position.ts:1`');
  });

  it('leaves a filename when several candidates, or none, hold the identifier', () => {
    const both: Record<string, string> = { ...tree, 'src/b/position.ts': 'export const openLeg = 2;\n' };
    const doc = '`openLeg` is at `position.ts:1` and `absent.ts:1`';
    expect(fixBareCitationPaths(doc, files, (p) => both[p] ?? null)).toEqual({ content: doc, fixed: 0 });
  });

  it('leaves a root file, an excluded filename and an unreadable candidate', () => {
    const root = '`runTypecheck` is at `package.json:1`';
    expect(fixBareCitationPaths(root, files, read)).toEqual({ content: root, fixed: 0 });
    const excluded = '`runTypecheck` is at `design.md:1`';
    expect(fixBareCitationPaths(excluded, files, read, new Set(['design.md']))).toEqual({ content: excluded, fixed: 0 });
    const unreadable = '`runTypecheck` is at `typecheck.ts:1`';
    expect(fixBareCitationPaths(unreadable, files, () => null)).toEqual({ content: unreadable, fixed: 0 });
  });

  it('does not touch fenced lines or the Revision History section', () => {
    const doc = ['```', '`runTypecheck` typecheck.ts:1', '```', '## Revision History', '- `runTypecheck` typecheck.ts:1'].join('\n');
    expect(fixBareCitationPaths(doc, files, read)).toEqual({ content: doc, fixed: 0 });
  });

  it('keeps CRLF line ends and a missing final newline', () => {
    const fix = fixBareCitationPaths('intro\r\n\r\n`runTypecheck` at `typecheck.ts:1`\r\nend', files, read);
    expect(fix.content).toBe('intro\r\n\r\n`runTypecheck` at `src/core/typecheck.ts:1`\r\nend');
  });
});
