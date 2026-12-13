"""Contract checks only. No image pulls, compiler executions or hosted receipts."""
from pathlib import Path
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import owned_environment as env
from capture_io import sha


class OrdinaryUserspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.stage = self.root / 'stage'
        self.rust = self.root / 'rust'
        self.registry = self.root / 'registry'
        self.rust.mkdir()
        self.registry.mkdir()
        self.image = 'sha256:' + '4e' * 32
        for name in ('getuid', 'getgid'):
            identity = patch.object(os, name, return_value=1001)
            identity.start()
            self.addCleanup(identity.stop)

    def setup_image(self):
        (self.stage / 'build').mkdir(parents=True)
        (self.stage / 'image').write_text(self.image)

    def test_build_has_no_checkout_context_and_warms_only_a_private_target(self):
        def build(args, **kwargs):
            self.assertIs(kwargs['check'], True)
            if args[1] == 'build':
                self.assertEqual(args, ['docker', 'build', '--iidfile', str(self.stage / 'image'),
                    '--secret', 'id=roots,src=/etc/ssl/certs/ca-certificates.crt', '-'])
                self.assertEqual(sha(kwargs['input']),
                    '4d0b29e5445b3eaaae527f066ced601ed6eb13fa4d1e643e914076d98cc71b45')
                (self.stage / 'image').write_text(self.image + '\n')
            else:
                self.assertEqual(args[args.index(self.image) + 1:], [
                    '/rustup/toolchains/1.97.1-x86_64-unknown-linux-gnu/bin/cargo',
                    'test', '--locked', '--offline', '-p', 'zryna-driver', '--lib',
                    '--no-run', '--config', 'profile.dev.package.sha2.opt-level=3'])
                self.assertNotIn('GITHUB_SHA', args)
                self.assertFalse(any('/evidence' in arg for arg in args))

        with patch.object(subprocess, 'run', side_effect=build) as run:
            env.prepare(self.stage, self.rust, self.registry)
            self.assertEqual(run.call_count, 2)
            with self.assertRaises(FileExistsError):
                env.prepare(self.stage, self.rust, self.registry)
            self.assertEqual(run.call_count, 2)

    def test_collect_keeps_the_real_entrypoint_and_receives_only_selected_inputs(self):
        self.setup_image()
        (self.stage / 'output').mkdir()
        args = env.command(self.stage, self.rust, self.registry, collect=True)
        self.assertEqual(args[:3], ['docker', 'run', '--rm'])
        for flag in ('--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
                     '--security-opt=no-new-privileges=true', 'CARGO_NET_OFFLINE=true',
                     'CARGO_TARGET_DIR=/scratch/target', 'CARGO_INCREMENTAL=0'):
            self.assertIn(flag, args)
        self.assertEqual(args[args.index('--user') + 1], '1001:1001')
        self.assertEqual(args[args.index(self.image) + 1:], [
            'python3', '-B', 'scripts/m5/collect_owned_sanitizer_runtime.py', '--output',
            '/evidence/m5-ordinary-sanitizer-runtime'])
        mounts = [args[i + 1] for i, x in enumerate(args) if x == '--mount']
        self.assertEqual(mounts, [
            f'type=bind,src={env.REPO},dst=/workspace,readonly',
            f'type=bind,src={self.rust},dst=/rustup/toolchains/1.97.1-x86_64-unknown-linux-gnu,readonly',
            f'type=bind,src={self.stage}/build,dst=/scratch',
            f'type=bind,src={self.registry},dst=/scratch/cargo/registry,readonly',
            f'type=bind,src={self.stage}/output,dst=/evidence'])
        inherited = [args[i + 1] for i, x in enumerate(args) if x == '--env' and '=' not in args[i + 1]]
        self.assertEqual(set(inherited), {
            'GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB', 'GITHUB_SHA',
            'GITHUB_REF', 'GITHUB_EVENT_NAME', 'M5_PREFIX_CANDIDATE', 'ImageOS', 'ImageVersion'})

    def test_no_mutable_images_privileged_user_or_alternate_mounts(self):
        self.setup_image()
        for value in ('ubuntu:latest', 'abcd', '--help', self.image + '\nextra', self.image.upper()):
            (self.stage / 'image').write_text(value)
            with self.assertRaises(ValueError):
                env.command(self.stage, self.rust, self.registry, collect=False)
        (self.stage / 'image').write_text(self.image)
        alias = self.root / 'alias'
        alias.symlink_to(self.registry)
        variant = self.root / 'registry,readonly'
        variant.mkdir()
        for invalid in (alias, variant, Path('.'), self.root / 'absent'):
            with self.assertRaises(ValueError):
                env.command(self.stage, self.rust, invalid, collect=False)
        with patch.object(os, 'getuid', return_value=0), self.assertRaises(ValueError):
            env.command(self.stage, self.rust, self.registry, collect=False)

    def test_failed_compile_cannot_become_a_success_or_lose_the_diagnostic(self):
        self.setup_image()

        def fail(*args, **kwargs):
            output = self.stage / 'output' / env.OUTPUT
            output.mkdir()
            (output / 'CAPTURE_FAILURE.json').write_text('{}')
            raise subprocess.CalledProcessError(1, 'docker')

        with patch.object(subprocess, 'run', side_effect=fail), self.assertRaises(subprocess.CalledProcessError):
            env.execute(self.stage, self.rust, self.registry)
        self.assertTrue((self.root / env.OUTPUT / 'CAPTURE_FAILURE.json').is_file())
        with patch.object(subprocess, 'run') as run, self.assertRaises(FileExistsError):
            env.execute(self.stage, self.rust, self.registry)
        run.assert_not_called()

    def test_zero_exit_with_wrong_revision_is_rejected(self):
        self.setup_image()

        def wrong_revision(*args, **kwargs):
            output = self.stage / 'output' / env.OUTPUT
            output.mkdir()
            (output / 'CAPTURE_RESULT.json').write_text(json.dumps({
                'capturePassed': True, 'ordinaryFiveAttemptsSucceeded': True,
                'candidate': 'other', 'checkoutCommit': 'other'}))

        with patch.object(subprocess, 'run', side_effect=wrong_revision), \
                patch.dict(os.environ, {'M5_PREFIX_CANDIDATE': 'current'}), \
                self.assertRaises(ValueError):
            env.execute(self.stage, self.rust, self.registry)
