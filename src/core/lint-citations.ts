/**
 * Citation checks (design Component 4, requirements 1.9, 2.1-2.7, NFR Security).
 * Every `path:line` and `path:a-b` in a document is verified against the real
 * tree before a reviewer reads it: the path resolves under the code root, the
 * spec store or the spec directory (first hit wins), the range sits inside the
 * file, and every backticked identifier in a block that holds a resolved
 * citation appears in one of its cited ranges.
 *
 * Reads go only through `PathUtils.safeJoin` (`src/core/path-utils.ts:183-206`);
 * a path with `..` or a leading `/` is a `citation-path` error and is never read
 * (requirement 1.9). Each distinct file is read at most once per call (2.7) via a
 * per-call `Map`. No child process; `core` never imports `tools`.
 */
import { readFile, stat } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { PathUtils } from './path-utils.js';
import { fencedLines, blocks, type Block } from './lint-markdown.js';
import type { LintFinding } from './lint-types.js';

// --- Regexes ----------------------------------------------------------------

/**
 * A path citation: `[\w.-]` segments joined by `/`, the last ending in `.` plus
 * one to six letters, then `:N` or `:A-B`, inside or outside backticks
 * (requirement 2.1). The lookbehind rejects a token after `\w`, `.`, `/` or `-`,
 * so `localhost:3000`, `v1.2:3` and `https://x.com:443` do not match (the last
 * because the `x.com` token follows a `/`); a leading `/` (an absolute path) is
 * allowed to match so it can be flagged `citation-path` (requirement 1.9).
 */
export const CITATION_RE = /(?<![\w./-])(\/?(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z]{1,6}):(\d+)(?:-(\d+))?(?![\w-])/g;

/** A bare backticked range `` `:N` `` or `` `:A-B` `` with no path (requirement 2.2). */
export const BARE_RANGE_RE = /`:(\d+)(?:-(\d+))?`/g;

/**
 * A cited file path with no line suffix — a `File:` header (retro P4). At least
 * one `/`-joined directory segment then `name.ext`, and NOT followed by `:`
 * (which would make it a `path:line` citation `CITATION_RE` already owns). A
 * bare range binds to the nearest File: header or `path:line` citation to its
 * left in the block, whichever is nearer, so a range meant for a file named
 * without a line no longer attaches to an earlier ranged citation of a different
 * file (the dense multi-file Testing Strategy block that fired 11 spurious
 * `citation-range` errors). The lookahead forbids `:` (a `path:line` citation),
 * `/` (a deeper path) and `.` — the last so a `foo.test.ts:1` citation cannot
 * backtrack to a truncated `foo.test` match.
 */
export const FILE_HEADER_RE = /(?<![\w./-])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,6})(?![\w:/.-])/g;

/** A backticked span, an identifier candidate (requirement 2.6). */
const BACKTICK_SPAN_RE = /`([^`]+)`/g;

/** An ATX heading, capturing its `#`s (the level) and its text (retro P4). */
const HEADING_LEVEL_RE = /^(#{1,6})\s+(.*)$/;

/**
 * Headings (their text after the `#`s, lowercased) whose sections hold
 * meta-commentary — Revision History and decision-log bullets — not real
 * citations. `checkCitations` skips scanning inside these sections (retro P4).
 */
const META_SECTION_HEADINGS = new Set([
  'revision history',
  'decisions taken in this document',
  'decision log',
]);

/** The identifier segment 2.6 keeps: a letter/`_`/`$` start, then two or more word chars. */
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/;

/**
 * A tasks.md `_Leverage:` or `_Prompt:` line, in either the flush form or the
 * template's indented sub-bullet form (`  - _Prompt:`). Both name symbols,
 * options and library/SQL API tokens the task will build — identifiers that do
 * not yet exist in any cited range — so the identifier check (2.5) skips them,
 * which removes a false-positive `citation-identifier` warning class (retro
 * F5/F9).
 */
const LEVERAGE_PROMPT_RE = /^\s*(?:[-*]\s+)?_(?:Leverage|Prompt):/;

/**
 * Lockfiles that live at a repo root and are therefore cited without a directory
 * prefix. A bare filename is normally rejected (retro P2), but these resolve
 * against the code root like any real path, so they are exempt from that
 * rejection and linted as an ordinary citation (retro F5).
 */
const REPO_ROOT_LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
]);

