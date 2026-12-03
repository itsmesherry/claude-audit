# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.1] - 2026-12-03

### Changed

- The agentic audit now prompt-caches the whole conversation, not only the
  system prompt and tool list, so earlier turns are read from the cache instead
  of billed again. On a 360-file folder the cache-hit rate went from about 25%
  to about 85%, and the cost per audit from about $0.55 to about $0.33.
- `--max-budget` counts cache reads as a tenth of a token, roughly what they
  cost, so the same budget now buys more turns.

## [0.7.0] - 2026-12-03

### Added

- Static rules for common Node/Express vulnerabilities: shell commands built
  from a variable in `exec`/`execSync` (CWE-78), redirects to a request value
  (CWE-601), MD5/SHA-1 hashes (CWE-328), `createCipher` and DES/RC4/ECB ciphers
  (CWE-327), XML parsing with external entities on (CWE-611), and cookies set
  without `secure` (CWE-614).

### Changed

- The agentic audit can be sent back to work twice (was once) when it tries to
  finish before half its turns and tokens are used with areas left unchecked.
  The push-back now says how many scanned files it has read and which
  directories hold the most unread ones, `get_project_summary` lists files per
  directory, and the prompt asks for 8–10 files per turn. Audits use more
  tokens: on a 360-file folder a run went from about 120k to 260k–300k tokens.
  `--max-budget` still caps it.

### Fixed

- A `finalize_audit` resubmitted unchanged after a push-back could trip the
  repeated-call breaker and lose the whole audit. Finalize calls are now exempt.

## [0.6.2] - 2026-12-03

### Fixed

- The secret scan skipped any path that merely contained `fixtures` or
  `__mocks__` (for example `src/fixtures-loader/`). It now skips only folders
  with exactly those names.
- `eval()`, `dangerouslySetInnerHTML`, `Math.random()` and `shell=True` rules
  no longer fire on text inside comments or strings, such as a prompt that
  mentions `eval(`.
- The SQL injection rule now catches SQL built with `+`, template literals,
  f-strings, `%` and `.format()` in any call or variable, not just inside
  `query(`/`execute(`, and leaves values passed through an escaper
  (`escapeIdentifier`, `mysql.escape`, `Number()`) or placeholders alone.

### Security

- The static scan now checks `.env`, `.env.*`, `.npmrc` and `.pypirc` files that
  git would commit (tracked, or untracked and not gitignored) and reports each
  credential in them as critical. Findings name the variable, never its value,
  and these files are still never sent to the model. Gitignored env files and
  `.env.example`-style templates are left alone.

## [0.6.1] - 2026-12-03

### Fixed

- SARIF rules now use the highest `security-severity` among all findings sharing
  a rule instead of taking the first finding's severity, and each SARIF result
  records its own `severity` in `result.properties`.
- `--max-files`, `--max-file-size`, `--max-turns`, and `--max-budget` now reject
  zero, negative, and non-integer values with exit code 2 instead of silently
  falling back to defaults or negative slices.

### Security

- The agent's `search_code` tool now runs model-supplied regexes in a worker
  with a 500 ms per-file timeout and a 1,000-character pattern cap, so a
  catastrophic pattern can no longer freeze the CLI. A whole search also stops
  after 5 s and returns what it found so far.

## [0.6.0] - 2026-11-29

### Changed

- The agentic audit no longer stops after a few turns while most of its budget
  is left. If Claude submits before half its turns and tokens are used, and its
  own coverage lists areas it did not check, it is asked once to keep going.
  Agentic audits therefore use more tokens: on a 360-file benchmark folder a
  run went from about 27k to about 119k tokens. `--max-budget` still caps it.

### Fixed

- An agentic audit whose last turn both called `finalize_audit` and went over
  `--max-budget` threw the finished audit away and fell back to static results.
  That audit is now kept.

### Security

- The GitHub Action ran `npx claude-audit@latest`, so pinning the action to a
  tag or SHA did not pin the code it ran. It now runs the version in the
  action's own `package.json`.
- The agent's tools no longer send credential files to the Anthropic API.
  `read_file` refuses `.env` (but not `.env.example`), private keys, `.npmrc`,
  `.netrc`, `credentials.json`, files under `.ssh/` or `.aws/` and similar,
  including through a symlink, and `search_code` and `list_files` skip them.
  Tokens and connection-string passwords in other files are masked before
  Claude sees them.

## [0.5.0] - 2026-11-02

### Added

- The agentic audit can dismiss static findings it has read the code for and
  judged false positives, such as `eval(` inside a comment. Dismissed findings
  are left out of the scores and counts, and every report lists them with the
  reason. Critical findings cannot be dismissed, so a repository cannot talk the
  model out of failing a CI run.
- SARIF output (`--output sarif`, written to `.claude-audit/audit-report.sarif`)
  for GitHub code scanning. The GitHub Action uploads it when `upload-sarif` is
  `true`, and sets a `report-sarif` output.
