// ─────────────────────────────────────────────
//  claude-audit — Static Security Analyzer
// ─────────────────────────────────────────────

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import fg from 'fast-glob';
import ignore from 'ignore';
import type { ScannedFile, Finding } from '../../core/types';

interface SecretPattern {
  id: string;
  name: string;
  regex: RegExp;
  severity: Finding['severity'];
  fix: string;
  cwe?: string;
  /** The matched line holds a credential, so every string literal on it is masked. */
  secret?: boolean;
  /** Match against code only: comments and string contents are blanked first. */
  code?: boolean;
  /** Match with comments blanked but strings kept, for rules that read string arguments. */
  noComments?: boolean;
  /** Extra check once the regex has matched: the line, and it plus the next few lines. */
  confirm?: (line: string, window: string) => boolean;
}

const SECRET_PATTERNS: SecretPattern[] = [
  {
    id: 'SEC-001',
    secret: true,
    name: 'Hardcoded API Key',
    cwe: 'CWE-798',
    regex: /(?:api[_-]?key|apikey)\s*[:=]\s*["']([A-Za-z0-9_\-]{16,})["']/gi,
    severity: 'critical',
    fix: 'Move to environment variables: process.env.API_KEY',
  },
  {
    id: 'SEC-003',
    secret: true,
    name: 'Anthropic / OpenAI Key Exposed',
    cwe: 'CWE-798',
    regex: /(?:sk-[A-Za-z0-9]{32,}|sk-ant-[A-Za-z0-9\-]{30,})/g,
    severity: 'critical',
    fix: 'Revoke this key immediately and rotate. Store via: export ANTHROPIC_API_KEY=...',
  },
  {
    id: 'SEC-004',
    secret: true,
    name: 'AWS Access Key',
    cwe: 'CWE-798',
    regex: /AKIA[0-9A-Z]{16}/g,
    severity: 'critical',
    fix: 'Revoke key in AWS IAM. Use IAM roles or AWS Secrets Manager instead.',
  },
  {
    id: 'SEC-005',
    secret: true,
    name: 'Private Key Block',
    cwe: 'CWE-321',
    regex: /-----BEGIN (?:RSA |EC |DSA )?PRIVATE KEY-----/g,
    severity: 'critical',
    fix: 'Never commit private keys. Add to .gitignore and rotate immediately.',
  },
  {
    id: 'SEC-006',
    secret: true,
    name: 'GitHub Token',
    cwe: 'CWE-798',
    regex: /ghp_[A-Za-z0-9]{36}|ghs_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}/g,
    severity: 'critical',
    fix: 'Revoke at github.com/settings/tokens and use GitHub Secrets for CI.',
  },
  {
    id: 'SEC-007',
    secret: true,
    name: 'Hardcoded JWT Secret',
    cwe: 'CWE-798',
    regex: /jwt[_-]?secret\s*[:=]\s*["']([^"']{8,})["']/gi,
    severity: 'critical',
    fix: 'Use a randomly generated 256-bit secret stored in environment variables.',
  },
  {
    id: 'SEC-008',
    secret: true,
    name: 'Database Connection String with Credentials',
    cwe: 'CWE-798',
    regex: /(?:mongodb|mysql|postgres|postgresql):\/\/[^:]+:[^@]+@/gi,
    severity: 'high',
    fix: 'Use environment variable: DATABASE_URL=... and read via process.env.DATABASE_URL',
  },
  {
    id: 'SEC-002',
    secret: true,
    name: 'Hardcoded Secret / Password',
    cwe: 'CWE-798',
    regex: /(?:secret|password|passwd|pwd)\s*[:=]\s*["']([^"']{8,})["']/gi,
    severity: 'critical',
    fix: 'Use environment variables or a secrets manager (e.g. HashiCorp Vault, AWS Secrets Manager)',
  },
  {
    id: 'SEC-009',
    name: 'eval() Usage',
    cwe: 'CWE-95',
    code: true,
    regex: /\beval\s*\(/g,
    severity: 'high',
    fix: 'Avoid eval(). Use JSON.parse() for JSON, or restructure to avoid dynamic code execution.',
  },
  {
    id: 'SEC-010',
    name: 'SQL String Concatenation (Injection Risk)',
    cwe: 'CWE-89',
    // Prefilter on SQL words; sqlBuiltFromInput decides
    regex: /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|WHERE|ORDER\s+BY|GROUP\s+BY|VALUES)\b/i,
    confirm: sqlBuiltFromInput,
    severity: 'high',
    fix: 'Use parameterized queries or an ORM. Never concatenate user input into SQL strings.',
  },
  {
    id: 'SEC-011',
    name: 'dangerouslySetInnerHTML (XSS Risk)',
    cwe: 'CWE-79',
    code: true,
    regex: /dangerouslySetInnerHTML/g,
    severity: 'medium',
    fix: 'Sanitize content with DOMPurify before using dangerouslySetInnerHTML.',
  },
  {
    id: 'SEC-012',
    name: 'Insecure Math.random() for Security',
    cwe: 'CWE-338',
    code: true,
    regex: /(?:token|secret|password|key|salt|hash|nonce|csrf|session|auth).*Math\.random\(\)|Math\.random\(\).*(?:token|secret|password|key|salt|hash|nonce|csrf|session|auth)/gi,
    severity: 'low',
    fix: 'Use crypto.randomBytes() or crypto.randomUUID() for security-sensitive randomness.',
  },
  {
    id: 'SEC-013',
    name: 'TODO / FIXME Security Comment',
    regex: /(?:TODO|FIXME|HACK|XXX).*(?:auth|security|password|secret|token|vulnerable|unsafe)/gi,
    severity: 'medium',
    fix: 'Address this security-related TODO before shipping to production.',
  },
  {
    id: 'SEC-014',
    name: 'Disabled SSL/TLS Verification',
    cwe: 'CWE-295',
    regex: /(?:verify\s*=\s*False|rejectUnauthorized:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]0['"])/gi,
    severity: 'high',
    fix: 'Never disable SSL/TLS verification in production. Use proper certificate management.',
  },
  {
    id: 'SEC-015',
    name: 'subprocess shell=True (Command Injection)',
    cwe: 'CWE-78',
    code: true,
    regex: /subprocess\.\w+\([^)]*shell\s*=\s*True/g,
    severity: 'high',
    fix: 'Use shell=False and pass arguments as a list to prevent command injection.',
  },
  // ── Node / Express ──
  {
    id: 'SEC-017',
    name: 'Shell Command Built From a Variable',
    cwe: 'CWE-78',
    noComments: true,
    // exec/execSync from child_process, not RegExp.prototype.exec
    regex: /(?:\b(?:child_process|childProcess|cp)\.|require\(\s*["']child_process["']\s*\)\.|(?<![\w$.]))(?:exec|execSync)\s*\(/,
    confirm: line => !/(?:exec|execSync)\s*\(\s*(?:(["'])[^"']*\1|`[^`$]*`)\s*[,)]/.test(line),
    severity: 'high',
    fix: 'Use execFile()/spawn() with an argument array, and never pass user input through a shell.',
  },
  {
    id: 'SEC-018',
    name: 'Open Redirect',
    cwe: 'CWE-601',
    code: true,
    regex: /\bres\.(?:redirect|location)\s*\(\s*(?:\d+\s*,\s*)?req\.(?:query|body|params|headers|cookies)\b/,
    severity: 'medium',
    fix: 'Redirect only to relative paths or to an allow-list of hosts; never to a URL taken from the request.',
  },
  {
    id: 'SEC-019',
    name: 'Weak Hash Algorithm (MD5/SHA-1)',
    cwe: 'CWE-328',
    noComments: true,
    regex: /createHash\s*\(\s*["'`](?:md4|md5|sha1|sha-1)["'`]/i,
    severity: 'medium',
    fix: "Use createHash('sha256') or stronger. For passwords use bcrypt, scrypt or argon2.",
  },
  {
    id: 'SEC-020',
    name: 'Weak or Deprecated Cipher',
    cwe: 'CWE-327',
    noComments: true,
    regex: /\bcreateCipher\s*\(|\bcreate(?:Cipher|Decipher)iv\s*\(\s*["'`][^"'`]*(?:des|rc2|rc4|blowfish|bf-|-ecb)/i,
    severity: 'high',
    fix: "Use createCipheriv('aes-256-gcm', key, iv) with a random IV per message.",
  },
  {
    id: 'SEC-021',
    name: 'XML External Entities Enabled (XXE)',
    cwe: 'CWE-611',
    code: true,
    regex: /\b(?:noent|resolveExternals|resolve_entities)\s*:\s*true\b/,
    severity: 'high',
    fix: 'Keep entity expansion off (noent: false) when parsing untrusted XML.',
  },
  {
    id: 'SEC-022',
    name: 'Cookie Set Without the Secure Flag',
    cwe: 'CWE-614',
    code: true,
    regex: /\bres\.cookie\s*\(/,
    // The options object often spans lines; read up to the call's closing ")"
    confirm: (_line, window) => !/\bsecure\s*:\s*(?!false\b)/.test(window.split(/\)\s*;/)[0]),
    severity: 'low',
    fix: 'Pass { secure: true, httpOnly: true, sameSite: "lax" } to res.cookie().',
  },
];

// ── Code-only view ───────────────────────────
// ponytail: a character scanner, not a parser. A JS regex literal holding a
// quote (/["']/) blanks the rest of its line; a tokenizer fixes that if it matters.

const HASH_COMMENT_EXTS = new Set(['py', 'rb', 'sh', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'r', 'pl']);

/** Same text with comments and string contents replaced by spaces; line and column positions stay put. */
export function blankStringsAndComments(src: string, hashComments: boolean, keepStrings = false): string {
  const blank = (t: string): string => t.replace(/[^\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    let end = -1;
    if ((c === '/' && n === '/') || (hashComments && c === '#')) {
      end = src.indexOf('\n', i);
      if (end < 0) end = src.length;
    } else if (c === '/' && n === '*') {
      end = src.indexOf('*/', i + 2);
      end = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      // Plain quotes end at a newline (unterminated); template literals may span lines
      while (j < src.length && src[j] !== c && (c === '`' || src[j] !== '\n')) j += src[j] === '\\' ? 2 : 1;
      end = Math.min(j + 1, src.length);
    }
    if (end < 0) { out += c; i++; continue; }
    const isString = c === '"' || c === "'" || c === '`';
    out += keepStrings && isString ? src.slice(i, end) : blank(src.slice(i, end));
    i = end;
  }
  return out;
}

// ── SQL built from input ─────────────────────
// A value counts as safe when it goes through an escaper or a numeric cast.
const SAFE_SQL_VALUE = /^(?:[\w$]+\.)*(?:escape\w*|quote\w*|format|Number|parseInt|parseFloat|int|float)\s*\(|^\d+$|^["'`]/;

/** True when a line with SQL text splices in a value that is not escaped. */
export function sqlBuiltFromInput(line: string): boolean {
  const values: string[] = [];
  const operand = String.raw`[\w$]+(?:\.[\w$]+|\[[^\]]*\])*(?:\s*\([^()]*\))?`;
  // "..." + value   and   value + "..."
  for (const m of line.matchAll(new RegExp(String.raw`["'\`]\s*\+\s*(${operand})`, 'g'))) values.push(m[1]);
  for (const m of line.matchAll(new RegExp(String.raw`(${operand})\s*\+\s*["'\`]`, 'g'))) values.push(m[1]);
  // `... ${value} ...`
  for (const m of line.matchAll(/\$\{([^}]*)\}/g)) values.push(m[1].trim());
  // Python f"... {value}", "..." % value, "...".format(value)
  for (const m of line.matchAll(/\bf(["'])(?:(?!\1).)*?\{([^}]*)\}/g)) values.push(m[2].trim());
  for (const m of line.matchAll(/["']\s*%\s*\(?\s*([\w$.]+)/g)) values.push(m[1]);
  for (const m of line.matchAll(/["']\.format\(\s*([^)]*)\)/g)) values.push(m[1].trim());
  return values.some(v => v.length > 0 && !SAFE_SQL_VALUE.test(v));
}

const SKIP_EXTENSIONS = new Set([
  '.md', '.txt', '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.ico', '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.lock', '.sum', '.mod',
]);

/**
 * Hide credentials before text goes into a report. Reports are written to
 * disk, printed in CI logs and sent to the model, so they must never carry
 * the secret that was found. maskTokens is safe on any text; maskLine also
 * hides string literals and is for source lines.
 */
export function maskTokens(text: string): string {
  return text
    // user:password@ in connection strings (greedy: a password may contain @)
    .replace(/:\/\/([^:/\s"'`]+):[^\s"'`]+@/g, '://$1:****@')
    // provider tokens, quoted or not
    .replace(/(AKIA|ghp_|ghs_|github_pat_|\bsk-ant-|\bsk-)[A-Za-z0-9_-]{8,}/g, '$1****');
}

function holdsCredential(line: string): boolean {
  return SECRET_PATTERNS.some(p => {
    p.regex.lastIndex = 0;
    return !!p.secret && p.regex.test(line);
  });
}

/** Mask code quoted by the model: full masking on lines that hold a credential. */
export function maskSnippet(snippet: string): string {
  return snippet.split('\n').map(l => (holdsCredential(l) ? maskLine(l) : maskTokens(l))).join('\n');
}

function maskLine(line: string): string {
  const stars = (m: string): string => `"${'*'.repeat(Math.min(m.length - 2, 12))}"`;
  const masked = maskTokens(line);
  // Decided per line, not per rule: a line can match a credential rule and
  // another rule (eval, SQL), and both findings show the same line
  const isSecret = holdsCredential(line);
  return isSecret
    ? masked.replace(/(["'`])(?:(?!\1).){8,}\1/g, stars)
    : masked.replace(/["'][A-Za-z0-9_\-./+]{8,}["']/g, stars);
}

export function analyzeSecrets(files: ScannedFile[]): Finding[] {
  const findings: Finding[] = [];

  for (const file of files) {
    const ext = '.' + file.relativePath.split('.').pop()?.toLowerCase();
    if (SKIP_EXTENSIONS.has(ext)) continue;

    // Skip .env.example, test fixture folders, and the analyzer/reporter source files themselves.
    // Folders match whole path segments, so src/fixtures-loader/ is still scanned.
    const segments = file.relativePath.split(/[\\/]/);
    if (
      file.relativePath.includes('.env.example') ||
      segments.includes('fixtures') ||
      segments.includes('__mocks__') ||
      file.relativePath.includes('analyzers/static/secrets') ||
      file.relativePath.includes('analyzers/static/dependencies')
    ) continue;

    const lines = file.content.split('\n');
    const hash = HASH_COMMENT_EXTS.has(ext.slice(1));
    const codeLines = blankStringsAndComments(file.content, hash).split('\n');
    const noCommentLines = blankStringsAndComments(file.content, hash, true).split('\n');
    const credentialLines = new Set<number>();

    for (const pattern of SECRET_PATTERNS) {
      // Reset regex state
      pattern.regex.lastIndex = 0;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        pattern.regex.lastIndex = 0;

        const code = codeLines[lineIdx];
        const sqlRule = pattern.id === 'SEC-010';
        // Rules that read code or strings never fire on a comment-only line
        if ((pattern.confirm || pattern.noComments) && code.trim() === '') continue;
        // SQL looks for its words inside strings only
        const target = pattern.code ? code
          : pattern.noComments ? noCommentLines[lineIdx]
          : sqlRule ? [...line].map((ch, k) => (code[k] === ' ' ? ch : ' ')).join('')
          : line;
        const view = pattern.code ? codeLines : pattern.noComments ? noCommentLines : lines;
        const confirmed = !pattern.confirm || pattern.confirm(
          sqlRule ? line : view[lineIdx],
          view.slice(lineIdx, lineIdx + 8).join('\n'),
        );
        if (pattern.regex.test(target) && confirmed) {
          // One credential finding per line: the specific rules come first in
          // the list, so "jwt_secret = ..." is not also reported as a password
          if (pattern.secret) {
            if (credentialLines.has(lineIdx)) continue;
            credentialLines.add(lineIdx);
          }
          const maskedLine = maskLine(line);

          findings.push({
            id: `${pattern.id}-${findings.length}`,
            category: 'security',
            severity: pattern.severity,
            title: pattern.name,
            description: `Potential ${pattern.name} found in source code.`,
            file: file.relativePath,
            line: lineIdx + 1,
            snippet: maskedLine.trim().slice(0, 120),
            fix: pattern.fix,
            cwe: pattern.cwe,
          });
        }
      }
    }
  }

  return deduplicateFindings(findings);
}

// ── Env files ────────────────────────────────
// The scanner skips dotfiles, and its files go to the model in --fast mode, so
// env files are read here only: findings name the variable, never its value.

const ENV_FILE_GLOBS = ['**/.env', '**/.env.*', '**/.npmrc', '**/.pypirc'];
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/i;
const ASSIGNMENT = /^\s*(?:export\s+)?([^=#\s][^=]*?)\s*[=:]\s*(.*?)\s*$/;
const SECRET_NAME = /key|secret|token|passw|pwd|credential|auth/i;
const PLACEHOLDER = /^(\$\{|<|your[_-]|changeme|x{4,}|\*+$)/i;

/** Env-file paths git would commit: tracked, or untracked and not ignored. */
function committable(root: string, candidates: string[]): Set<string> {
  try {
    const out = execFileSync(
      'git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...candidates],
      { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    // Not a git repository: fall back to the root .gitignore
    const ig = ignore();
    const gi = path.join(root, '.gitignore');
    if (fs.existsSync(gi)) ig.add(fs.readFileSync(gi, 'utf-8'));
    return new Set(candidates.filter(c => !ig.ignores(c)));
  }
}

export async function analyzeEnvFiles(projectRoot: string): Promise<Finding[]> {
  const root = path.resolve(projectRoot);
  const candidates = (await fg(ENV_FILE_GLOBS, {
    cwd: root,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    ignore: ['**/node_modules/**', '**/.git/**'],
  })).filter(p => !ENV_TEMPLATE.test(p));
  if (candidates.length === 0) return [];

  const findings: Finding[] = [];
  // ponytail: gitignored env files are skipped silently; that is where they belong
  for (const rel of committable(root, candidates)) {
    let content: string;
    try {
      if (fs.statSync(path.join(root, rel)).size > 1024 * 1024) continue;
      content = fs.readFileSync(path.join(root, rel), 'utf-8');
    } catch { continue; }

    content.split('\n').forEach((line, i) => {
      const m = ASSIGNMENT.exec(line);
      if (!m || !SECRET_NAME.test(m[1])) return;
      const value = m[2].replace(/^(["'])(.*)\1$/, '$2');
      if (value.length < 8 || PLACEHOLDER.test(value)) return;
      findings.push({
        id: `SEC-016-${findings.length}`,
        category: 'security',
        severity: 'critical',
        title: 'Credential in an env file git will commit',
        description: `${m[1]} in ${rel} holds a credential, and the file is not gitignored, so it is (or will be) in the repository.`,
        file: rel,
        line: i + 1,
        snippet: `${m[1]}=************`,
        fix: `Add ${rel} to .gitignore (and \`git rm --cached ${rel}\` if it is tracked), then rotate the credential if it was ever pushed.`,
        cwe: 'CWE-798',
      });
    });
  }
  return findings;
}

function deduplicateFindings(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter(f => {
    const key = `${f.id.split('-').slice(0, 2).join('-')}:${f.file}:${f.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