// --- Exported shape ---------------------------------------------------------

/**
 * A `path:line`/`path:a-b` citation, or a bare backticked range resolved against
 * an earlier path (design.md Data Models "Scanning types"). `line` and `column`
 * are the 1-based position of the token in the document (the finding line);
 * `start` and `end` are the cited line range (`start === end` for a single
 * line). `path` is `''` for a bare range with no earlier File: (a `path:line`
 * citation or a File: header) in its block; `block` is the block the token sits
 * in, for the identifier check.
 */
export interface Citation {
  path: string;
  line: number;
  column: number;
  start: number;
  end: number;
  bare: boolean;
  block: Block;
}

// --- Scanners ---------------------------------------------------------------

/**
 * Collect every citation token on the unfenced lines (requirement 2.1; inline
 * code spans are scanned, triple-backtick fences are not). A bare backticked
 * range resolves against the block's nearest File: to its left — either a
 * `path:line` citation or a `File:` header (a cited path with no line, retro
 * P4) — in document order; with no such file its `path` is `''` and
 * `checkCitations` reports `citation-bare` (requirement 2.2). Blocks come from
 * `blocks()`, so a bare range borrows only within its own block.
 */
export function extractCitations(lines: string[], fenced: boolean[], blockList: Block[]): Citation[] {
  const lineToBlock = new Map<number, Block>();
  for (const b of blockList) {
    for (let ln = b.start; ln <= b.end; ln++) lineToBlock.set(ln, b);
  }

  const citations: Citation[] = [];
  let currentBlock: Block | null = null;
  let currentFile: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const docLine = i + 1;
    const block = lineToBlock.get(docLine) ?? { start: docLine, end: docLine };
    if (block !== currentBlock) {
      currentBlock = block;
      currentFile = null; // "earlier" is scoped to the block (requirement 2.2)
    }

    // Gather path citations, File: headers and bare ranges on this line, then
    // process them in column order so a bare range borrows the file named
    // nearest to its left, whether by a `path:line` citation or a File: header.
    type Hit =
      | { column: number; kind: 'cite'; path: string; start: number; end: number }
      | { column: number; kind: 'file'; path: string }
      | { column: number; kind: 'bare'; start: number; end: number };
    const hits: Hit[] = [];
    for (const m of lines[i].matchAll(CITATION_RE)) {
      const a = Number(m[2]);
      const b = m[3] !== undefined ? Number(m[3]) : a;
      hits.push({ column: (m.index ?? 0) + 1, kind: 'cite', path: m[1], start: a, end: b });
    }
    for (const m of lines[i].matchAll(FILE_HEADER_RE)) {
      hits.push({ column: (m.index ?? 0) + 1, kind: 'file', path: m[1] });
    }
    for (const m of lines[i].matchAll(BARE_RANGE_RE)) {
      const a = Number(m[1]);
      const b = m[2] !== undefined ? Number(m[2]) : a;
      hits.push({ column: (m.index ?? 0) + 1, kind: 'bare', start: a, end: b });
    }
    hits.sort((x, y) => x.column - y.column);

    for (const h of hits) {
      if (h.kind === 'cite') {
        currentFile = h.path;
        citations.push({
          path: h.path, line: docLine, column: h.column,
          start: h.start, end: h.end, bare: false, block,
        });
      } else if (h.kind === 'file') {
        currentFile = h.path; // a File: header sets the file for later bare ranges (retro P4)
      } else {
        citations.push({
          path: currentFile ?? '', line: docLine, column: h.column,
          start: h.start, end: h.end, bare: true, block,
        });
      }
    }
  }
  return citations;
}

/**
 * The identifier tokens in a stretch of text (requirement 2.6, design
 * Component 4). For every backticked span: reject one with whitespace, `/` or
 * `:` (a path or citation), or a leading `-`, `'`, `"`, `{`, `[` or `<`; strip a
 * trailing `(...)`; reject a file name (ends in `.` plus one to four lowercase
 * letters); take the last `.`-segment; keep it when it matches
 * `^[A-Za-z_$][A-Za-z0-9_$]{2,}$`. So `` `PathUtils.getWorkflowRoot` `` yields
 * `getWorkflowRoot` and `` `'gate'` `` yields nothing. Duplicates drop out.
 */
