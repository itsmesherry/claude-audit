import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  filesByDir,
  safeResolve,
  TOOL_EXECUTORS,
  buildToolDefinitions,
  type ToolContext,
  type FinalAuditPayload,
} from '../../../src/analyzers/ai/tools';
import type { ProjectInfo, Finding } from '../../../src/core/types';

function makeCtx(root: string, overrides: Partial<ToolContext> = {}): ToolContext {
  const info: ProjectInfo = {
    name: 'fixture',
    path: root,
    languages: { TypeScript: 1 },
    frameworks: [],
    totalFiles: 1,
    totalLines: 10,
    hasTests: false,
    hasDependencyFile: true,
    dependencyFile: 'package.json',
    dependencies: { lodash: '1.0.0' },
    testFrameworks: [],
    packageManager: 'npm',
  };
  return {
    projectRoot: root,
    projectInfo: info,
    staticFindings: [],
    onFinalize: () => undefined,
    ...overrides,
  };
}

describe('safeResolve — path sandbox', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-audit-sandbox-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('resolves a relative path inside the root', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hi');
    const resolved = safeResolve(root, 'a.txt');
    expect(resolved).toBe(path.resolve(root, 'a.txt'));
  });

  it('rejects traversal with ..', () => {
    expect(safeResolve(root, '../../../etc/passwd')).toBeNull();
  });

  it('rejects absolute paths outside the root', () => {
    expect(safeResolve(root, '/etc/passwd')).toBeNull();
  });

  it('rejects a symlink that points outside the root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-audit-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    fs.symlinkSync(outside, path.join(root, 'linked-dir'));

    expect(safeResolve(root, 'link.txt')).toBeNull();
    expect(safeResolve(root, 'linked-dir/secret.txt')).toBeNull();
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('accepts a symlink that stays inside the root, and names starting with two dots', () => {
    fs.writeFileSync(path.join(root, 'real.txt'), 'hi');
    fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'alias.txt'));
    fs.writeFileSync(path.join(root, '..notes.txt'), 'hi');

    expect(safeResolve(root, 'alias.txt')).toBe(path.join(root, 'alias.txt'));
    expect(safeResolve(root, '..notes.txt')).toBe(path.join(root, '..notes.txt'));
  });

  it('accepts absolute paths inside the root', () => {
    fs.writeFileSync(path.join(root, 'b.txt'), 'hi');
    expect(safeResolve(root, path.join(root, 'b.txt'))).toBe(path.join(root, 'b.txt'));
  });

  it('rejects null-byte smuggling', () => {
    expect(safeResolve(root, 'ok.txt\0/../etc/passwd')).toBeNull();
  });

  it('rejects empty / non-string input', () => {
    expect(safeResolve(root, '')).toBeNull();
    // @ts-expect-error testing runtime guard
    expect(safeResolve(root, 123)).toBeNull();
  });
});

