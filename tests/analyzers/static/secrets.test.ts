import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { analyzeSecrets, analyzeEnvFiles, sqlBuiltFromInput } from '../../../src/analyzers/static/secrets';
import type { ScannedFile } from '../../../src/core/types';

function makeFile(relativePath: string, content: string): ScannedFile {
  return {
    path: `/project/${relativePath}`,
    relativePath,
    language: 'TypeScript',
    lines: content.split('\n').length,
    size: content.length,
    content,
  };
}

describe('analyzeSecrets', () => {
  describe('clean inputs', () => {
    it('returns empty array for clean code', () => {
      const files = [makeFile('src/app.ts', 'const x = 1;\nconsole.log(x);')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('returns empty array for empty file list', () => {
      expect(analyzeSecrets([])).toEqual([]);
    });

    it('returns empty array for file with empty content', () => {
      const files = [makeFile('src/empty.ts', '')];
      expect(analyzeSecrets(files)).toEqual([]);
    });
  });

  describe('pattern detection — every pattern must be covered', () => {
    it('SEC-001: detects hardcoded API keys', () => {
      const files = [makeFile('src/config.ts', 'const api_key = "sk1234567890abcdef";')];
      const findings = analyzeSecrets(files);
      expect(findings.length).toBeGreaterThanOrEqual(1);
      expect(findings[0].title).toBe('Hardcoded API Key');
      expect(findings[0].severity).toBe('critical');
      expect(findings[0].category).toBe('security');
    });

    it('SEC-001: detects apikey with different separators', () => {
      const files = [makeFile('src/cfg.ts', 'const apiKey = "abcdef1234567890xx";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Hardcoded API Key')).toBe(true);
    });

    it('SEC-002: detects hardcoded passwords', () => {
      const files = [makeFile('src/db.ts', 'const password = "supersecret123";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Hardcoded Secret / Password')).toBe(true);
    });

    it('SEC-002: detects pwd and passwd variants', () => {
      const files = [makeFile('src/db.ts', 'const pwd = "mysecretpw1";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Hardcoded Secret / Password')).toBe(true);
    });

    it('SEC-003: detects Anthropic API keys (sk-ant-...)', () => {
      const key = 'sk-ant-' + 'a'.repeat(30) + '-BBBBBBBBBB';
      const files = [makeFile('src/ai.ts', `const key = "${key}";`)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Anthropic / OpenAI Key Exposed')).toBe(true);
    });

    it('SEC-003: detects OpenAI-style keys (sk-...)', () => {
      const key = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
      const files = [makeFile('src/ai.ts', `const key = "${key}";`)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Anthropic / OpenAI Key Exposed')).toBe(true);
    });

    it('SEC-004: detects AWS access keys', () => {
      const files = [makeFile('src/aws.ts', 'const key = "AKIAIOSFODNN7EXAMPLE";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'AWS Access Key')).toBe(true);
    });

    it('SEC-005: detects RSA private key blocks', () => {
      const files = [makeFile('src/cert.ts', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAK...')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Private Key Block')).toBe(true);
    });

    it('SEC-005: detects EC private key blocks', () => {
      const files = [makeFile('src/cert.ts', '-----BEGIN EC PRIVATE KEY-----\nMHQCAQE...')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Private Key Block')).toBe(true);
    });

    it('SEC-006: detects GitHub personal access tokens (ghp_)', () => {
      const files = [makeFile('src/gh.ts', 'const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'GitHub Token')).toBe(true);
    });

    it('SEC-007: detects hardcoded JWT secrets', () => {
      const files = [makeFile('src/auth.ts', 'const jwt_secret = "my-jwt-secret-key-here";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Hardcoded JWT Secret')).toBe(true);
    });

    it('SEC-008: detects MongoDB connection strings with credentials', () => {
      const files = [makeFile('src/db.ts', 'const db = "mongodb://admin:pass123@localhost:27017/mydb";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Database Connection String with Credentials')).toBe(true);
    });

    it('SEC-008: detects PostgreSQL connection strings with credentials', () => {
      const files = [makeFile('src/db.ts', 'const db = "postgresql://user:secret@db.host:5432/prod";')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Database Connection String with Credentials')).toBe(true);
    });

    it('SEC-009: detects eval() usage', () => {
      const files = [makeFile('src/exec.ts', 'const result = eval("2 + 2");')];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'eval() Usage')).toBe(true);
    });

    it('SEC-010: detects SQL string concatenation with template literals', () => {
      const content = 'db.query(`SELECT * FROM users WHERE id = ${userId}`)';
      const files = [makeFile('src/db.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'SQL String Concatenation (Injection Risk)')).toBe(true);
    });

    it('SEC-011: detects dangerouslySetInnerHTML', () => {
      const content = '<div dangerouslySetInnerHTML={{__html: userInput}} />';
      const files = [makeFile('src/component.tsx', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'dangerouslySetInnerHTML (XSS Risk)')).toBe(true);
    });

    it('SEC-012: detects Math.random() used for security-sensitive values', () => {
      const content = 'const token = Math.random().toString(36);';
      const files = [makeFile('src/auth.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Insecure Math.random() for Security')).toBe(true);
    });

    it('SEC-013: detects security-related TODO comments', () => {
      const content = '// TODO: fix authentication bypass vulnerability';
      const files = [makeFile('src/auth.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'TODO / FIXME Security Comment')).toBe(true);
    });

    it('SEC-013: detects FIXME comments about secrets', () => {
      const content = '// FIXME: hardcoded secret token needs to be removed';
      const files = [makeFile('src/config.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'TODO / FIXME Security Comment')).toBe(true);
    });

    it('SEC-014: detects disabled SSL/TLS verification (Node.js)', () => {
      const content = 'const opts = { rejectUnauthorized: false };';
      const files = [makeFile('src/http.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Disabled SSL/TLS Verification')).toBe(true);
    });

    it('SEC-014: detects disabled SSL/TLS verification (Python)', () => {
      const content = 'requests.get(url, verify=False)';
      const files = [makeFile('src/client.py', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'Disabled SSL/TLS Verification')).toBe(true);
    });

    it('SEC-015: detects subprocess shell=True (command injection)', () => {
      const content = 'subprocess.call("ls -la", shell=True)';
      const files = [makeFile('src/run.py', content)];
      const findings = analyzeSecrets(files);
      expect(findings.some(f => f.title === 'subprocess shell=True (Command Injection)')).toBe(true);
    });
  });

  describe('file skipping logic', () => {
    it('skips non-code files by extension (.md)', () => {
      const files = [makeFile('README.md', 'api_key = "sk1234567890abcdef";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('skips .txt files', () => {
      const files = [makeFile('notes.txt', 'password = "supersecret123";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('skips .lock files', () => {
      const files = [makeFile('yarn.lock', 'password = "something";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('skips .env.example files', () => {
      const files = [makeFile('.env.example', 'API_KEY = "placeholder12345678";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('skips test fixture files', () => {
      const files = [makeFile('tests/fixtures/config.ts', 'const api_key = "sk1234567890abcdef";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('scans folders whose names only contain "fixtures" or "__mocks__"', () => {
      const files = [
        makeFile('src/fixtures-loader/config.ts', 'const api_key = "sk1234567890abcdef";'),
        makeFile('api/__mocks__real/auth.ts', 'const password = "supersecret123";'),
      ];
      expect(analyzeSecrets(files).map(f => f.file).sort()).toEqual(['api/__mocks__real/auth.ts', 'src/fixtures-loader/config.ts']);
    });

    it('skips __mocks__ files', () => {
      const files = [makeFile('tests/__mocks__/auth.ts', 'const password = "supersecret123";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });

    it('skips its own source file (analyzers/static/secrets)', () => {
      const files = [makeFile('src/analyzers/static/secrets.ts', 'const api_key = "sk1234567890abcdef";')];
      expect(analyzeSecrets(files)).toEqual([]);
    });
  });

  describe('output quality', () => {
    it('masks sensitive values in snippets', () => {
      const files = [makeFile('src/config.ts', 'const api_key = "sk1234567890abcdef";')];
      const findings = analyzeSecrets(files);
      expect(findings.length).toBeGreaterThanOrEqual(1);
      expect(findings[0].snippet).not.toContain('sk1234567890abcdef');
      expect(findings[0].snippet).toContain('*');
    });

    it.each([
      ['a password with symbols', 'const password = "p@ssw0rd!Hunter#2";', 'p@ssw0rd'],
      ['an unquoted AWS key', 'aws_key = AKIAIOSFODNN7EXAMPLE', 'IOSFODNN7EXAMPLE'],
      ['a connection-string password', 'const url = "postgres://admin:S3cr3tDbPass@db:5432/app";', 'S3cr3tDbPass'],
      ['an unquoted GitHub token', `token: ghp_${'a'.repeat(36)}`, 'a'.repeat(36)],
      ['a password on a line another rule also matches', 'eval(x); const password = "p@ss w0rd!!x";', 'p@ss'],
      ['an AWS key glued to other text', 'key=fooAKIAIOSFODNN7EXAMPLE', 'IOSFODNN7EXAMPLE'],
      ['a connection-string password containing @', 'DATABASE_URL=postgres://admin:p@ssw0rdTail@db:5432/app', 'ssw0rdTail'],
    ])('never puts %s in a snippet', (_name, line, secret) => {
      const findings = analyzeSecrets([makeFile('src/config.ts', line)]);
      expect(findings.length).toBeGreaterThanOrEqual(1);
      for (const finding of findings) {
        expect(finding.snippet).not.toContain(secret);
      }
    });

    it('reports a credential line once, by the most specific rule', () => {
      const findings = analyzeSecrets([makeFile('src/config.ts', 'jwt_secret: "shop-api-dev-secret-2024",')]);
      expect(findings.map(f => f.title)).toEqual(['Hardcoded JWT Secret']);
    });

    it('keeps code readable in findings that are not about a credential', () => {
      const [finding] = analyzeSecrets([makeFile('src/run.ts', 'eval("doSomething(userInput)");')]);
      expect(finding.snippet).toBe('eval("doSomething(userInput)");');
    });

    it('truncates very long snippets to 120 chars', () => {
      const longLine = 'const api_key = "' + 'a'.repeat(200) + '";';
      const files = [makeFile('src/config.ts', longLine)];
      const findings = analyzeSecrets(files);
      expect(findings.length).toBeGreaterThanOrEqual(1);
      expect(findings[0].snippet!.length).toBeLessThanOrEqual(120);
    });

    it('reports correct line numbers', () => {
      const content = 'line one\nline two\nconst api_key = "sk1234567890abcdef";\nline four';
      const files = [makeFile('src/config.ts', content)];
      const findings = analyzeSecrets(files);
      expect(findings[0].line).toBe(3);
    });

    it('reports correct file paths', () => {
      const files = [makeFile('src/deep/nested/config.ts', 'const api_key = "sk1234567890abcdef";')];
      const findings = analyzeSecrets(files);
      expect(findings[0].file).toBe('src/deep/nested/config.ts');
    });

    it('includes actionable fix suggestions', () => {
      const files = [makeFile('src/config.ts', 'const api_key = "sk1234567890abcdef";')];
      const findings = analyzeSecrets(files);
      expect(findings[0].fix).toBeDefined();
      expect(findings[0].fix!.length).toBeGreaterThan(0);
    });
  });

  describe('deduplication', () => {
    it('deduplicates same pattern at same file:line', () => {
      const content = 'const api_key = "sk1234567890abcdef"; const password = "supersecret123";';
      const files = [makeFile('src/config.ts', content)];
      const findings = analyzeSecrets(files);
      const uniquePatternLocations = new Map<string, number>();
      for (const f of findings) {
        const patternKey = f.id.split('-').slice(0, 2).join('-');
        const locKey = `${patternKey}:${f.file}:${f.line}`;
        uniquePatternLocations.set(locKey, (uniquePatternLocations.get(locKey) ?? 0) + 1);
      }
      for (const count of uniquePatternLocations.values()) {
        expect(count).toBe(1);
      }
    });

    it('keeps findings from different lines in same file', () => {
      const content = 'const api_key = "sk1234567890abcdef";\nconst other_api_key = "abcdef1234567890xx";';
      const files = [makeFile('src/config.ts', content)];
      const findings = analyzeSecrets(files);
      const apiKeyFindings = findings.filter(f => f.title === 'Hardcoded API Key');
      expect(apiKeyFindings.length).toBe(2);
      expect(apiKeyFindings[0].line).toBe(1);
      expect(apiKeyFindings[1].line).toBe(2);
    });
  });

  describe('multi-file scanning', () => {
    it('scans across multiple files and attributes correctly', () => {
      const files = [
        makeFile('src/a.ts', 'const api_key = "sk1234567890abcdef";'),
        makeFile('src/b.ts', 'eval("code")'),
        makeFile('src/c.ts', 'const clean = true;'),
      ];
      const findings = analyzeSecrets(files);
      const affectedFiles = new Set(findings.map(f => f.file));
      expect(affectedFiles.has('src/a.ts')).toBe(true);
      expect(affectedFiles.has('src/b.ts')).toBe(true);
      expect(affectedFiles.has('src/c.ts')).toBe(false);
    });
  });

  describe('analyzeEnvFiles', () => {
    // Built at runtime so this file holds no credential-looking literal
    const value = 'live' + 'x'.repeat(20);
    let root: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-files-'));
      git('init', '-q');
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('reports a tracked .env key as critical without its value', async () => {
      fs.writeFileSync(path.join(root, '.env'), `PORT=3000\nSTRIPE_SECRET_KEY=${value}\n`);
      git('add', '.env');
      const findings = await analyzeEnvFiles(root);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ severity: 'critical', file: '.env', line: 2, cwe: 'CWE-798' });
      expect(JSON.stringify(findings)).not.toContain(value);
    });

    it('reports an untracked .env that is not gitignored', async () => {
      fs.writeFileSync(path.join(root, '.env.local'), `export API_TOKEN="${value}"\n`);
      expect(await analyzeEnvFiles(root)).toHaveLength(1);
    });

    it('falls back to the root .gitignore outside a git repository', async () => {
      fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
      fs.writeFileSync(path.join(root, '.gitignore'), '.env\n');
      fs.writeFileSync(path.join(root, '.env'), `API_KEY=${value}\n`);
      fs.writeFileSync(path.join(root, '.env.production'), `API_KEY=${value}\n`);
      expect((await analyzeEnvFiles(root)).map(f => f.file)).toEqual(['.env.production']);
    });

    it('stays quiet about a gitignored .env, templates and placeholders', async () => {
      fs.writeFileSync(path.join(root, '.gitignore'), '.env\n');
      fs.writeFileSync(path.join(root, '.env'), `API_KEY=${value}\n`);
      fs.writeFileSync(path.join(root, '.env.example'), `API_KEY=${value}\n`);
      fs.writeFileSync(path.join(root, '.npmrc'), 'AUTH_TOKEN=${NPM_TOKEN}\nPASSWORD=changeme123\n');
      expect(await analyzeEnvFiles(root)).toEqual([]);
    });
  });

  describe('code rules ignore comments and strings (#15)', () => {
    const rule = (path: string, content: string, title: string) =>
      analyzeSecrets([makeFile(path, content)]).filter(f => f.title === title);

    it('does not report eval( in a // comment, a /* */ block or a string', () => {
      const content = [
        '// never call eval(input) here',
        '/* old code:',
        '   eval(req.body.code)',
        '*/',
        'const prompt = "Do not use eval(x) in answers";',
        'const tpl = `run eval(${x}) later`;',
      ].join('\n');
      expect(rule('src/a.ts', content, 'eval() Usage')).toEqual([]);
    });

    it('still reports real eval( calls, on the right line', () => {
      const content = 'const s = "a"; // note\nconst r = eval(req.body.expression);';
      const hits = rule('src/a.ts', content, 'eval() Usage');
      expect(hits.map(f => f.line)).toEqual([2]);
    });

    it('treats # as a comment only in hash-comment languages', () => {
      expect(rule('app.py', '# eval(user_input) is unsafe', 'eval() Usage')).toEqual([]);
      expect(rule('app.ts', 'class A { #x = eval(y) }', 'eval() Usage')).toHaveLength(1);
    });
  });

  describe('SQL built from input (#14)', () => {
    it.each([
      ['+ concatenation', 'const sql = "SELECT * FROM users WHERE name = \'" + req.query.name + "\'";'],
      ['template literal', 'db.all(`SELECT * FROM users WHERE id = ${req.params.id}`)'],
      ['value before the string', 'db.run(prefix + " WHERE id = 1")'],
      ['Python f-string', 'cursor.execute(f"SELECT * FROM users WHERE id = {user_id}")'],
      ['Python % formatting', 'cursor.execute("DELETE FROM t WHERE id = %s" % user_id)'],
      ['Python .format()', 'cursor.execute("SELECT * FROM t WHERE id = {}".format(uid))'],
      ['method call value', 'q("SELECT * FROM t WHERE id = " + getId(req))'],
    ])('flags %s', (_label, line) => {
      expect(sqlBuiltFromInput(line)).toBe(true);
      expect(analyzeSecrets([makeFile('src/db.ts', line)]).some(f => f.cwe === 'CWE-89')).toBe(true);
    });

    it.each([
      ['parameterised', 'db.query("SELECT * FROM users WHERE id = ?", [id])'],
      ['$1 placeholder', 'pool.query("SELECT * FROM users WHERE id = $1", [id])'],
      ['escaped identifier', 'db.all("SELECT * FROM t ORDER BY " + escapeIdentifier(col))'],
      ['library escape', 'conn.query("SELECT * FROM t WHERE n = " + mysql.escape(name))'],
      ['numeric cast in template', 'db.all(`SELECT * FROM t LIMIT ${Number(req.query.n)}`)'],
      ['template with no values', 'db.all(`SELECT * FROM t WHERE active = 1`)'],
      ['SQL in a comment', '// SELECT * FROM t WHERE id = " + id'],
      ['SQL word used as code', "hash.update(name + '\\0' + canonical)"],
    ])('leaves %s alone', (_label, line) => {
      expect(analyzeSecrets([makeFile('src/db.ts', line)]).some(f => f.cwe === 'CWE-89')).toBe(false);
    });
  });

  describe('Node / Express rules (#13)', () => {
    const cwes = (content: string, file = 'src/app.js') =>
      analyzeSecrets([makeFile(file, content)]).map(f => f.cwe);

    it.each([
      ['CWE-78', 'exec with a variable', 'exec(`ls ${req.query.dir}`, cb);', 'exec("ls -la", cb);'],
      ['CWE-78', 'child_process.execSync with concatenation', "child_process.execSync('ping ' + host);", "child_process.execSync('git status');"],
      ['CWE-78', 'require(...).exec', "require('child_process').exec(cmd);", 'const m = pattern.exec(input);'],
      ['CWE-601', 'redirect to a request value', 'res.redirect(req.query.next);', "res.redirect('/login');"],
      ['CWE-601', 'redirect with a status code', 'res.redirect(302, req.body.url);', 'res.redirect(302, safeUrl(req.body.url));'],
      ['CWE-328', 'MD5 hash', "crypto.createHash('md5').update(pw)", "crypto.createHash('sha256').update(pw)"],
      ['CWE-328', 'SHA-1 hash', 'createHash("sha1")', 'createHash("sha512")'],
      ['CWE-327', 'deprecated createCipher', "crypto.createCipher('aes192', key)", "crypto.createCipheriv('aes-256-gcm', key, iv)"],
      ['CWE-327', 'DES cipher', "crypto.createCipheriv('des-ede3-cbc', key, iv)", "crypto.createCipheriv('aes-128-cbc', key, iv)"],
      ['CWE-327', 'ECB mode', "crypto.createCipheriv('aes-128-ecb', key, null)", "crypto.createCipheriv('aes-128-ctr', key, iv)"],
      ['CWE-611', 'XXE via noent', 'libxmljs.parseXml(body, { noent: true });', 'libxmljs.parseXml(body, { noent: false });'],
      ['CWE-614', 'cookie without secure', "res.cookie('sid', token, { httpOnly: true });", "res.cookie('sid', token, { httpOnly: true, secure: true });"],
    ])('%s: flags %s, not the safe form', (cwe, _label, vulnerable, safe) => {
      expect(cwes(vulnerable)).toContain(cwe);
      expect(cwes(safe)).not.toContain(cwe);
    });

    it('reads a cookie options object that spans lines', () => {
      const safe = "res.cookie('sid', token, {\n  httpOnly: true,\n  secure: process.env.NODE_ENV === 'production',\n});";
      const unsafe = "res.cookie('sid', token, {\n  httpOnly: true,\n});\nres.json({ secure: true });";
      expect(cwes(safe)).not.toContain('CWE-614');
      expect(cwes(unsafe)).toContain('CWE-614');
    });

    it('ignores these patterns in comments', () => {
      const content = "// createHash('md5') is weak\n/* res.redirect(req.query.next) */\n// exec(cmd)";
      expect(cwes(content)).toEqual([]);
    });
  });
});