export function identifierTokens(text: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(BACKTICK_SPAN_RE)) {
    const span = m[1];
    if (/[\s/:]/.test(span)) continue;            // whitespace, `/` or `:`
    if (/^[-'"{[<]/.test(span)) continue;         // a leading char 2.6 excludes
    const stripped = span.replace(/\([^)]*\)$/, ''); // drop a trailing `(...)`
    if (/\.[a-z]{1,4}$/.test(stripped)) continue; // a file name
    const segment = stripped.split('.').pop() ?? '';
    if (!IDENTIFIER_RE.test(segment)) continue;
    if (!seen.has(segment)) {
      seen.add(segment);
      result.push(segment);
    }
  }
  return result;
}

/**
 * Mask every line inside a Revision History or decision-log section — the
 * heading line through the line before the next heading of the same or a
 * shallower level (retro P4). Those bullets cite findings by id and prose, not
 * `path:line` citations, so scanning them flags every backticked path or
 * identifier. The skip is scoped to these sections; the rest of the document is
 * linted normally. Fenced lines are ignored here; the caller already masks them.
 */
export function metaSectionLines(lines: string[], fenced: boolean[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let sectionLevel = 0; // 0 when not inside a meta section
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const m = lines[i].match(HEADING_LEVEL_RE);
    if (m) {
      const level = m[1].length;
      const title = m[2].trim().toLowerCase();
      if (META_SECTION_HEADINGS.has(title)) {
        sectionLevel = level;
        mask[i] = true;
        continue;
      }
      if (sectionLevel > 0 && level <= sectionLevel) {
        sectionLevel = 0; // this heading closes the meta section; do not mask it
      }
    }
    if (sectionLevel > 0) mask[i] = true;
  }
  return mask;
}

// --- Resolution -------------------------------------------------------------

type Resolved =
  | { kind: 'path' }                       // absent under every base, or `..`/leading `/`
  | { kind: 'unchecked' }                  // a directory, an unreadable file, or non-UTF-8
  | { kind: 'lines'; lines: string[] };    // a readable UTF-8 file, split on `\n`

/**
 * Resolve a cited path once and cache the result (requirement 2.7): a `..` or
 * leading-`/` path is `citation-path` with no read (1.9); otherwise
 * `PathUtils.safeJoin` and `stat` per base in order, the first existing base
 * wins (2.3); a directory, an unreadable file or non-UTF-8 bytes is
 * `citation-unchecked`; a readable UTF-8 file is split on `\n` with a trailing
 * empty element dropped. Only that base's file is read, at most once.
 */
async function resolvePathOnce(rawPath: string, bases: string[], cache: Map<string, Resolved>): Promise<Resolved> {
  const hit = cache.get(rawPath);
  if (hit) return hit;

  let entry: Resolved = { kind: 'path' };
  if (!(rawPath.includes('..') || rawPath.startsWith('/'))) {
    for (const base of bases) {
      let candidate: string;
      try {
        candidate = PathUtils.safeJoin(base, rawPath);
      } catch {
        continue; // safeJoin refused this base
      }
      let stats;
      try {
        stats = await stat(candidate);
      } catch {
        continue; // not under this base; try the next
      }
      // First existing base wins (2.3), whether readable, a directory or not.
      if (stats.isDirectory()) {
        entry = { kind: 'unchecked' };
      } else {
        try {
          const buffer = await readFile(candidate);
          if (!isUtf8(buffer)) {
            entry = { kind: 'unchecked' };
          } else {
            const parts = buffer.toString('utf-8').split('\n');
            if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
            entry = { kind: 'lines', lines: parts };
          }
        } catch {
          entry = { kind: 'unchecked' };
        }
      }
      break;
    }
  }

  cache.set(rawPath, entry);
  return entry;
}

// --- The check --------------------------------------------------------------

/**
 * Verify every citation in a document (requirements 2.1-2.7, design Component 4).
 * `bases` are tried in order, first hit wins — from the handler: the code root,
 * the `.spec-workflow` spec-store root, the spec-store repo and the spec
 * directory. A filename with no directory prefix is rejected before any base is
 * tried (retro P2). Returns findings with `file` unset; `finishLint` sets it to
 * `<phase>.md`.
 *
 * `suppressIdentifiers` holds citation-identifier tokens the caller already
 * reported on a prior version that was rejected; a warning for such a token is
 * skipped so an unchanged, already-seen token is not re-flagged (retro P10).
 */
