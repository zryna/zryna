import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import './beta-pilot-intake.test.mjs';

const read = name => readFileSync(new URL(`../docs/${name}.md`, import.meta.url), 'utf8');
const normalized = text => text.replace(/\s+/g, ' ');

function checkReleaseBoundary(distribution, installation, roadmap) {
  assert.match(distribution, /Status: distribution contract implemented/);
  assert(normalized(distribution).includes('issues/424) remain open'));
  assert.match(installation, /Status: observed for the immutable `v0\.2\.3`/);
  assert.match(installation, /0decfd2056a77824003e386fcd78839b5b78d6b9/);
  assert.match(installation, /67f7d033003689a8cfcb7dc5691df86c85c9e603/);
  for (const [target, extension, digest] of [
    ['x86_64-pc-windows-msvc', 'zip', 'e34c2ea2c4cc0d4d53867926419ffe8fa9aa97254b80aea9df266b815bdd83fc'],
    ['x86_64-unknown-linux-gnu', 'tar.gz', 'b258d45e1eb58a701026ced7c74d03dc74c911c90a5ec7da93c656884a97159f'],
  ]) assert(installation.includes(`${digest}  zryna-0.2.3-${target}.${extension}`));
  assert.match(installation, /exactly `zryna 0\.2\.3`/);
  const upgrades = normalized(installation.split('## Upgrade proof boundary')[1] ?? '');
  assert(upgrades.includes('both hosts then observed `ZRYNA-P4009`'));
  assert(upgrades.includes('No canonical upgrade receipt was produced'));
  assert(upgrades.includes('`v0.2.1` to `v0.2.3` and `v0.2.2` to `v0.2.3`, on both supported public hosts'));
  assert(upgrades.includes("do not qualify the outer portable setup candidate or complete"));
  const beta = normalized(roadmap.split('## M9 — Downloadable Beta Distribution')[1]?.split('## M10')[0] ?? '');
  assert(beta.includes('external pilot and final beta record in #424 remain open'));
  assert(beta.includes('four public v0.2.3 upgrade paths'));
  assert(beta.includes('checkout M2/M3 comparison lane is not installed-distribution evidence'));
}

function retainedInstallationExamples(installation) {
  const recovery = installation.split('\n## Return to a retained installation\n')[1]?.split('\n## ')[0] ?? '';
  const examples = [...recovery.matchAll(/^\x60{3}(sh|powershell)\n([\s\S]+?)^\x60{3}$/gm)];
  assert.deepEqual(examples.map(match => match[1]), ['sh', 'powershell']);
  return { recovery, linux: examples[0][2], windows: examples[1][2] };
}

function checkRetainedInstallation(installation) {
  const { recovery, linux, windows } = retainedInstallationExamples(installation);
  assert.match(linux, /case "\$\{previous_install:-\}" in\s*\/\*\) ;;/);
  assert.match(linux, /CDPATH= cd -P -- "\$previous_install" \|\| exit 1\n  previous_install="\$PWD"/);
  assert.match(linux, /if \[ "\$previous_install" = \/ \]; then/);
  assert.match(linux, /actual_version="\$\("\$previous_install\/bin\/zryna" --version\)"/);
  assert.match(linux, /\[ "\$actual_version" != "zryna \$previous_version" \]/);

  assert.match(windows, /\$previousInstall -notmatch '[^'\n]+'/);
  assert.match(windows, /\[IO\.Path\]::GetFullPath\(\$previousInstall\)/);
  assert.match(windows, /\$previousInstall -eq \[IO\.Path\]::GetPathRoot\(\$previousInstall\)/);
  assert.match(windows, /\$previousExe = Join-Path \$previousInstall 'bin\\zryna\.exe'/);
  assert.match(windows, /\$actualVersion = & \$previousExe --version/);
  assert.match(windows, /\$actualVersion -cne "zryna \$previousVersion"/);

  const scope = normalized(recovery);
  assert.match(scope, /previously authenticated v0\.2\.1 or v0\.2\.2 installation/);
  assert.match(scope, /published withdrawal notice/);
  assert.match(scope, /Preserve both installation directories, your projects, and their outputs/);
  assert.match(scope, /a separate project copy already known to work with the previous compiler/);
}