- Findings carry a CWE id where one applies: the static security rules have
  one, and the AI audit can give one. AI findings also say how confident the
  model is. Both show in every report.
- A static finding that the AI audit reports again, at the same line with the
  same CWE and at least the same severity, is shown once, as the AI finding.
- The agentic audit reports its coverage: the areas it checked and the ones it
  did not get to. It appears in the reports and as `coverage` in the JSON.

### Changed

- Agentic audits can report fewer findings than 0.4.0 on the same code,
  because of the dismissals and merged duplicates above. Critical findings are
  never dismissed or downgraded, so the exit code for critical findings is
  unaffected.

## [0.4.0] - 2026-10-13

### Changed

- The terminal report is compact: no banner, no emoji, one block per finding
  and a single summary line. The Markdown report is shorter in the same way,
  and both the Markdown and HTML reports now show warnings.
- Static-only reports score just the categories that have static rules
  (security, quality, dependencies, testing, documentation). Performance and
  architecture used to appear with a fixed 80 that nothing had measured; they
  are now left out unless the AI audit ran, so static scores can differ from
  0.3.0. Asking for one of them with `--static` gives a warning.
- A line that holds a credential is reported once, by the most specific rule,
  instead of once per matching rule.
- The default model is now `claude-sonnet-5-5`. Pass `--model` to use another.
- A category the model does not report on is left out with a warning, instead of
  appearing with a made-up score of 50 or 70. `finalize_audit` now requires
  every requested category, so this should be rare.
- Credentials in code the model quotes are masked the same way as in static
  findings.
- README rewritten, with a demo recorded from a real run on `examples/shop-api`.

### Removed

- The `boxen` dependency.

## [0.3.0] - 2026-10-13

### Security

- Secrets are now masked in every report. Before, a detected password, AWS key,
  GitHub token or database URL was often printed in full in the terminal,
  Markdown, HTML and JSON reports, and sent to Claude with the static findings.
- The agent's file tools no longer follow symlinks or `..` glob patterns out of
  the project, so a repository being audited cannot make the agent read other
  files on the machine.
- Credentials the model quotes in its own findings are masked too.
- The HTML report escapes every value that comes from the model.
- The GitHub Action no longer pastes its inputs into a shell script.

### Fixed

- A failed AI audit (bad API key, network error, out of budget or turns) no
  longer produces a report marked as AI-powered with placeholder scores of 50.
  The report now contains the static results, `aiPowered` is `false`, and the
  reason is given in a new `warnings` field and on stderr.
- `--json` output larger than 64 KB was cut off when piped to another program.
- A typo in `--categories` or `--output` produced an empty report that passed.
  Unknown values are now rejected with exit code 2.
- `--fast` crashed on replies that start with a thinking block (newer models).
- Scores, severities and line numbers from the model are validated, so one
  malformed value can no longer produce `NaN` scores or broken reports.
- The token budget (`--max-budget`) now counts cached tokens too. An audit that
  ran close to the limit before may need a higher `--max-budget`.
- The GitHub Action never produced a report: it wrote to a directory that did
  not exist. It now works, fails when the audit fails, and its summary says
  whether the run was AI or static only.

### Changed

- When a project has more files than `--max-files`, the report says how many
  were left out instead of skipping them silently.
- The package no longer declares a `main` entry. `require('claude-audit')` ran
  the CLI and exited the calling process; this package is a command-line tool,
  not a library.
- Releases are published to npm from GitHub Actions with Trusted Publishing.

## [0.2.2] - 2026-06-01

### Added

- Production-leftovers detection for JavaScript, Python and PHP.

## [0.2.1] - 2026-06-01

### Added

- Production-leftovers detection (debug output and similar left in shipped code).

## [0.2.0] - 2026-06-01

### Added

- Agentic audit mode: Claude investigates the project with read-only tools
  (the default when an API key is set). `--fast` keeps the one-shot mode.
- `--max-turns`, `--max-budget`, `--no-trace` and `--verbose`.

## [0.1.1] - 2026-04-22

### Changed

- Warm amber terminal theme.

## [0.1.0] - 2026-03-15

- First release.

[Unreleased]: https://github.com/itsmesherry/claude-audit/compare/v0.7.1...HEAD
[0.7.1]: https://github.com/itsmesherry/claude-audit/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/itsmesherry/claude-audit/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/itsmesherry/claude-audit/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/itsmesherry/claude-audit/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/itsmesherry/claude-audit/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/itsmesherry/claude-audit/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/itsmesherry/claude-audit/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/itsmesherry/claude-audit/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/itsmesherry/claude-audit/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/itsmesherry/claude-audit/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/itsmesherry/claude-audit/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/itsmesherry/claude-audit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/itsmesherry/claude-audit/releases/tag/v0.1.0
