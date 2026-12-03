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
    regex: /\beval\s*\(/g,
    severity: 'high',
    fix: 'Avoid eval(). Use JSON.parse() for JSON, or restructure to avoid dynamic code execution.',
  },
  {
    id: 'SEC-010',
    name: 'SQL String Concatenation (Injection Risk)',
    cwe: 'CWE-89',
    regex: /(?:execute|query|cursor\.execute)\s*\(\s*(?:f["']|["'].*?\+|\`.*?\$\{)/gi,
    severity: 'high',
    fix: 'Use parameterized queries or an ORM. Never concatenate user input into SQL strings.',
  },
  {
    id: 'SEC-011',
    name: 'dangerouslySetInnerHTML (XSS Risk)',
    cwe: 'CWE-79',
    regex: /dangerouslySetInnerHTML/g,
    severity: 'medium',
    fix: 'Sanitize content with DOMPurify before using dangerouslySetInnerHTML.',
  },
  {
    id: 'SEC-012',
    name: 'Insecure Math.random() for Security',
    cwe: 'CWE-338',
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
    regex: /subprocess\.\w+\([^)]*shell\s*=\s*True/g,
    severity: 'high',
    fix: 'Use shell=False and pass arguments as a list to prevent command injection.',
  },
];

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
    const credentialLines = new Set<number>();

    for (const pattern of SECRET_PATTERNS) {
      // Reset regex state
      pattern.regex.lastIndex = 0;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        pattern.regex.lastIndex = 0;

        if (pattern.regex.test(line)) {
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