export async function checkCitations(
  lines: string[],
  bases: string[],
  suppressIdentifiers?: ReadonlySet<string>,
): Promise<LintFinding[]> {
  const fenced = fencedLines(lines);
  // Skip Revision History and decision-log sections: their bullets are
  // meta-commentary, not real citations (retro P4). Masking those lines like a
  // fence keeps them out of both the block split and the token scan.
  const meta = metaSectionLines(lines, fenced);
  const scanMask = fenced.map((f, i) => f || meta[i]);
  const blockList = blocks(lines, scanMask);
  const citations = extractCitations(lines, scanMask, blockList);

  const findings: LintFinding[] = [];
  const cache = new Map<string, Resolved>();            // one read per distinct path (2.7)
  const inRangeByBlock = new Map<Block, Citation[]>();  // for the identifier check (D4)

  for (const cit of citations) {
    if (cit.bare && cit.path === '') {
      findings.push({
        file: '', line: cit.line, rule: 'citation-bare', severity: 'info',
        message: `Bare range ${rangeLabel(cit)} has no earlier path citation in its block`,
      });
      continue;
    }

    // A filename cited with no directory prefix is rejected outright (retro P2):
    // resolving against more than one base could let a bare `accounting.query.ts`
    // match by luck and mask a citation that is missing its directory. Kept
    // strict — no read is attempted — so the error never depends on the tree. A
    // repo-root lockfile is exempt: it legitimately has no directory prefix and
    // resolves against the code root like any real path (retro F5).
    if (!cit.path.includes('/') && !REPO_ROOT_LOCKFILES.has(cit.path)) {
      findings.push({
        file: '', line: cit.line, rule: 'citation-path', severity: 'error',
        message: bareFilenameMessage(cit.path),
      });
      continue;
    }

    const resolved = await resolvePathOnce(cit.path, bases, cache);
    if (resolved.kind === 'path') {
      findings.push({
        file: '', line: cit.line, rule: 'citation-path', severity: 'error',
        message: pathMessage(cit.path),
      });
    } else if (resolved.kind === 'unchecked') {
      findings.push({
        file: '', line: cit.line, rule: 'citation-unchecked', severity: 'info',
        message: `Cited path is not checkable (a directory, unreadable, or not UTF-8): ${cit.path}`,
      });
    } else {
      const count = resolved.lines.length;
      if (cit.start === 0 || cit.end === 0 || cit.start > cit.end || cit.end > count) {
        findings.push({
          file: '', line: cit.line, rule: 'citation-range', severity: 'error',
          message: `Cited range ${citeLabel(cit)} is out of bounds (${cit.path} has ${count} lines)`,
        });
      } else {
        const list = inRangeByBlock.get(cit.block) ?? [];
        list.push(cit);
        inRangeByBlock.set(cit.block, list);
      }
    }
  }

  // Identifier check: only a block with at least one in-range resolved citation
  // (design D4); each identifier that a cited file holds, but not inside the
  // cited ranges, is a `citation-identifier` warning on the block's first line
  // (requirement 2.5).
  for (const [block, inRange] of inRangeByBlock) {
    // Skip `_Leverage:`/`_Prompt:` lines: their backticked tokens name
    // to-be-built symbols or library/SQL API tokens, not citations (retro F5).
    const blockText = lines
      .slice(block.start - 1, block.end)
      .filter((l) => !LEVERAGE_PROMPT_RE.test(l))
      .join('\n');
    const tokens = identifierTokens(blockText);
    if (tokens.length === 0) continue;

    const citedParts: string[] = [];
    const fileParts: string[] = [];
    for (const c of inRange) {
      const r = cache.get(c.path);
      if (r && r.kind === 'lines') {
        citedParts.push(r.lines.slice(c.start - 1, c.end).join('\n'));
        fileParts.push(r.lines.join('\n'));
      }
    }
    const citedText = citedParts.join('\n');
    const fileText = fileParts.join('\n');
    const checked = inRange.map(citeLabel).join(', ');

    for (const token of tokens) {
      if (!citedText.includes(token)) {
        // A token absent from every cited file is a name the document
        // introduces or a symbol that lives elsewhere, not a wrong range: only
        // a token the cited file holds outside the cited lines is flagged.
        if (!fileText.includes(token)) continue;
        // Skip a token already flagged on a rejected prior version (retro P10).
        if (suppressIdentifiers?.has(token)) continue;
        findings.push({
          file: '', line: block.start, rule: 'citation-identifier', severity: 'warning',
          message: `Identifier '${token}' is absent from the cited ranges (${checked})`,
        });
      }
    }
  }

  return findings;
}