function checkPilotCommands(pilot) {
  const fixed = pilot.split('\n## Fixed candidate exercise\n')[1]?.split('\n## ')[0] ?? '';
  const examples = [...fixed.matchAll(/^\x60{3}(sh|powershell)\n([\s\S]+?)^\x60{3}$/gm)];
  assert.deepEqual(examples.map(match => match[1]), ['sh', 'powershell'],
    'provide separate commands for Linux and Windows PowerShell');
  const linux = examples[0][2].replace(/\\\n\s+/g, '');
  const windows = examples[1][2];
  assert.match(linux, /compiler="\$setup\/compiler\/bin\/zryna"/);
  assert.match(linux, /practice_parent=\$\(mktemp -d "\$HOME\/Zryna Pilot\.XXXXXX"\)/);
  assert.match(linux, /project="\$practice_parent\/hello"/);
  assert.match(linux, /cd -- "\$practice_parent"/);
  assert.match(linux, /version=\$\("\$compiler" --version\) \|\| exit "\$\?"/);
  assert.match(linux, /"\$compiler" new "\$project" \|\| exit "\$\?"/);

  assert.match(windows, /\$compiler = Join-Path \$setup 'compiler\\bin\\zryna\.exe'/);
  assert.match(windows, /\$practiceParent = Join-Path \$HOME .*\[Guid\]::NewGuid\(\)/);
  assert.match(windows, /\$project = Join-Path \$practiceParent 'hello'/);
  assert.match(windows, /New-Item -ItemType Directory -Path \$practiceParent -ErrorAction Stop/);
  assert.match(windows, /Push-Location -LiteralPath \$practiceParent -ErrorAction Stop/);
  assert.match(windows, /finally \{\s*Pop-Location\b/);
  assert.match(windows, /\$version = & \$compiler --version\n\s*if \(\$LASTEXITCODE -ne 0\)/);
  assert.match(windows, /& \$compiler new \$project\n\s*if \(\$LASTEXITCODE -ne 0\)/);
  for (const [target, name] of [['javascript', 'pilot-m1-js'], ['webassembly', 'pilot-m1-wasm']]) {
    const invocation = `--target ${target} --export main --name ${name}`;
    assert(linux.includes(`"$compiler" run src/main.zry --project-root "$project" ${invocation} || exit "$?"`));
    assert.match(windows, new RegExp(
      `& \\$compiler run src/main.zry --project-root \\$project ${invocation}\\n\\s*if \\(\\$LASTEXITCODE -ne 0\\)`,
    ));
  }
}

function checkPilotBoundary(pilot, setup) {
  const text = normalized(pilot);
  for (const fragment of [
    '**0.1.0-candidate.3**', 'compiler **0.2.3**',
    'language server **0.5.0**', 'editor **0.5.0**',
    'internal review candidate with production admission forbidden',
    'retained Windows candidate.2 invocation',
    'does not supply candidate.3 acceptance evidence',
    'M3 Run remains unavailable',
    'from scalar/M2 Run and from CLI rows',
    'not evidence that an external pilot or beta publication occurred',
    "does not satisfy Issue #424's external participant, clean-host, artifact identity or publication gates",
  ]) assert(text.includes(fragment), fragment);
  checkPilotCommands(pilot);
  assert(normalized(setup).includes('**setup 0.1.0-candidate.3**'));
  assert(normalized(setup).includes('Explicit Run remains limited to scalar and M2'));
  const exercise = setup.split('## Editor exercise')[1]?.split('\n## ')[0] ?? '';
  const step = number => normalized(exercise.split('\n' + number + '. ')[1]?.split(/\n\d+\. /)[0] ?? '');
  assert.match(step(3), /\*\*Zryna: Select Run profile\*\*.*`i32-v1`.*`add`.*`javascript`/,
    'choose the scalar Run profile before selecting add');
  assert.match(step(4), /Run Saved File.*`i32-v1`.*`double`.*`webassembly`/,
    'choose the scalar Run profile again for double');
  assert.match(step(5), /replace `x \+ y` with `x \+ missing`/);
  const m2 = step(6);
  assert.match(m2, /Format the complete file twice.*Save the file\. Start \*\*Zryna: Run Saved File\*\*/);
  assert.match(m2, /Run Saved File.*`control-flow-v1` in \*\*Zryna: Select Run profile\*\*.*`accumulate`.*`javascript`/,
    'choose the M2 Run profile separately from the editor profile');
  assert.match(m2, /Run again with `control-flow-v1`.*`accumulate`.*`webassembly`/,
    'choose the M2 Run profile again for WebAssembly');
}

function checkPilotReport(report) {
  function section(title) {
    const parts = report.split('\n## ' + title + '\n');
    assert.equal(parts.length, 2, title);
    return parts[1].split('\n## ')[0];
  }
  const fixed = section('Installation and fixed workflows');
  assert.deepEqual(fixed.match(/^\| Candidate .*$/gm), [
    '| Candidate install and `--version` | setup / M1 | host | reviewed digests | admitted; expected version | | | |',
    '| Candidate CLI | default M1 | JavaScript | `main()` | `i32 42` | | | |',
    '| Candidate CLI | default M1 | WebAssembly | `main()` | `i32 42` | | | |',
    '| Candidate editor | scalar | JavaScript Run | `add(13, -4)` | `i32 9` | | | |',
    '| Candidate editor | scalar | WebAssembly Run | `double(13)` | `i32 26` | | | |',
    '| Candidate editor | M2 control flow | JavaScript Run | `accumulate(true, 5)` | `i32 10` | | | |',
    '| Candidate editor | M2 control flow | WebAssembly Run | `accumulate(false, 3)` | `i32 -6` | | | |',
    '| Candidate editor | scalar / M2 | format, diagnostic, save | guide exercise | guide observations | | | |',
  ]);

  const m3 = section('Separate installed M3 editor observations');
  assert.match(m3, /M3 Run remains unavailable/);
  assert.match(m3, /^\| Format M3 with a saved import \|.*saved `math\.zry`.*second Format Document request makes no edit\./m);
  assert.match(m3, /^\| M3 diagnostics with a saved import \|.*code and location/m);
  assert.doesNotMatch(m3, /Run Saved File|expect.*i32/);

  const recovery = section('Optional local rollback and removal observations');
  assert(normalized(recovery).includes('record rollback as `not run`'));
  assert(normalized(recovery).includes('Remove only the candidate installation and its dedicated profile.'));
  assert.match(recovery, /^\| Reopen previous setup \|.*previously verified installation/m);
  assert.match(recovery, /^\| Remove candidate setup \|.*separate practice project and any retained outputs remain accessible/m);
}

test('pilot report keeps M3 saved-import and local recovery observations outside the fixed setup rows', () => {
  checkPilotReport(read('BETA_PILOT_REPORT'));
});

test('pilot report rejects changed setup rows, M3 Run and broader removal instructions', () => {
  const report = read('BETA_PILOT_REPORT');
  for (const [before, after] of [
    ['JavaScript | `main()` | `i32 42`', 'JavaScript | `main()` | `i32 41`'],
    ['| Checkout comparison | default M1 |', '| Candidate CLI | default M1 |'],
    ['## Separate installed M3 editor observations\n', ''],
    ["M3 Run remains unavailable", 'M3 Run is available'],
    ['| M3 diagnostics with a saved import |', '| M3 Run |'],
    ['Remove only the candidate installation and its\ndedicated profile.', 'Remove the candidate and practice project.'],
  ]) {
    assert(report.includes(before), before);
    assert.throws(() => checkPilotReport(report.replace(before, after)), before);
  }
});

test('beta release docs retain completed upgrades and open external pilot gates', () => {
  checkReleaseBoundary(read('BETA_DISTRIBUTION'), read('BETA_INSTALLATION'), read('ROADMAP'));
});

test('beta recovery selects only a retained installation and requires its exact version', () => {
  const installation = read('BETA_INSTALLATION');
  checkRetainedInstallation(installation);
  for (const [before, after] of [
    ['case "${previous_install:-}" in', 'case "$PWD" in'],
    ['CDPATH= cd -P -- "$previous_install"', 'CDPATH= cd -- "$previous_install"'],
    ['"$previous_install/bin/zryna" --version', 'zryna --version'],
    ['$previousInstall -eq [IO.Path]::GetPathRoot($previousInstall)', '$false'],
    ['$actualVersion -cne "zryna $previousVersion"', '$false'],
  ]) {
    assert(installation.includes(before), before);
    assert.throws(() => checkRetainedInstallation(installation.replace(before, after)), before);
  }
});

test('Linux recovery preserves physical paths through symlinks and trailing newlines',
  { skip: process.platform !== 'linux' }, (t) => {
    const { linux } = retainedInstallationExamples(read('BETA_INSTALLATION'));
    const root = mkdtempSync(resolve(tmpdir(), 'zryna-retained-installation-'));
    t.after(() => rmSync(root, { recursive: true }));

    const logical = join(root, 'logical');
    const physical = join(root, 'physical\n');
    const trimmed = join(root, 'physical');
    const child = join(physical, 'child');
    const trace = join(root, 'selected');
    mkdirSync(child, { recursive: true });
    for (const [directory, selection] of [
      [logical, 'logical'], [physical, 'physical'], [trimmed, 'trimmed'],
    ]) {
      const bin = join(directory, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'zryna'),
        '#!/bin/sh\n'
        + '[ "$#" = 1 ] && [ "$1" = --version ] || exit 64\n'
        + "printf '%s\\n' " + selection + ' >> "$ROLLBACK_TRACE"\n'
        + "printf '%s\\n' 'zryna 0.2.2'\n",
        { mode: 0o700 });
    }
    const alias = join(logical, 'alias');
    symlinkSync(child, alias, 'dir');

    // Preserve the literal /.. so the shell resolves it after traversing the link.
    const script = linux.replace("previous_install=''", 'previous_install="$ROLLBACK_PATH"');
    assert.notEqual(script, linux);
    function invoke({ path, snippet = script }) {
      return spawnSync('/bin/sh', ['-c', snippet], {
        encoding: 'utf8',
        env: { ROLLBACK_PATH: path, ROLLBACK_TRACE: trace },
      });
    }
    const result = invoke({ path: alias + '/..' });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(result.stdout, 'zryna 0.2.2\n');
    assert.equal(readFileSync(trace, 'utf8'), 'physical\n');
    for (const rejected of [
      { path: '' },
      { path: 'relative' },
      { path: '/.' },
      { path: join(root, 'missing') },
      { path: '', snippet: linux.replace("previous_install=''", 'unset previous_install') },
    ]) {
      const rejectedResult = invoke(rejected);
      assert.equal(rejectedResult.status, 1, rejectedResult.stderr);
      assert.equal(rejectedResult.stdout, '');
      assert.equal(readFileSync(trace, 'utf8'), 'physical\n');
    }
  });