describe('TOOL_EXECUTORS', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-audit-tools-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  describe('list_files', () => {
    it('lists files matching a glob', async () => {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/app.ts'), '1');
      fs.writeFileSync(path.join(root, 'src/lib.ts'), '1');
      fs.writeFileSync(path.join(root, 'readme.md'), '1');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.list_files(ctx, { pattern: 'src/**/*.ts' });
      expect(res.isError).toBe(false);
      expect(res.content).toContain('src/app.ts');
      expect(res.content).toContain('src/lib.ts');
      expect(res.content).not.toContain('readme.md');
    });

    it('excludes node_modules by default', async () => {
      fs.mkdirSync(path.join(root, 'node_modules/foo'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules/foo/index.js'), '1');
      fs.writeFileSync(path.join(root, 'app.ts'), '1');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.list_files(ctx, {});
      expect(res.content).not.toContain('node_modules');
      expect(res.content).toContain('app.ts');
    });

    it('clamps invalid max_results to a finite positive limit', async () => {
      for (const name of ['a.ts', 'b.ts', 'c.ts']) {
        fs.writeFileSync(path.join(root, name), '1');
      }
      const ctx = makeCtx(root);
      const negative = await TOOL_EXECUTORS.list_files(ctx, { max_results: -1 });
      const notFinite = await TOOL_EXECUTORS.list_files(ctx, { max_results: Number.NaN });

      expect(negative.content).toContain('(showing 1)');
      expect(notFinite.content).toContain('a.ts');
      expect(notFinite.content).toContain('b.ts');
      expect(notFinite.content).toContain('c.ts');
    });
  });

  describe('read_file', () => {
    it('returns numbered lines', async () => {
      fs.writeFileSync(path.join(root, 'a.ts'), 'const x = 1;\nconst y = 2;\n');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.read_file(ctx, { path: 'a.ts' });
      expect(res.isError).toBe(false);
      expect(res.content).toContain('const x = 1;');
      expect(res.content).toMatch(/ {4}1\| const x/);
    });

    it('respects line range', async () => {
      const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
      fs.writeFileSync(path.join(root, 'a.ts'), lines);
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.read_file(ctx, { path: 'a.ts', start_line: 3, end_line: 5 });
      expect(res.content).toContain('line 3');
      expect(res.content).toContain('line 5');
      expect(res.content).not.toContain('line 2');
      expect(res.content).not.toContain('line 6');
    });

    it('refuses to read outside the project root', async () => {
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.read_file(ctx, { path: '../../../etc/passwd' });
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/outside project root/i);
    });

    it('refuses files larger than the cap', async () => {
      const big = 'x'.repeat(300 * 1024);
      fs.writeFileSync(path.join(root, 'big.ts'), big);
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.read_file(ctx, { path: 'big.ts' });
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/start_line\/end_line/);
    });

    it('requires a path argument', async () => {
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.read_file(ctx, {});
      expect(res.isError).toBe(true);
    });
  });

  describe('credential files', () => {
    // Built at runtime so the secret scanner does not flag this test file
    const token = 'sk-ant-' + 'x'.repeat(24);

    it('refuses to read .env, keys and files under .ssh, but allows .env.example', async () => {
      fs.writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${token}\n`);
      fs.writeFileSync(path.join(root, 'server.pem'), 'key');
      fs.mkdirSync(path.join(root, '.ssh'));
      fs.writeFileSync(path.join(root, '.ssh/config'), 'Host x');
      fs.writeFileSync(path.join(root, '.env.example'), 'ANTHROPIC_API_KEY=\n');
      const ctx = makeCtx(root);
      for (const p of ['.env', './.env', 'server.pem', '.ssh/config']) {
        const res = await TOOL_EXECUTORS.read_file(ctx, { path: p });
        expect(res.isError).toBe(true);
        expect(res.content).toMatch(/credential file/);
        expect(res.content).not.toContain(token);
      }
      expect((await TOOL_EXECUTORS.read_file(ctx, { path: '.env.example' })).isError).toBe(false);
    });

    it('refuses a harmless-looking symlink that leads to .env', async () => {
      fs.writeFileSync(path.join(root, '.env'), `KEY=${token}\n`);
      fs.symlinkSync(path.join(root, '.env'), path.join(root, 'notes.txt'));
      const res = await TOOL_EXECUTORS.read_file(makeCtx(root), { path: 'notes.txt' });
      expect(res.isError).toBe(true);
      expect(res.content).not.toContain(token);
    });

    it('keeps credential files out of search_code and list_files', async () => {
      fs.writeFileSync(path.join(root, '.env'), `KEY=${token}\n`);
      fs.writeFileSync(path.join(root, 'id_rsa'), `KEY=${token}\n`);
      const ctx = makeCtx(root);
      const search = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'KEY', file_pattern: '{.env,id_rsa}' });
      expect(search.content).not.toContain(token);
      expect(search.content).toMatch(/No matches/);
      const list = await TOOL_EXECUTORS.list_files(ctx, { pattern: '{.env,id_rsa}' });
      expect(list.content).not.toMatch(/\.env|id_rsa/);
    });

    it('masks tokens in ordinary source returned by read_file and search_code', async () => {
      fs.writeFileSync(path.join(root, 'config.ts'), `export const key = "${token}";\n`);
      const ctx = makeCtx(root);
      const read = await TOOL_EXECUTORS.read_file(ctx, { path: 'config.ts' });
      const search = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'key' });
      for (const res of [read, search]) {
        expect(res.content).toContain('config.ts');
        expect(res.content).not.toContain(token);
        expect(res.content).toContain('sk-ant-****');
      }
    });
  });

  describe('search_code', () => {
    it('finds literal matches with file:line format', async () => {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/a.ts'), 'x\neval("bad")\ny');
      fs.writeFileSync(path.join(root, 'src/b.ts'), 'ok');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'eval(' });
      expect(res.isError).toBe(false);
      expect(res.content).toMatch(/src\/a\.ts:2:/);
    });

    it('escapes metacharacters when not in regex mode', async () => {
      fs.writeFileSync(path.join(root, 'a.ts'), 'foo.bar()');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'foo.bar' });
      expect(res.content).toContain('foo.bar');
    });

    it('honours regex mode', async () => {
      fs.writeFileSync(path.join(root, 'a.ts'), 'const x = 1;\nfunction y(){}');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.search_code(ctx, {
        pattern: '^function\\s+\\w+',
        regex: true,
      });
      expect(res.content).toMatch(/a\.ts:2/);
    });

    it('scopes search to file_pattern', async () => {
      fs.mkdirSync(path.join(root, 'src'));
      fs.mkdirSync(path.join(root, 'lib'));
      fs.writeFileSync(path.join(root, 'src/a.ts'), 'TARGET');
      fs.writeFileSync(path.join(root, 'lib/b.ts'), 'TARGET');
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.search_code(ctx, {
        pattern: 'TARGET',
        file_pattern: 'src/**',
      });
      expect(res.content).toContain('src/a.ts');
      expect(res.content).not.toContain('lib/b.ts');
    });

    it('does not search or list files outside the project through a glob', async () => {
      const outside = path.join(path.dirname(root), `${path.basename(root)}-outside.txt`);
      fs.writeFileSync(outside, 'TOPSECRET');
      fs.writeFileSync(path.join(root, 'in.txt'), 'TOPSECRET');
      const ctx = makeCtx(root);

      const search = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'TOPSECRET', file_pattern: '../*.txt' });
      const list = await TOOL_EXECUTORS.list_files(ctx, { pattern: '../*.txt' });
      const inside = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'TOPSECRET' });
      fs.rmSync(outside);

      expect(search.content).not.toContain('outside');
      expect(list.content).not.toContain('outside');
      expect(inside.content).toContain('in.txt:1');
    });

    it('returns error for invalid regex', async () => {
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.search_code(ctx, { pattern: '[unclosed', regex: true });
      expect(res.isError).toBe(true);
    });

    it('stops a catastrophic regex within one second', async () => {
      fs.writeFileSync(path.join(root, 'long.txt'), 'a'.repeat(100 * 1024) + '!');
      const startedAt = Date.now();
      const res = await TOOL_EXECUTORS.search_code(makeCtx(root), {
        pattern: '(a+)+$',
        regex: true,
      });

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/timed out/i);

      fs.writeFileSync(path.join(root, 'safe.txt'), 'safe');
      const recovered = await TOOL_EXECUTORS.search_code(makeCtx(root), {
        pattern: 'safe',
        regex: true,
      });
      expect(recovered.isError).toBe(false);
      expect(recovered.content).toContain('safe.txt:1');
    }, 3000);

    it('stops the whole search at the overall deadline and says so', async () => {
      fs.writeFileSync(path.join(root, 'a.txt'), 'MATCH');
      fs.writeFileSync(path.join(root, 'b.txt'), 'MATCH');
      // First call sets the deadline; every later call is past it, so only one file is searched.
      let calls = 0;
      const now = jest.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? 0 : 60_000));
      try {
        const res = await TOOL_EXECUTORS.search_code(makeCtx(root), { pattern: 'MATCH' });
        expect(res.isError).toBe(false);
        expect(res.content).toMatch(/Search stopped after 5 s/);
      } finally {
        now.mockRestore();
      }
    });

    it('rejects regex patterns above the character limit', async () => {
      const res = await TOOL_EXECUTORS.search_code(makeCtx(root), {
        pattern: 'a'.repeat(1001),
        regex: true,
      });

      expect(res.isError).toBe(true);
      expect(res.content).toMatch(/character limit/i);
    });

    it('clamps invalid max_matches to a finite positive limit', async () => {
      fs.writeFileSync(path.join(root, 'a.txt'), 'MATCH');
      fs.writeFileSync(path.join(root, 'b.txt'), 'MATCH');
      const ctx = makeCtx(root);
      const negative = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'MATCH', max_matches: -1 });
      const notFinite = await TOOL_EXECUTORS.search_code(ctx, { pattern: 'MATCH', max_matches: Number.NaN });

      expect(negative.content).toMatch(/Found 1\+ match/);
      expect(notFinite.content).toContain('a.txt:1');
      expect(notFinite.content).toContain('b.txt:1');
    });
  });

  describe('get_project_summary & get_static_findings', () => {
    it('returns summary', async () => {
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.get_project_summary(ctx, {});
      expect(res.content).toContain('fixture');
      expect(res.content).toContain('TypeScript');
    });

    it('reports absence of static findings', async () => {
      const ctx = makeCtx(root);
      const res = await TOOL_EXECUTORS.get_static_findings(ctx, {});
      expect(res.content).toMatch(/No static-analysis findings/);
    });

    it('groups static findings by category', async () => {
      const findings: Finding[] = [
        { id: 'SEC-1', category: 'security', severity: 'high', title: 'eval use', description: 'x' },
        { id: 'DEP-1', category: 'dependencies', severity: 'medium', title: 'outdated', description: 'x' },
      ];
      const ctx = makeCtx(root, { staticFindings: findings });
      const res = await TOOL_EXECUTORS.get_static_findings(ctx, {});
      expect(res.content).toContain('[security]');
      expect(res.content).toContain('[dependencies]');
      expect(res.content).toContain('eval use');
      // #numbers index into staticFindings so finalize_audit can dismiss one
      expect(res.content).toContain('#1 [high] eval use');
      expect(res.content).toContain('#2 [medium] outdated');
    });
  });

  describe('finalize_audit', () => {
    it('invokes onFinalize with the payload', async () => {
      let received: FinalAuditPayload | null = null;
      const ctx = makeCtx(root, {
        onFinalize: (p) => { received = p; },
      });
      const payload: FinalAuditPayload = {
        security: { score: 80, summary: 'ok', findings: [] },
      };
      const res = await TOOL_EXECUTORS.finalize_audit(ctx, payload as Record<string, unknown>);
      expect(res.isError).toBe(false);
      expect(received).toEqual(payload);
    });
  });
});

describe('buildToolDefinitions', () => {
  it('produces one definition per executor', () => {
    const defs = buildToolDefinitions();
    const defNames = defs.map(d => d.name).sort();
    const execNames = Object.keys(TOOL_EXECUTORS).sort();
    expect(defNames).toEqual(execNames);
  });

  it('each tool has an input_schema', () => {
    for (const d of buildToolDefinitions()) {
      expect(d.input_schema).toBeDefined();
      expect(d.input_schema.type).toBe('object');
    }
  });

  describe('filesByDir', () => {
    it('lists the fullest directories first and counts the rest', () => {
      const paths = ['a.ts', 'routes/x.js', 'routes/y.js', 'routes/z.js', 'lib/q.js', 'lib/r.js', 'db/s.js'];
      expect(filesByDir(paths, 2)).toBe('routes (3), lib (2), and 2 more directories');
      expect(filesByDir(['a.ts'])).toBe('(root) (1)');
    });
  });
});
