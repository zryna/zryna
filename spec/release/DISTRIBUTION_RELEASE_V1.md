# Downloadable distribution release v1

[Issue #406](https://github.com/zryna/zryna/issues/406) defines the outer release record and
verification boundary for downloadable prereleases. The source-only `v0.1.0` Developer Preview
belongs to #421. This contract does not authorize a new tag, a beta pilot or a stable release.

## Ownership and dependencies

This contract owns protected candidate/tag workflow identity, release subjects, detached SBOM and
provenance records, signed checksums and notes, reproducibility evidence, immutable asset
publication, verification, and revocation. #422 owns archive assembly, the finite installed
inventory, bundled runtime/provider admission, and the build receipt consumed here. #404 owns the
frozen build-plan execution evidence. Their records are authenticated inputs; this contract does
not redefine them or treat planned work as complete.

The synthetic [package release v1](../package/PACKAGE_RELEASE_V1.md) fixture remains unchanged. Its
small textual materials, unverified fixture signature, and comparison-only reproduction record
are not a production archive, SPDX document, SLSA statement, signature, or publication authority.

## Candidate identity

The protected workflow targets [`v0.2.3`](https://github.com/zryna/zryna/releases/tag/v0.2.3).
Its immutable release envelope records `version: 0.2.3`, `channel: developer-preview` and
`publication: prerelease`. The [publication run](https://github.com/zryna/zryna/actions/runs/34834478150/attempts/1)
checked installed archives on both targets and upgrades from `v0.2.1` (beta) and `v0.2.2`
(Developer Preview). Those results apply to the published bytes at source commit
`0decfd2056a77824003e386fcd78839b5b78d6b9`. A later candidate needs its own evidence.

Every production record binds one annotated tag-object SHA, its full peeled source commit and
tree, `refs/tags/<tag>`, the tagged workflow bytes, source epoch, workflow run ID and attempt, and
every required successful job at the same commit.

The canonical `zryna.release-tag-receipt.v1` is the first protected-workflow handoff. Its producer
accepts only the exact protected tag push context, requires the tag object to point directly to the
release commit, and requires the isolated checkout HEAD to equal that peeled commit. It reads the
tagged `.github/workflows/release.yml` as an ordinary non-executable Git blob and records its size
and SHA-256 identity together with the tag object, commit, tree, and commit epoch. Lightweight or
nested tags, mutable checkout content, wrong workflow refs, and symlink, executable, missing, or
oversized workflow entries are rejected before build or signing work begins. This local Git-object
receipt binds the inputs used by later jobs; repository ruleset enforcement and remote ref
immutability remain separately authenticated hosted checks.

Version 1 retains the three-decimal compiler version grammar. The envelope permits `beta` or
`developer-preview` for `channel` and requires `prerelease` for `publication`. It cannot
represent stable publication. The schema requires one
Windows x64 subject and one Linux x86-64 subject in canonical target order.
The initial qualification hosts are intentionally narrower than the bundled Node runtime's
upstream portability boundary:

| Target | Initial qualification host | Required for each candidate |
| --- | --- | --- |
| `x86_64-unknown-linux-gnu` | Ubuntu 24.04 x86-64 | CLI and Node loader/import audit plus clean-host install/build/run |
| `x86_64-pc-windows-msvc` | Windows Server 2022 x64 with OS UCRT | CLI and Node PE import audit plus clean-host install/build/run |

Node 22.22.1 upstream records separately identify Linux kernel 4.18/glibc 2.28 and Windows
10/Server 2016 as runtime boundaries. They are dependency evidence, not Zryna support claims.
`ubuntu-latest` and `windows-latest` aliases do not establish a stable baseline. Any broader
support requires explicit compiled-CLI and bundled-Node loader audits plus observed clean-host
proof on the named platform.

## Subject and envelope graph

For each target, `subjects` binds the archive, #422 build receipt, detached SPDX SBOM, detached
provenance statement, exported attestation bundle, admitted platform baseline, and two-build
reproduction result. Version 1 requires byte-identical archives: both clean-build digests equal the
published archive digest. A future platform-qualified equivalence rule needs a separately reviewed
schema version and may not silently normalize timestamps or signatures.

Each clean assembly starts from a canonical
[`zryna.distribution-build-input.v1`](../../schemas/zryna-distribution-build-input-v1.schema.json)
record. It binds the exact source commit/tree/epoch and target baseline to authenticated toolchain
identities, #422's canonical `metadata/materials.json` and prepared `metadata/distribution.json`,
the compiled CLI bytes, the architecture receipt, the successful preassembly-gate receipt, and the
distribution recipe. Material entries are not duplicated in this outer handoff: their finite list
is owned by the separately hashed materials record and bound again by the prepared distribution.
The descriptor's `fileCount` counts `materials.json` entries; `archiveFileCount` counts every
regular archive file, including the CLI and metadata, and is at most 512. The former must be lower
than the latter. Neither declared count is evidence by itself: the workflow opens the retained
materials bytes, verifies their digest, schema, exact entries, origins, and count through #422's
authority, and verifies the full distribution inventory before compilation and assembly.
Fixed logical paths keep the handoff independent of runner-private filesystem names. The protected
gate set is recorded at the same source commit; skipped, stale, missing, duplicate, or unsorted
inputs are rejected before assembly.

The prepared distribution digest is embedded into the CLI at compilation. Assembly verifies that
embedded identity against the authenticated prepared input before creating postbuild inventory,
checksums, or a build receipt. The embedded digest is a binding value, not self-authenticating
evidence: the installation route must first authenticate the release/archive and then use it to
verify the prepared distribution record and installed bytes.

The canonical `zryna.source-build-receipt.v1` is identical across the two assemblies. It records
the exact source commit and tree, the exact JSON architecture command, the pinned Rust and Cargo
versions and executable SHA-256 identities, SHA-256 identities of the canonical Git bytes for
`Cargo.lock`, `Cargo.toml`,
`rust-toolchain.toml`, and `zryna.workspace.json`, and the successful empty-diagnostic report. Run
IDs, attempts, URLs, timestamps, runner paths, and randomized evidence are forbidden. Those hosted
identities belong to the separately authenticated preassembly-gate receipt and outer provenance;
they do not enter `metadata/distribution.json` or the compiled distribution digest.
The full canonical gate receipt contains repository/workflow/run identity, source commit, and the
ordered successful required jobs, but not its own path, size, or digest. Its build-input descriptor
holds those values; validation bounds and hashes the retained gate bytes before requiring exact
field-for-field projection, avoiding a self-hash cycle.

These records become evidence only through their protected producers. Against an isolated exact
tagged checkout, `create-source-build-receipt.mjs` derives HEAD/tree and the four input byte
identities from Git and rejects every tracked, untracked, or ignored workspace difference. Tooling
dependencies remain outside that source checkout. Rustup must select the supplied absolute Cargo
and rustc paths from its exact `1.97.1` toolchain; link, reparse, or proxy aliases are rejected.
The producer matches both executable SHA-256 identities before and after execution, rejects Cargo
configuration in its controlled Cargo home and checkout ancestors, removes ambient Cargo/Rust
overrides, and requires the exact full version outputs. It runs the fixed architecture command
offline without a shell and emits a receipt only for its exact empty-diagnostic result. Separately,
`create-preassembly-gates.mjs` uses the protected workflow token to select exactly one successful
manual CI run for the tagged commit, reads the current `main` required-status policy, and retrieves
the exact selected attempt's job and check-run IDs. Every required job must be completed and
successful at that commit and attempt, and the live required context set must exactly equal the
contract set. GitHub requests require identity encoding; responses have a fixed deadline,
prechecked declared length, and a bounded streaming body. A caller-authored JSON document,
matching pair of documents, or serialized empty
diagnostic array is not evidence that either command or hosted run occurred.

#422's embedded graph avoids cycles as follows:

- `metadata/distribution.json` binds source, target, recipe, and material identities;
- `metadata/inventory.json` lists every embedded regular file except itself and
  `metadata/checksums.sha256`;
- `metadata/checksums.sha256` covers every other embedded file, including the inventory, and
  excludes only itself;
- the external build receipt binds the complete archive and embedded inventory digests.

The outer envelope never enters the deterministic archive. The 12 entries in `SHA256SUMS`
cover both archives, both build receipts, both SPDX documents, both provenance statements,
both exported attestation bundles, the release notes and the revocation policy. The other five
release assets are verified separately to avoid self-reference. They are `SHA256SUMS` itself,
its signature `SHA256SUMS.sigstore.json`, the notes signature `RELEASE_NOTES.md.sigstore.json`,
the canonical envelope `zryna-release-envelope-v1.json` and its signature
`zryna-release-envelope-v1.sigstore.json`. GitHub's release
attestation and immutability cover the complete publication inventory, including the detached
bundles.

`assetAllowlist` is the exact sorted union of the 15 artifact paths, the envelope filename and
the envelope signature filename.
No extra release asset, generated source archive, debug file, installer, editor package, native
frontend, credential, or executable outside #422's audited archives is allowed.

## Signing and verification

Signing uses GitHub Actions OIDC with exact issuer
`https://token.actions.githubusercontent.com`. The certificate identity is derived from the record
and must equal:

```text
https://github.com/zryna/zryna/.github/workflows/release.yml@refs/tags/<tag>
```

Consumers verify the immutable GitHub release and local asset, the GitHub artifact attestation
restricted to `zryna/zryna/.github/workflows/release.yml`, each Sigstore bundle against the exact
issuer and identity above, the canonical envelope, every checksum entry, both SBOM/provenance
subject sets, and the installed archive inventory. A wildcard signer identity is not acceptable.

The record validators enforce canonical record shape, cross-field identities,
declared-digest bindings, coverage, ordering, and resource bounds. Shape/projection validation does
not authenticate its caller or a remote run. Only the protected producers above establish the
command and hosted observations, and their outputs remain subject to outer signing and provenance.
The validators do not perform a cryptographic
signature, transparency-log, attestation, SPDX, provenance, archive-byte, or hosted-release
verification. The protected workflow must invoke separately pinned verifiers for those subjects
and record their observed results.

## Protected publication

Release candidate work is read-only with respect to repository contents. Clean builds receive only
`contents: read`. The `admit` job checks the tag and candidate with `contents: read` and
`actions: read`. Only the `evidence` job adds `id-token: write` and `attestations: write`
to sign and attest the verified subjects. Only `publish` receives `contents: write`, plus
`actions: read` to retrieve the exact signed bundle. The tagged workflow builds fresh replicas
and compares them before signing. The protected `binary-release` job verifies and publishes
the signed bundle from that same run and attempt without rebuilding it. The earlier production
candidate receipt authorizes the source and recipe. It does not supply the published archives.

For each release, repository settings must provide an active `refs/tags/v*` ruleset restricting
creation, update, and deletion to an explicitly reviewed maintainer actor; a `binary-release`
environment limited to matching tags with no administrator bypass; and release immutability. The
environment must use an accountable approval configuration supported by the repository and agreed
for release. If required reviewers are configured, their exact actor IDs are reviewed and
self-review is disabled. This contract does not invent an additional external-human approval
prerequisite.

Publication requires the exact annotated tag. The publisher creates a draft or resumes one
only after verifying its identity and every previously uploaded asset. It uploads missing
assets, verifies the complete allowlist, publishes once and checks the published inventory.
An already published release, a lightweight or wrongly peeled tag, wrong commit or tree,
pending or skipped gates, missing attestations, digest drift or extra assets stop publication.

## Recipe admission

The checked-in `zryna.distribution-recipe.v1` records have distinct roles.

| Recipe | Version candidate | Status | Production admission |
| --- | --- | --- | --- |
| [release-recipe-v1.json](../../scripts/distribution/release-recipe-v1.json) | `0.2.3` | `production-accepted` | `allowed` |
| [qualification-recipe-v1.json](../../scripts/distribution/qualification-recipe-v1.json) | `0.2.3` | `qualification-proposal` | `forbidden` |

[Release readiness](../../scripts/distribution-release/check-release-readiness.mjs) requires
the protected tag push, the reviewed source entries and the production recipe with SHA-256
`0f522abd343ba4e3c07a38d93c778fa7a0e30aac2295abe1f075091f6b6d7db1`.
It checks the recipe fields independently of the digest. A successful qualification run
cannot substitute for the exact production candidate receipt from protected `main`.
The [release workflow](../../.github/workflows/release.yml) also requires successful gates
at the tagged commit, matching replicas, installed acceptance and signed evidence.
These checks confer no authority to republish the existing preview or promote it to 1.0.

## Envelope limits

The canonical envelope is limited to 262,144 UTF-8 bytes, 32 nested containers, 1,024 total
containers, and 4,096 total JSON values, all inclusive. The CLI opens a direct regular file,
uses a nonblocking descriptor acquisition on POSIX before confirming regular-file identity,
retains and revalidates that identity, bounds size before allocation, reads at most one byte beyond
the observed size, and rejects mutation during the read. Text depth/container scanning and
iterative in-memory bounds run before JSON parsing, schema validation, or recursive
canonicalization. The in-memory API also measures exact canonical serialized bytes after the
bounded traversal and before schema error construction. This retained read is not a sandbox
against hostile ancestor directories or privileged same-host filesystem mutation.

## Revocation and recovery

Before publication, a failed candidate publishes nothing. After publication, a defective or
compromised release, tag, assets, attestations, and audit history are preserved. The release and
download documentation are marked affected, recommendation stops, and a signed revocation record
names every affected digest. A correction uses a new version and tag. Moving, deleting and
recreating the old tag, replacing an asset, or presenting a documentation edit as compiler
rollback is forbidden.

The checked schemas are the outer
[`zryna.distribution-release.v1`](../../schemas/zryna-distribution-release-v1.schema.json) envelope
and per-target
[`zryna.distribution-build-input.v1`](../../schemas/zryna-distribution-build-input-v1.schema.json)
handoff. Run their independent boundary cases with:

```bash
pnpm release:contract
```