// --- Mechanical fix ---------------------------------------------------------

/**
 * Give a bare-filename citation its directory prefix when the tree proves which
 * file it means. The candidates are the files in `repoFiles` (paths from the
 * code root) with that filename. A candidate has evidence when its content
 * holds an identifier that the citation's block names. The citation is
 * rewritten only when exactly one candidate has evidence; any other citation is
 * left for the lint to report, so a model step decides it.
 *
 * `read` returns a candidate's content, or `null` when it cannot be read.
 * `exclude` holds filenames that are never rewritten (the files of the spec
 * directory, which a bare filename can also mean). Fenced lines and the
 * Revision History and decision-log sections are not touched, the same lines
 * `checkCitations` does not scan.
 */
export function fixBareCitationPaths(
  content: string,
  repoFiles: string[],
  read: (path: string) => string | null,
  exclude?: ReadonlySet<string>,
): { content: string; fixed: number } {
  const byName = new Map<string, string[]>();
  for (const file of repoFiles) {
    if (!file.includes('/')) continue; // a root file has no prefix to gain
    const name = file.slice(file.lastIndexOf('/') + 1);
    const list = byName.get(name) ?? [];
    list.push(file);
    byName.set(name, list);
  }

  const lines = content.split('\n');
  const fenced = fencedLines(lines);
  const meta = metaSectionLines(lines, fenced);
  const scanMask = fenced.map((f, i) => f || meta[i]);
  const tokensByLine = new Map<number, string[]>();
  for (const block of blocks(lines, scanMask)) {
    const tokens = identifierTokens(lines.slice(block.start - 1, block.end).join('\n'));
    for (let ln = block.start; ln <= block.end; ln++) tokensByLine.set(ln, tokens);
  }

  const contents = new Map<string, string | null>();
  const hasEvidence = (file: string, tokens: string[]): boolean => {
    if (!contents.has(file)) contents.set(file, read(file));
    const text = contents.get(file);
    return text != null && tokens.some((t) => text.includes(t));
  };

  let fixed = 0;
  for (let i = 0; i < lines.length; i++) {
    if (scanMask[i]) continue;
    const tokens = tokensByLine.get(i + 1) ?? [];
    if (tokens.length === 0) continue;
    lines[i] = lines[i].replace(CITATION_RE, (match: string, path: string) => {
      if (path.includes('/') || exclude?.has(path)) return match;
      const proven = (byName.get(path) ?? []).filter((file) => hasEvidence(file, tokens));
      if (proven.length !== 1) return match;
      fixed += 1;
      return proven[0] + match.slice(path.length);
    });
  }
  return { content: fixed > 0 ? lines.join('\n') : content, fixed };
}

// --- Message helpers --------------------------------------------------------

/** A bare range as it was written, `` `:N` `` or `` `:A-B` ``. */
function rangeLabel(c: Citation): string {
  return c.end !== c.start ? `\`:${c.start}-${c.end}\`` : `\`:${c.start}\``;
}

/** A citation as `path:N` or `path:A-B`. */
function citeLabel(c: Citation): string {
  return c.end !== c.start ? `${c.path}:${c.start}-${c.end}` : `${c.path}:${c.start}`;
}

/** The `citation-path` message: distinguish a refused path from one found under no base. */
function pathMessage(p: string): string {
  return p.includes('..') || p.startsWith('/')
    ? `Cited path is absolute or contains '..' and is not read: ${p}`
    : `Cited path resolves under no base (code root, spec store, spec dir): ${p}`;
}

/** The `citation-path` message for a filename cited with no directory prefix (retro P2). */
function bareFilenameMessage(p: string): string {
  return `Cited path \`${p}\` has no directory prefix; cite it by its path from the code root or spec store (for example \`dir/${p}\`)`;
}
