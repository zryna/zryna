"""Exercise the recipe's transfer and install decisions with local stand-ins."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


@unittest.skipUnless(sys.platform == 'linux', 'Linux fixture')
class OrdinarySnapshotTests(unittest.TestCase):
    def exercise(self, fault):
        dockerfile = Path(__file__).resolve().parents[1] / 'ordinary.Dockerfile'
        body = dockerfile.read_text().split("<<'PREPARE'\n")[1].split('\nPREPARE')[0]
        # Use the actual shell control flow with no package manager or host paths.
        body = body[body.index('phase() {'):body.index('dpkg-query')]
        pin = body.split("echo '")[1].split(' ')[0]
        plan = ''.join(f"'https://example.invalid/{x}' {x}.deb 1 SHA256:{digest(x)}\n"
                       for x in ('a', 'b'))
        body = (body.replace(pin, digest(plan))
                .replace('/tmp/ordinary.', './ordinary.')
                .replace('cd /var/cache/apt/archives', 'mkdir partial')
                .replace('chown _apt partial', 'test -d partial')
                .replace('/usr/lib/apt/apt-helper', './download'))
        self.assertNotIn('/var/', body)
        self.assertNotIn('/usr/', body)
        self.assertNotIn('apt-get', body)
        setup = """
set -eu
export LC_ALL=C
apt_fixture() {
    case "$1" in
        update) test "$fault" != index ;;
        --print-uris) cat plan ;;
        --no-download) test -f a.deb && test -f b.deb && touch installed ;;
        *) exit 2 ;;
    esac
}
"""
        worker = """#!/bin/sh
set -eu
test "$4" = Acquire::Retries=2
test "$5" = download-file
test "$fault" != unavailable || exit 1
name=${6##*/}
if test "$name" = a && test "$fault" = wrong; then name=x; fi
printf %s "$name" > "$7"
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'plan').write_text(plan + ('extra\n' if fault == 'plan' else ''))
            (root / 'download').write_text(worker)
            (root / 'download').chmod(0o700)
            result = subprocess.run(['sh', '-c', setup + body], cwd=root, capture_output=True,
                                    env={'fault': fault, 'PATH': '/usr/bin:/bin'}, timeout=10)
            self.assertEqual(result.returncode == 0, not fault, result.stderr)
            self.assertEqual((root / 'installed').exists(), not fault)

    def test_only_verified_complete_set_reaches_offline_install(self):
        for fault in ('', 'index', 'plan', 'unavailable', 'wrong'):
            with self.subTest(fault=fault):
                self.exercise(fault)
