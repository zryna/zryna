# Local beta pilot report template

Keep this report local until its contents have been reviewed for disclosure. Copy a
blank report for each host and exact candidate. Do not paste source, secrets, access
tokens, user names, private paths, environment dumps or unsanitized logs.

## Candidate and host

| Field | Value |
| --- | --- |
| Date (UTC) | |
| Candidate archive filename | |
| Setup target as recorded in `setup.json` | |
| Outer setup `sourceCommit` / `sourceTree` | / |
| Handoff check (match / blocked, first missing or mismatched field) | |
| Candidate archive SHA-256 (independently supplied / locally calculated) | / |
| `setup.json` SHA-256 (independently supplied / locally calculated) | / |
| Compiler, server, editor versions reported | |
| OS release and CPU architecture | |
| Host type (clean image / existing machine) | |
| Linux GNU toolchain version, if native run attempted | |
| Editor version and isolated profile used, if applicable | |
| Checkout revision, only for repository-local comparison | |

## Installation and fixed workflows

Use `pass`, `fail`, `blocked`, or `not run` for each row. For failures, record the
stable diagnostic code and exit status. Record elapsed time only when measured;
state the measurement method. Keep candidate and checkout results separate.

| Lane | Profile | Target / editor action | Input | Expected | Status | Actual scalar or diagnostic; exit status | Elapsed / method |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Candidate install and `--version` | setup / M1 | host | reviewed digests | admitted; expected version | | | |
| Candidate CLI | default M1 | JavaScript | `main()` | `i32 42` | | | |
| Candidate CLI | default M1 | WebAssembly | `main()` | `i32 42` | | | |
| Candidate editor | scalar | JavaScript Run | `add(13, -4)` | `i32 9` | | | |
| Candidate editor | scalar | WebAssembly Run | `double(13)` | `i32 26` | | | |
| Candidate editor | M2 control flow | JavaScript Run | `accumulate(true, 5)` | `i32 10` | | | |
| Candidate editor | M2 control flow | WebAssembly Run | `accumulate(false, 3)` | `i32 -6` | | | |
| Candidate editor | scalar / M2 | format, diagnostic, save | guide exercise | guide observations | | | |
| Checkout comparison | default M1 | JavaScript | `add(20, 22)` | `i32 42` | | | |
| Checkout comparison | M2 control flow | WebAssembly | `choose(true, 21)` | `i32 42` | | | |
| Checkout comparison | M3 data ownership | JavaScript | `score(2, 3)` | `i32 65` | | | |
| Checkout comparison | M3 data ownership | WebAssembly | `score(2, 3)` | `i32 65` | | | |
| Optional supported Linux host | selected profile | native | documented example | same scalar result | | | |

## Separate installed M3 editor observations

After a matching handoff, use the saved-import example in the
[editor exercise](PORTABLE_SETUP.md#editor-exercise) and select **M3 data ownership**
in the isolated candidate editor profile. M3 Run remains unavailable. Keep these
observations separate from the eight fixed setup rows and the checkout comparison.

| Observation | Expected | Status | Observed result |
| --- | --- | --- | --- |
| Format M3 with a saved import | The editor uses saved `math.zry` within the trusted practice folder. A second Format Document request makes no edit. | | |
| M3 diagnostics with a saved import | Record any diagnostic by code and location in the example. Record absence of diagnostics only if observed. | | |

## Optional local rollback and removal observations

Use [relocation, rollback and removal](PORTABLE_SETUP.md#relocation-rollback-and-removal)
for the verified candidate. Record each step as `pass`, `fail`, `blocked`, or `not run`.
If you have no previously verified setup and dedicated profile, record rollback as
`not run`. Save your work and close the candidate editor normally before removal.
Retain any outputs you want. Remove only the candidate installation and its
dedicated profile. Keep the separate practice project untouched.

| Observation | Expected | Status | Observed result |
| --- | --- | --- | --- |
| Reopen previous setup | The previous editor profile opens with its previously verified installation. Record the reviewed target and digests if available. | | |
| Remove candidate setup | The candidate installation and its dedicated profile are removed. The separate practice project and any retained outputs remain accessible. | | |

Record observations for this host and candidate only. The local report does not
establish independent pilot acceptance, publisher authentication or publication.

## Findings and follow-up

| Field | Value |
| --- | --- |
| Installation or compatibility observation | |
| Diagnostic quality observation (code and location only) | |
| Performance observation and measurement method | |
| Security observation (no exploit details here) | |
| Known limitation encountered | |
| Blocker / follow-up issue URL and disposition | |
| Retest candidate digest and result, if applicable | |

If a problem needs a reproducer, make the smallest synthetic project that shows it.
Request consent before collecting any participant source. Sanitize commands, paths
and logs before filing a public issue. Report suspected vulnerabilities through
the repository's private security channel, not a public issue.

## Local intake

Run `node scripts/portable-setup/pilot-intake.mjs review.json report1.json report2.json`
with private files serialized as `JSON.stringify(value, null, 2) + "\n"`.

- Review format `zryna.beta-pilot-review.v1` selects `source: [commit, tree]`,
  `targets: {target: [archive SHA-256, setup SHA-256]}` for both setup targets,
  a `reviewer` ID, and `hosts: [{id, participant, target, clean}]`. Use distinct
  private 32-digit lowercase hex IDs and set `clean` from reviewed host evidence.
- Report format `zryna.beta-pilot-report.v1` carries `host`, `participant`,
  `target`, observed `source: [commit, tree]`, digest pairs `archive` and `setup`
  in expected/observed order, and `rows`. Use null for unavailable values. If a
  participant never received an expected digest, leave that field null even if
  the reviewer has the digest. Mark installation `blocked` and leave unattempted
  exercises `not run`. For an enrolled host with no conflicting expected digest,
  intake retains the finding as `handoff-blocked` and lists the missing fields
  in `missingExpected`. This report cannot establish coverage or count as a
  duplicate of a report for an identified candidate.
- Row keys in table order are `install`, `cliJs`, `cliWasm`, `scalarJs`,
  `scalarWasm`, `m2Js`, `m2Wasm`, and `editorChecks`. Use `status` and `value`
  for a pass. Pass values are the compiler version string, the expected scalar,
  or true after the combined editor checks. For `fail` and `blocked`, provide
  `code`, `exit`, and repository issue number as `issue`. Unavailable fields are
  null. A `not run` row has only `status`. Record the process exit value exactly
  as observed. Linux accepts 0 through 255. Windows accepts signed and unsigned
  32-bit values. Leave `exit` null when no process ran.

If `zryna new` fails after installation and version verification, keep the
installation result. Record the project creation failure and its exit value
under findings. Mark both dependent CLI rows `blocked` and link the same issue
when available. Neither run command executed, so both CLI exit values are null.

Keep checkout, M3 and recovery observations in the original report. Intake
checks submitted metadata and reports missing clean-host rows. Review participant
provenance, artifacts, findings and publication through their existing gates.