test('pilot kit binds current setup while retaining historical and checkout evidence boundaries', () => {
  checkPilotBoundary(read('BETA_PILOT_KIT'), read('PORTABLE_SETUP'));
});

test('beta documentation regression rejects stale releases and broadened evidence claims', () => {
  const distribution = read('BETA_DISTRIBUTION');
  const installation = read('BETA_INSTALLATION');
  const roadmap = read('ROADMAP');
  const pilot = read('BETA_PILOT_KIT');
  const setup = read('PORTABLE_SETUP');
  for (const [before, after] of [
    ['exactly `zryna 0.2.3`', 'exactly `zryna 0.2.1`'],
    ['No canonical upgrade receipt was produced', 'A passing upgrade receipt was produced'],
    ['do not qualify the outer portable setup', 'qualify the outer portable setup'],
  ]) {
    assert(installation.includes(before));
    assert.throws(() => checkReleaseBoundary(distribution, installation.replace(before, after), roadmap));
  }
  assert.throws(() => checkReleaseBoundary(distribution, installation,
    roadmap.replace('final beta record in #424 remain open', 'final beta record in #424 is complete')));
  for (const [before, after] of [
    ['**0.1.0-candidate.3**', '**0.1.0-candidate.2**'],
    ['retained Windows candidate.2 invocation', 'retained Windows candidate.3 invocation'],
    ['M3 Run remains unavailable', 'M3 Run is supported'],
    ['production admission forbidden', 'production admission permitted'],
    ['"$compiler" --version', '$compiler --version'],
    ['run src/main.zry --project-root "$project"', 'run src/main.zry --project-root $project'],
    ['& $compiler --version', '$compiler --version'],
  ]) {
    assert(pilot.includes(before));
    assert.throws(() => checkPilotBoundary(pilot.replace(before, after), setup));
  }
  for (const [before, after] of [
    ['replace `x + y` with `x + missing`', 'replace `x+y` with `x+missing`'],
    ['Save the file. Start', 'Start'],
    ['**Zryna: Select Run profile**, choose `i32-v1`', '**Zryna: Select Run profile**, choose `control-flow-v1`'],
    ['Choose `i32-v1`, then `double`', 'Choose `double`'],
    ['select `control-flow-v1` in **Zryna: Select Run profile**',
      'select `i32-v1` in **Zryna: Select Run profile**'],
    ['Run again with `control-flow-v1`', 'Run again with the editor profile'],
  ]) {
    assert(setup.includes(before), before);
    assert.throws(() => checkPilotBoundary(pilot, setup.replace(before, after)));
  }
});
