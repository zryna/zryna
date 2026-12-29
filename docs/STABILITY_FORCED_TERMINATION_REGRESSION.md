# Local Windows forced collector termination regression

This opt-in fixture exercises the [#418](https://github.com/zryna/zryna/issues/418)
collector under a local hard stop. Use the same pinned tools and private, current-user
`D:` ACL root as the [Windows console regression](STABILITY_WINDOWS_CONSOLE_REGRESSION.md).
The source copy and fixture must be dedicated to this run. The forced case is disabled
unless `ZRYNA_WINDOWS_FORCE_TERMINATION` is set to `1`.

## Observe the forced stop

The native helper creates an unnamed job and atomically starts the fixed collector inside it.
The first gate is synthetic and remains active until stopped. The helper verifies membership
of the original process and that the observer remains outside the job. It terminates the
collector through its original process handle and waits for the fixed exit code
`0xe4180002`. Only then does it stop the remaining members through its private job handle.
This order keeps the collector from reacting to descendant shutdown and writing a journal.
The helper verifies that the job is empty while the original job handle is still open.
It uses no PID lookup, console input, or process-group broadcast for this case.

The observer checks the unchanged synthetic Git source, one exact gate launch and the empty
collector log directory. It requires the absence of the qualifying receipt and graceful
interruption journal. A failed observation preserves the task-local fixture for inspection.

## Run

On WSL or Linux, the observer's negative controls require only pinned Node and Git. The
test supplies synthetic records and sends no process signals.

```sh
node --test tests/stability-gates-forced-observer.test.mjs
```

From the dedicated native checkout with the
private root and absolute PowerShell path already configured, use the pinned Node executable.

```powershell
$env:ZRYNA_WINDOWS_FORCE_TERMINATION = '1'
try {
    & $PinnedNode --test --test-name-pattern 'private Windows Job force termination' tests/stability-gates-windows-console.test.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Forced collector fixture failed' }
} finally {
    Remove-Item Env:ZRYNA_WINDOWS_FORCE_TERMINATION
}
```

Verify that the named test executed with zero skips and reported live descendants after the
collector exit and zero job members after the job stop. The PowerShell helper remains on the
same host. CI runner or VM termination still requires an observer that survives the host and
binds the actual termination and retained records to the exact hosted run, attempt and source.
The fixture supplies local cleanup and evidence-withholding observations.

## Local observation

The fixture at `558ce16c095848677a4363034f5b82260bcdd24d` ran on Windows x64
10.0.26300 with Node 22.22.1 and PowerShell 7.7.0. All four tests passed with
zero skips, including the observer controls and both Ctrl+C paths. The executor
and collector each exited with status 130. Their private jobs dropped from five
and seven members respectively to zero.

During the forced run the job had seven members before the stop. The original
collector exited with the requested code, two members were still active, and
the job reached zero members before the last handle closed. Only the first
gate had started. Neither a receipt nor an interruption journal existed,
and the source snapshot matched. The private parent was empty after cleanup.

The Linux run exercised the observer controls and skipped the three Windows
fixtures. These observations do not qualify a release or an interrupted hosted run.
