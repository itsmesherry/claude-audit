// ─────────────────────────────────────────────
//  claude-audit — Agent Tools (read-only, sandboxed)
// ─────────────────────────────────────────────
//
// Narrow, purpose-built tools Claude can call during an agentic audit.
// Every tool is:
//   • Read-only (no mutation of user's filesystem)
//   • Path-sandboxed to the project root (no traversal, no absolute escape)
//   • Size-capped (refuses to dump gigantic files)
//   • Error-as-result (never throws; returns { isError, content })
//
// The safety is architectural: the executor literally has no code path that
// writes, spawns shells, or performs network I/O. An allowlist policy is
// not relied upon — capabilities are just not wired in.

import type Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import path from 'path';
import fg from 'fast-glob';
import { Worker } from 'node:worker_threads';
import type { ProjectInfo, Finding } from '../../core/types';
import { maskSnippet } from '../static/secrets';

// ── Configuration ────────────────────────────────
const MAX_RESULT_BYTES = 16 * 1024;      // 16 KB per tool result (keeps ctx lean)
const MAX_FILE_READ_BYTES = 200 * 1024;  // 200 KB per read_file invocation
const MAX_SEARCH_MATCHES = 100;          // prevent noisy result blobs
const MAX_LIST_FILES = 500;              // list_files output cap
const MAX_SEARCH_REGEX_CHARS = 1000;
const REGEX_SEARCH_TIMEOUT_MS = 500;
const SEARCH_DEADLINE_MS = 5000;          // whole search_code call; checked between files
const REGEX_SEARCH_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const regex = new RegExp(workerData.pattern, workerData.flags);
parentPort.on('message', ({ lines, maxMatches }) => {
  const indexes = [];
  for (let i = 0; i < lines.length; i += 1) {
    regex.lastIndex = 0;
    if (regex.test(lines[i])) {
      indexes.push(i);
      if (indexes.length >= maxMatches) break;
    }
  }
  parentPort.postMessage(indexes);
});
`;

// ── Shared types ─────────────────────────────────
export interface ToolExecutionResult {
  isError: boolean;
  content: string;           // what Claude sees (always string — stable shape)
  bytes: number;             // full size before any truncation Claude sees
}

export interface ToolContext {
  projectRoot: string;
  projectInfo: ProjectInfo;
  staticFindings: Finding[];
  /** Relative paths of the scanned files, so the agent can see how much is left. */
  files?: string[];
  /** Called when finalize_audit fires; signals the loop to stop. A returned string rejects the call with that message. */
  onFinalize: (audit: FinalAuditPayload) => string | void;
}

export interface FinalAuditPayload {
  security?: CategoryPayload;
  quality?: CategoryPayload;
  performance?: CategoryPayload;
  architecture?: CategoryPayload;
  testing?: CategoryPayload;
  documentation?: CategoryPayload;
  dependencies?: CategoryPayload;
  /** 1-based #numbers from get_static_findings, judged false positives. */
  dismissed_static?: { ref: number; reason: string }[];
  coverage?: { checked?: string[]; not_checked?: string[] };
}

export interface CategoryPayload {
  score: number;
  summary: string;
  findings: Partial<Finding>[];
}

// ── Path sandboxing ──────────────────────────────
/**
 * Resolve a user-supplied path against the project root and reject anything
 * that would escape the root. Returns the absolute resolved path or null.
 */
export function safeResolve(projectRoot: string, userPath: string): string | null {
  if (typeof userPath !== 'string' || userPath.length === 0) return null;
  // Reject null bytes — classic path-smuggling trick
  if (userPath.includes('\0')) return null;

  const root = path.resolve(projectRoot);
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(root, userPath);

  if (isOutside(root, candidate)) return null;

  // A symlink inside the project must not lead out of it
  try {
    if (isOutside(fs.realpathSync(root), fs.realpathSync(candidate))) return null;
  } catch {
    // The path does not exist; the caller's own stat reports that
  }
  return candidate;
}

// ── Secret files ─────────────────────────────────
// Tool results go to the Anthropic API, so files that exist to hold credentials
// are never read or searched. .env.example and friends hold placeholders and stay readable.
// ponytail: name-based list, extend when a new credential file type turns up
const SENSITIVE_NAME = /^(\.env(\.(?!example$|sample$|template$|dist$)[\w.-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|jks|keystore|ppk|tfvars|tfstate))$/i;
const SENSITIVE_DIR = /(^|[\\/])\.(ssh|aws|gnupg|docker)([\\/]|$)/i;

/** True when the path, or the file a symlink at it leads to, is a credential file. */
export function isSensitivePath(projectRoot: string, userPath: string): boolean {
  const check = (p: string): boolean => SENSITIVE_NAME.test(path.basename(p)) || SENSITIVE_DIR.test(p);
  if (check(path.relative(projectRoot, path.resolve(projectRoot, userPath)))) return true;
  try {
    return check(fs.realpathSync(path.resolve(projectRoot, userPath)));
  } catch {
    return false;
  }
}

function isOutside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

// ── Result helpers ───────────────────────────────
function ok(content: string): ToolExecutionResult {
  const bytes = Buffer.byteLength(content, 'utf-8');
  const truncated = bytes > MAX_RESULT_BYTES
    ? content.slice(0, MAX_RESULT_BYTES) +
      `\n\n[... truncated: result was ${bytes} bytes; please narrow your query]`
    : content;
  return { isError: false, content: truncated, bytes };
}

function err(message: string): ToolExecutionResult {
  return { isError: true, content: `Error: ${message}`, bytes: Buffer.byteLength(message, 'utf-8') };
}

function boundedLimit(value: unknown, fallback: number, maximum: number): number {
  const limit = typeof value === 'number' && Number.isFinite(value)
    ? Math.floor(value)
    : fallback;
  return Math.max(1, Math.min(limit, maximum));
}

function literalMatchesInLines(lines: string[], regex: RegExp, maxMatches: number): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < lines.length && indexes.length < maxMatches; index += 1) {
    regex.lastIndex = 0;
    if (regex.test(lines[index])) indexes.push(index);
  }
  return indexes;
}

function regexMatchesInWorker(worker: Worker, lines: string[], maxMatches: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onMessage = (indexes: number[]) => {
      cleanup();
      resolve(indexes);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number) => {
      cleanup();
      reject(new Error(`Regex worker exited unexpectedly (${code}).`));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Regex search timed out after ${REGEX_SEARCH_TIMEOUT_MS} ms.`));
    }, REGEX_SEARCH_TIMEOUT_MS);

    worker.once('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    try {
      worker.postMessage({ lines, maxMatches });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

// ── Tool: list_files ─────────────────────────────
async function execListFiles(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const pattern = typeof input['pattern'] === 'string' ? input['pattern'] : '**/*';
  const maxResults = boundedLimit(input['max_results'], 100, MAX_LIST_FILES);

  try {
    // A glob may contain "..", so results go through the sandbox too
    const matches = (await fg(pattern, {
      cwd: ctx.projectRoot,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**',
               '**/.next/**', '**/coverage/**', '**/__pycache__/**', '**/.venv/**'],
    })).filter(rel => safeResolve(ctx.projectRoot, rel) !== null && !isSensitivePath(ctx.projectRoot, rel));

    const sliced = matches.slice(0, maxResults);
    const rows = sliced.map(rel => {
      try {
        const stat = fs.statSync(path.join(ctx.projectRoot, rel));
        return `${rel}\t${stat.size}B`;
      } catch {
        return rel;
      }
    });
    const header = `Found ${matches.length} file(s)${matches.length > maxResults ? ` (showing ${maxResults})` : ''}:\n`;
    return ok(header + rows.join('\n'));
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

// ── Tool: read_file ──────────────────────────────
async function execReadFile(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const rawPath = input['path'];
  const startLine = typeof input['start_line'] === 'number' ? input['start_line'] : undefined;
  const endLine = typeof input['end_line'] === 'number' ? input['end_line'] : undefined;

  if (typeof rawPath !== 'string') return err('"path" is required (string).');
  const abs = safeResolve(ctx.projectRoot, rawPath);
  if (!abs) return err(`Path outside project root or invalid: ${rawPath}`);
  if (isSensitivePath(ctx.projectRoot, rawPath)) {
    return err(`${rawPath} is a credential file and is never sent to the model. Report its presence if it matters (e.g. committed to git), not its contents.`);
  }

  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return err(`Not a file: ${rawPath}`);
    if (stat.size > MAX_FILE_READ_BYTES) {
      return err(
        `File is ${stat.size} bytes (limit ${MAX_FILE_READ_BYTES}). ` +
        `Use start_line/end_line to read a slice.`,
      );
    }

    const content = fs.readFileSync(abs, 'utf-8');
    const lines = content.split('\n');
    const total = lines.length;

    const from = startLine && startLine > 0 ? startLine - 1 : 0;
    const to = endLine && endLine > 0 ? Math.min(endLine, total) : total;
    const slice = lines.slice(from, to);

    const numbered = slice
      .map((line, i) => `${String(from + i + 1).padStart(5)}| ${maskSnippet(line)}`)
      .join('\n');

    const header = `File: ${rawPath} (${total} lines${startLine || endLine ? `, showing ${from + 1}-${to}` : ''})\n`;
    return ok(header + numbered);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

// ── Tool: search_code ────────────────────────────
async function execSearchCode(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const rawPattern = input['pattern'];
  const caseSensitive = Boolean(input['case_sensitive']);
  const isRegex = Boolean(input['regex']);
  const filePattern = typeof input['file_pattern'] === 'string' ? input['file_pattern'] : undefined;
  const maxMatches = boundedLimit(input['max_matches'], 50, MAX_SEARCH_MATCHES);

  if (typeof rawPattern !== 'string' || rawPattern.length === 0) {
    return err('"pattern" is required (non-empty string).');
  }
  if (isRegex && rawPattern.length > MAX_SEARCH_REGEX_CHARS) {
    return err(`Regex pattern exceeds the ${MAX_SEARCH_REGEX_CHARS} character limit.`);
  }

  let regex: RegExp;
  const flags = caseSensitive ? 'g' : 'gi';
  try {
    const source = isRegex ? rawPattern : rawPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(source, flags);
  } catch (e) {
    return err(`Invalid regex: ${e instanceof Error ? e.message : String(e)}`);
  }

  let regexWorker: Worker | undefined;
  try {
    if (isRegex) {
      regexWorker = new Worker(REGEX_SEARCH_WORKER_SOURCE, {
        eval: true,
        workerData: { pattern: regex.source, flags },
      });
    }

    const files = await fg(filePattern ?? '**/*', {
      cwd: ctx.projectRoot,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**',
               '**/.next/**', '**/coverage/**', '**/*.min.js', '**/*.lock',
               '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml'],
    });

    const matches: { file: string; line: number; text: string }[] = [];
    const deadline = Date.now() + SEARCH_DEADLINE_MS;
    let cutShort = false;

    for (const rel of files) {
      if (matches.length >= maxMatches) break;
      if (Date.now() > deadline) { cutShort = true; break; }
      // A glob may contain "..", so results go through the sandbox too
      const abs = safeResolve(ctx.projectRoot, rel);
      if (!abs || isSensitivePath(ctx.projectRoot, rel)) continue;
      let stat: fs.Stats;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (!stat.isFile() || stat.size > MAX_FILE_READ_BYTES) continue;

      let content: string;
      try { content = fs.readFileSync(abs, 'utf-8'); } catch { continue; }

      const lines = content.split('\n');
      const matchingIndexes = regexWorker
        ? await regexMatchesInWorker(regexWorker, lines, maxMatches - matches.length)
        : literalMatchesInLines(lines, regex, maxMatches - matches.length);
      for (const i of matchingIndexes) {
        if (matches.length >= maxMatches) break;
        matches.push({
          file: rel,
          line: i + 1,
          text: maskSnippet(lines[i].trim().slice(0, 200)),
        });
      }
    }

    const note = cutShort
      ? `\n(Search stopped after ${SEARCH_DEADLINE_MS / 1000} s; not every file was searched. Narrow file_pattern or simplify the pattern.)`
      : '';

    if (matches.length === 0) {
      return ok(`No matches for ${JSON.stringify(rawPattern)}${filePattern ? ` in ${filePattern}` : ''}.${note}`);
    }

    const header = `Found ${matches.length}${matches.length >= maxMatches ? '+' : ''} match(es) for ${JSON.stringify(rawPattern)}:\n`;
    const rows = matches.map(m => `${m.file}:${m.line}: ${m.text}`).join('\n');
    return ok(header + rows + note);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  } finally {
    if (regexWorker) await regexWorker.terminate();
  }
}

// ── Tool: read_dependency_manifest ───────────────
async function execReadDependencyManifest(ctx: ToolContext): Promise<ToolExecutionResult> {
  const info = ctx.projectInfo;
  if (!info.hasDependencyFile || !info.dependencyFile) {
    return ok('No dependency manifest detected for this project.');
  }
  const abs = safeResolve(ctx.projectRoot, info.dependencyFile);
  if (!abs) return err(`Manifest is outside the project root: ${info.dependencyFile}`);
  try {
    const stat = fs.statSync(abs);
    if (stat.size > MAX_FILE_READ_BYTES) {
      const depCount = Object.keys(info.dependencies).length;
      const summary = `Manifest: ${info.dependencyFile} (too large to include raw; ${depCount} dependencies parsed)\n` +
        `Dependencies (first 50):\n` +
        Object.entries(info.dependencies).slice(0, 50).map(([k, v]) => `  ${k}@${v}`).join('\n');
      return ok(summary);
    }
    const raw = fs.readFileSync(abs, 'utf-8');
    return ok(`Manifest: ${info.dependencyFile}\n${maskSnippet(raw)}`);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

/** "dir (n)" for the directories holding the most of these files, largest first. */
export function filesByDir(paths: string[], limit = 12): string {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const dir = path.dirname(p) === '.' ? '(root)' : path.dirname(p);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]);
  const shown = top.slice(0, limit).map(([d, n]) => `${d} (${n})`).join(', ');
  return top.length > limit ? `${shown}, and ${top.length - limit} more directories` : shown;
}

// ── Tool: get_project_summary ────────────────────
function execGetProjectSummary(ctx: ToolContext): ToolExecutionResult {
  const info = ctx.projectInfo;
  const lines = [
    `Project: ${info.name}`,
    `Languages: ${Object.entries(info.languages).map(([l, c]) => `${l} (${c})`).join(', ')}`,
    `Frameworks: ${info.frameworks.join(', ') || 'none detected'}`,
    `Total files (scanned): ${info.totalFiles}`,
    `Total lines: ${info.totalLines}`,
    `Has tests: ${info.hasTests}`,
    `Test frameworks: ${info.testFrameworks.join(', ') || 'none'}`,
    `Package manager: ${info.packageManager ?? 'unknown'}`,
    `Dependency count: ${Object.keys(info.dependencies).length}`,
  ];
  if (ctx.files?.length) lines.push(`Files per directory: ${filesByDir(ctx.files)}`);
  return ok(lines.join('\n'));
}

// ── Tool: get_static_findings ────────────────────
function execGetStaticFindings(ctx: ToolContext): ToolExecutionResult {
  if (ctx.staticFindings.length === 0) {
    return ok('No static-analysis findings. Focus your deep dive on logic, architecture, and design.');
  }
  const byCategory: Record<string, Finding[]> = {};
  for (const f of ctx.staticFindings) {
    (byCategory[f.category] ??= []).push(f);
  }
  const lines: string[] = [
    `Static analyzers produced ${ctx.staticFindings.length} finding(s). Build on these; do not duplicate.`,
    'They are pattern matches and can be wrong. If reading the code shows one is not a real issue, ' +
      'list its #number in finalize_audit.dismissed_static with the reason. ' +
      'The #numbers are for that field only; readers never see them, so do not mention them in findings.',
    '',
  ];
  for (const [cat, list] of Object.entries(byCategory)) {
    lines.push(`[${cat}] ${list.length} finding(s):`);
    for (const f of list.slice(0, 15)) {
      const loc = f.file ? ` @ ${f.file}${f.line ? ':' + f.line : ''}` : '';
      lines.push(`  #${ctx.staticFindings.indexOf(f) + 1} [${f.severity}] ${f.title}${loc}`);
    }
    if (list.length > 15) lines.push(`  ... and ${list.length - 15} more`);
    lines.push('');
  }
  return ok(lines.join('\n'));
}

// ── Tool: finalize_audit ─────────────────────────
function execFinalizeAudit(
  ctx: ToolContext,
  input: Record<string, unknown>,
): ToolExecutionResult {
  try {
    const payload = input as FinalAuditPayload;
    const rejection = ctx.onFinalize(payload);
    return rejection ? err(rejection) : ok('Audit finalized. Thank you.');
  } catch (e) {
    return err(`Failed to accept final audit: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ── Tool registry ────────────────────────────────
export type ToolName =
  | 'list_files'
  | 'read_file'
  | 'search_code'
  | 'read_dependency_manifest'
  | 'get_project_summary'
  | 'get_static_findings'
  | 'finalize_audit';

type Executor = (ctx: ToolContext, input: Record<string, unknown>) => ToolExecutionResult | Promise<ToolExecutionResult>;

export const TOOL_EXECUTORS: Record<ToolName, Executor> = {
  list_files:                execListFiles,
  read_file:                 execReadFile,
  search_code:               execSearchCode,
  read_dependency_manifest:  (ctx) => execReadDependencyManifest(ctx),
  get_project_summary:       (ctx) => execGetProjectSummary(ctx),
  get_static_findings:       (ctx) => execGetStaticFindings(ctx),
  finalize_audit:            execFinalizeAudit,
};

/**
 * Tool definitions sent to the Claude API. Shape matches `Anthropic.Tool`.
 * We intentionally keep descriptions concrete and call out what NOT to use
 * the tool for — Claude reads descriptions and calibrates accordingly.
 */
export function buildToolDefinitions(
  requiredCategories: string[] = ['security', 'quality', 'performance', 'architecture', 'testing', 'documentation', 'dependencies'],
): Anthropic.Tool[] {
  const findingSchema = {
    type: 'object',
    properties: {
      id:          { type: 'string', description: 'Unique finding id, e.g. "SEC-001"' },
      category:    { type: 'string', enum: ['security', 'quality', 'performance', 'architecture', 'dependencies', 'testing', 'documentation'] },
      severity:    { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
      title:       { type: 'string', description: 'Concise title (<80 chars)' },
      description: { type: 'string', description: 'What the issue is AND why it matters.' },
      file:        { type: 'string', description: 'Relative path from project root, if applicable' },
      line:        { type: 'number', description: 'Line number in file, if applicable' },
      snippet:     { type: 'string', description: 'Relevant code snippet (<200 chars)' },
      fix:         { type: 'string', description: 'Concrete, actionable fix (preferably with a code example)' },
      cwe:         { type: 'string', description: 'CWE id for security weaknesses, e.g. "CWE-89". Omit when none fits.' },
      confidence:  { type: 'string', enum: ['high', 'medium', 'low'], description: 'high = you read code that proves it; low = plausible but unconfirmed' },
    },
    required: ['severity', 'title', 'description'],
  };

  const categoryPayload = {
    type: 'object',
    properties: {
      score:    { type: 'integer', minimum: 0, maximum: 100, description: '0 worst, 100 best' },
      summary:  { type: 'string', description: '2-3 sentence executive summary' },
      findings: { type: 'array', items: findingSchema, maxItems: 10 },
    },
    required: ['score', 'summary', 'findings'],
  };

  return [
    {
      name: 'list_files',
      description:
        'List files in the project matching a glob. Use this to discover structure, ' +
        'find entry points, or locate specific file types (e.g. "src/**/*.ts"). ' +
        'Respects .gitignore-style defaults (node_modules, .git, dist, etc. are excluded). ' +
        'Do NOT use to read file contents — use read_file. Do NOT use for substring search — use search_code.',
      input_schema: {
        type: 'object',
        properties: {
          pattern:     { type: 'string', description: 'Fast-glob pattern, e.g. "**/*.ts", "src/auth/**"' },
          max_results: { type: 'integer', description: `Max paths to return (default 100, minimum 1, hard cap ${MAX_LIST_FILES})` },
        },
      },
    },
    {
      name: 'read_file',
      description:
        'Read a file from the project, optionally a line range. Returns numbered lines. ' +
        'Use start_line/end_line when the file is large or you only need one region. ' +
        'Path must be inside the project root. Refuses files > 200 KB — use a range instead.',
      input_schema: {
        type: 'object',
        properties: {
          path:       { type: 'string', description: 'Relative path from project root (or absolute path inside root)' },
          start_line: { type: 'integer', description: '1-based inclusive. Omit to start from line 1.' },
          end_line:   { type: 'integer', description: '1-based inclusive. Omit to read to EOF.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'search_code',
      description:
        'Search the codebase for a literal string or regex. Returns file:line:snippet matches. ' +
        'This is your primary discovery tool — use it liberally (eval, dangerouslySetInnerHTML, ' +
        'os.system, raw SQL, TODO/FIXME/HACK, suspicious patterns, etc.). ' +
        'Use file_pattern to scope. Do NOT use for exact filename lookup — use list_files.',
      input_schema: {
        type: 'object',
        properties: {
          pattern:        { type: 'string', description: `String or regex to search for (regex max ${MAX_SEARCH_REGEX_CHARS} characters)` },
          regex:          { type: 'boolean', description: 'Treat pattern as regex (default false = literal)' },
          case_sensitive: { type: 'boolean', description: 'Default false' },
          file_pattern:   { type: 'string', description: 'Limit search to files matching this glob' },
          max_matches:    { type: 'integer', description: `Default 50, minimum 1, hard cap ${MAX_SEARCH_MATCHES}` },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'read_dependency_manifest',
      description:
        'Read the project\'s dependency manifest (package.json, requirements.txt, go.mod, etc.). ' +
        'Use once at the start of the audit to understand third-party surface area.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'get_project_summary',
      description:
        'Get the pre-computed project profile (languages, frameworks, file/line counts, test setup, ' +
        'package manager). Call this first to orient yourself.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'get_static_findings',
      description:
        'Get deterministic findings already produced by built-in static analyzers (secrets, dependency ' +
        'CVEs, complexity). BUILD ON these — do not duplicate them in your final audit.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'finalize_audit',
      description:
        'Submit your final audit findings. Call this EXACTLY ONCE when you have investigated enough. ' +
        'Calling this ends the audit. Include every category you were asked to evaluate. ' +
        'Each finding must be REAL (you saw evidence via read_file/search_code), with file+line when applicable. ' +
        'Do NOT include findings already produced by static analyzers (you saw them via get_static_findings).',
      input_schema: {
        type: 'object',
        properties: {
          security:      categoryPayload,
          quality:       categoryPayload,
          performance:   categoryPayload,
          architecture:  categoryPayload,
          testing:       categoryPayload,
          documentation: categoryPayload,
          dependencies:  categoryPayload,
          dismissed_static: {
            type: 'array',
            description:
              'Static findings you read the code for and found are false positives (e.g. a match inside a comment, ' +
              'a test fixture, a placeholder value). Critical findings cannot be dismissed.',
            items: {
              type: 'object',
              properties: {
                ref:    { type: 'integer', description: 'The #number shown by get_static_findings' },
                reason: { type: 'string', description: 'One sentence: why it is not a real issue' },
              },
              required: ['ref', 'reason'],
            },
          },
          coverage: {
            type: 'object',
            description: 'What you investigated and what you did not get to, as short phrases.',
            properties: {
              checked:     { type: 'array', items: { type: 'string' }, description: 'e.g. "SQL in src/db.js", "auth middleware"' },
              not_checked: { type: 'array', items: { type: 'string' }, description: 'Areas you saw but did not investigate' },
            },
            required: ['checked', 'not_checked'],
          },
        },
        // Without this a model may submit one category and stop
        required: [...requiredCategories, 'coverage'],
      },
    },
  ];
}
