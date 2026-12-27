# Reproducing the ordinary sanitizer fixture

The Linux preflight job checks two different things. The prefix step observes the
current runner and confirms the refusal path. It runs on the host, and its input
inventory can change when the hosted image changes.

The runtime step exercises five specific attempts. The selected GCC, linker,
inspection tool and fifteen provider files must match the
[reviewed profile](owned_sanitizer_runtime_profile.json). A different Linux
distribution or a newer package with the same name can change their bytes.
Changing the runner label alone cannot select the reviewed inputs.

## How CI prepares the runtime

1. Build [ordinary.Dockerfile](ordinary.Dockerfile) with an empty build context.
   The base is the amd64 manifest of Ubuntu `noble-20260930.1`. The only
   package source is the [Ubuntu snapshot](https://snapshot.ubuntu.com/) at
   `20261008T000000Z`, using the Noble main, updates and security indexes.
   The build mounts the public HTTPS roots temporarily. Apt authenticates
   the indexes and packages. The job logs the recipe digest, package versions
   and local image ID.
2. Populate a fresh Cargo target for this job in that image. The runner mounts
   the checkout, selected Rust toolchain and Cargo registry read-only. The
   compile runs as the runner user with networking disabled. The warm-up
   uses `--no-run`. It has no access to the capture destination.
3. Invoke the [existing collector](collect_owned_sanitizer_runtime.py) in
   the same local image with a separate empty output directory. The collector
   still checks the workflow identity, source tree, exact material bytes and
   compiler inputs before executing a freshly compiled product. The original
   five-minute runtime limit and upload policy apply. Setup has a separate
   14-minute ceiling inside the existing 40-minute job. It covers the pinned
   snapshot download, image build and private compilation. A slow download
   can use the available job time without restarting the compiler checks.
   The runtime still has its own five-minute limit. Failed preparation blocks
   execution and cannot produce a passing observation.
4. Match the checkout and candidate in the result to the workflow before
   accepting it. Paths beneath `/workspace`, `/scratch` and `/evidence` in
   runtime observations are inside the container. Runner image fields identify
   the host. The prefix and runtime inventories describe different environments.

## Acquisition and retry boundaries

Apt resolves the five requested packages against all three signed indexes.
The plan contains 73 rows. Each row binds the snapshot URI, archive name,
byte length and SHA-256 from the index. The recipe checks the digest of the
complete C-locale sorted plan before starting up to four transfers at once.
Each transfer uses the base image's Apt helper with the same public roots
and up to two retries for transient failures. A retry of one archive leaves
completed transfers alone. The entire set must pass SHA-256 verification
again before Apt can install with `--no-download`. There is no shared archive
cache or alternate package source.

The build log reports index, resolution, transfer and installation times.
The host also reports image build and offline warm-up elapsed times, including
failed commands. Only a successful warm-up writes the job-local readiness
digest. Execution checks the same image, recipe, mounted paths, compiler
settings and workflow inputs, including the candidate, checkout and attempt.
This marker prevents accidental use of incomplete preparation. The collector
still validates the evidence independently.

For a snapshot change, inspect the full sorted output of the recipe's
`--print-uris` command inside the pinned base. Compare each package with the
signed index and check the resulting tools and providers against the profile
before reviewing a replacement plan digest. A failed build starts with a
fresh stage on the next job. Compare cold runs separately from in-job retries.

## Checking a change

From a clean commit on Linux, run the following checks.

```sh
python3 -B -m unittest discover -s scripts/m5/tests -p 'test_*.py'
node --test tests/ci-driver-transfer.test.mjs tests/preflight.test.mjs
```

A full capture requires the actual preflight job. Check both uploaded archives
from the same candidate, run and attempt. For the runtime, require a successful
step and `CAPTURE_RESULT.json` with both success fields true, 27 tool records,
six receipts and the case order positive, overrun, positive, overflow, positive.
A failed command or `CAPTURE_FAILURE.json` provides diagnostics only.

If package retrieval fails, inspect the HTTPS and signed-index errors before
retrying. If a file differs, compare the archive version and full file digest
to the profile. Keep the existing approvals in place while reviewing any
proposed change. This isolated C fixture grants no general compiler, loader,
production or release approval.
