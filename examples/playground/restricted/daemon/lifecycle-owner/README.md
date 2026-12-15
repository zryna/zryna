# Private Linux lifecycle mount checks

The observer compares the host root with the three Docker file mounts for
`/etc/hostname`, `/etc/hosts` and `/etc/resolv.conf`. It accepts a single
writable, unrebased ext4 root. The original `/dev/root` source keeps its
observed device. The additional layout uses the exact source
`/dev/mapper/cow-root` on `252:0`. Other mapper names and devices are outside
this observation.

For both layouts, all three file bases must match the host filesystem, source
and device. The observer also checks the container-specific paths, covering
mounts, retained directory and file identities, and the existing null masks.
The report keeps the original backing labels. A source label alone cannot
establish file ownership or confirm cleanup.

Run the mount tests from the repository root with
`python -I -B -m unittest discover -s examples/playground/restricted/daemon/lifecycle-owner -p test_mounts.py`.
The second layout is modeled from the earlier fixture. File metadata in these
tests is synthetic. Only a separate live run can record the actual backing,
application steps and cleanup. Keep failed observations with their original
revision.
