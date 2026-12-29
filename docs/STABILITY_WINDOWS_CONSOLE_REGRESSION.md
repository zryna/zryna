# Native Windows console cancellation regression

This local, opt-in regression exercises the stability executor with real Ctrl+C
input on Windows x86-64. The portable Windows fixtures in the
[stability evidence guide](STABILITY_EVIDENCE_PREPARATION.md) dispatch Node
signal-handler events. This exercise covers how the same executor reacts to
input from Windows itself.

The helper creates a new headless pseudoconsole and atomically starts the fixed
Node fixture in a fresh unnamed Job Object. It waits for the supervisor, child
and grandchild to be live, then writes one Ctrl+C byte to the pseudoconsole's
private input pipe. The helper stays outside that console. The job is configured
to terminate its own processes when its last handle closes.
[Windows pseudoconsoles](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session)
[Atomic process creation in a Windows job](https://devblogs.microsoft.com/oldnewthing/20230209-00/?p=107812%2F)

## Run in an owned fixture

Use the pinned Windows Node 22.22.1 executable, native PowerShell, and native Git
on `PATH`. Configure
`ZRYNA_WINDOWS_CONSOLE_FIXTURE_ROOT` as a new directory on `D:` owned by the
current user. Disable ACL inheritance on that root and grant only that user
inheritable full control. Set `ZRYNA_WINDOWS_CONSOLE_PWSH` to an absolute path to
`pwsh.exe`. From the checkout, run the following with the pinned Node path in
`$PinnedNode`.

```powershell
& $PinnedNode --test tests/stability-gates-windows-console.test.mjs
```

The test refuses a root with inherited or broader permissions before launching
the console helper. It creates a private test directory under the admitted root
and verifies that an inherited ACL is rejected. An incomplete run preserves its
test directory for diagnosis. The test is skipped outside Windows or without an
explicit fixture root.

## Observed result and proof boundary

Both tests passed on native Windows x86-64 with pinned Node. The executor and
collector reported `SIGINT` and `ECANCELED`, a null child exit code, and process
exit status 130. The executor job went from five processes to zero and restored
its signal handlers. The collector job went from seven processes to zero.

The collector runs its real CLI against a synthetic Git checkout with an owned
first gate. A process trace confirms the exact gate command and that no later
gate starts. The test verifies that `interruption.json` binds the unchanged
checkout and the original stdout and stderr sizes and hashes. No qualifying
receipt is written, and the lane receipt validator rejects the journal.

A CI service forcibly ending a job or host can prevent in-process handlers and
journal writes from running. That case still requires an independent observer
whose lifetime extends beyond the terminated tree. This local regression covers
handled interruption and its evidence boundary. Candidate conformance requires
the exact-source supported-platform matrix.
