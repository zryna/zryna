"""Build a private userspace for one reviewed Linux fixture. No host package changes."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

sys.dont_write_bytecode = True
from capture_io import Directory, REPORT_LIMIT, parse_json, read, sha
from collect_ordinary_sanitizer_prefix import REPO, context
from owned_compile import OVERRIDES, RUST, rust_tools

RECIPE = REPO / 'scripts/m5/ordinary.Dockerfile'
ROOTS = '/etc/ssl/certs/ca-certificates.crt'
TOOLCHAIN = '/rustup/toolchains/' + RUST
OUTPUT = 'm5-ordinary-sanitizer-runtime'
CONTEXT = ('GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB',
           'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_EVENT_NAME', 'M5_PREFIX_CANDIDATE',
           'ImageOS', 'ImageVersion')
WARM = (TOOLCHAIN + '/bin/cargo', 'test', '--locked', '--offline', '-p', 'zryna-driver',
        '--lib', '--no-run', '--config', 'profile.dev.package.sha2.opt-level=3')
COLLECT = ('python3', '-B', 'scripts/m5/collect_owned_sanitizer_runtime.py',
           '--output', '/evidence/' + OUTPUT)


def bind(source, target, *, writable=False):
    path = Path(source)
    if (not path.is_absolute() or not path.is_dir() or path.resolve(strict=True) != path
            or any(c in str(path) for c in ',"\n\r')):
        raise ValueError('expected a canonical fixture directory')
    value = f'type=bind,src={path},dst={target}'
    return ['--mount', value if writable else value + ',readonly']


def image_id(stage):
    value = read(stage / 'image', 80).decode('ascii').removesuffix('\n')
    if not re.fullmatch('sha256:[0-9a-f]{64}', value):
        raise ValueError('expected the local build image ID')
    return value


def binding(stage, sysroot, registry, recipe, image):
    fields = [str(stage), str(sysroot), str(registry), sha(recipe), image, WARM, OVERRIDES,
              {name: os.environ[name] for name in CONTEXT}]
    return sha(json.dumps(fields, sort_keys=True).encode()).encode('ascii')


def timed(label, args, **kwargs):
    start = time.monotonic()
    try:
        subprocess.run(args, check=True, **kwargs)
    finally:
        print(f'Ordinary fixture {label} elapsed {time.monotonic() - start:.3f}s', flush=True)


def command(stage, sysroot, registry, *, collect, image):
    if os.getuid() == 0 or os.getgid() == 0:
        raise ValueError('the ordinary fixture requires an unprivileged runner')
    args = ['docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
            '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
            '--user', f'{os.getuid()}:{os.getgid()}', '--workdir', '/workspace',
            '--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777']
    args += bind(REPO, '/workspace')
    args += bind(sysroot, TOOLCHAIN)
    args += bind(stage / 'build', '/scratch', writable=True)
    args += bind(registry, '/scratch/cargo/registry')
    settings = {**OVERRIDES, 'HOME': '/scratch/home', 'LANG': 'C.UTF-8',
                'RUSTUP_HOME': '/rustup', 'PATH': TOOLCHAIN + '/bin:/usr/bin:/bin',
                'CARGO_HOME': '/scratch/cargo', 'CARGO_TARGET_DIR': '/scratch/target',
                'CARGO_NET_OFFLINE': 'true'}
    if collect:
        args += bind(stage / 'output', '/evidence', writable=True)
        settings['RUNNER_TEMP'] = '/evidence'
        for name in CONTEXT:
            args += ['--env', name]
    else:
        settings['RUSTC'] = TOOLCHAIN + '/bin/rustc'
    for key, value in settings.items():
        args += ['--env', key + '=' + value]
    if image != image_id(stage):
        raise ValueError('ordinary fixture image changed')
    return [*args, image, *(COLLECT if collect else WARM)]


def prepare(stage, sysroot, registry):
    stage.mkdir(mode=0o700)
    for name in ('build', 'build/home', 'build/cargo', 'build/cargo/registry', 'build/target'):
        (stage / name).mkdir(mode=0o700)
    recipe = read(RECIPE, 8192)
    # Stdin carries only the recipe. Neither the checkout nor a credentials directory
    # is part of the build context. The public certificate bundle is a build mount.
    timed('build', ['docker', 'build', '--iidfile', str(stage / 'image'),
                    '--secret', 'id=roots,src=' + ROOTS, '-'], input=recipe)
    image = image_id(stage)
    print('Ordinary fixture recipe', sha(recipe), 'image', image, flush=True)
    # Populate a new job-local target. The collector checks the full Cargo inputs
    # again and compiles its own product. No test executable is selected here.
    ready = binding(stage, sysroot, registry, recipe, image)
    timed('warm-up', command(stage, sysroot, registry, collect=False, image=image))
    with Directory(stage) as held:
        held.write('ready', ready)


def execute(stage, sysroot, registry):
    image = image_id(stage)
    expected = binding(stage, sysroot, registry, read(RECIPE, 8192), image)
    if read(stage / 'ready', len(expected)) != expected:
        raise ValueError('mismatched ordinary fixture preparation')
    destination = stage.parent / OUTPUT
    if os.path.lexists(destination):
        raise FileExistsError(destination)
    output = stage / 'output'
    output.mkdir(mode=0o700)
    print('Ordinary fixture image', image, flush=True)
    try:
        subprocess.run(command(stage, sysroot, registry, collect=True, image=image), check=True)
    finally:
        # Preserve the collector's diagnostic directory on failure as well.
        captured = output / OUTPUT
        if os.path.lexists(captured):
            with Directory(captured) as held:
                held.check()
                if os.path.lexists(destination):
                    raise FileExistsError(destination)
                captured.rename(destination)
    with Directory(destination) as held:
        result = parse_json(held.read('CAPTURE_RESULT.json', REPORT_LIMIT))
        if (result['capturePassed'] is not True or result['ordinaryFiveAttemptsSucceeded'] is not True
                or result['candidate'] != os.environ['M5_PREFIX_CANDIDATE']
                or result['checkoutCommit'] != os.environ['GITHUB_SHA']):
            raise ValueError('incomplete or mismatched ordinary runtime capture')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('step', choices=('prepare', 'execute'))
    args = parser.parse_args()
    context()
    temporary = Path(os.environ['RUNNER_TEMP'])
    stage = temporary / 'm5-ordinary-userspace'
    registry = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo')) / 'registry'
    sysroot = rust_tools()['sysroot']
    with Directory(temporary) as parent:
        if args.step == 'prepare':
            prepare(stage, sysroot, registry)
        else:
            for key, value in OVERRIDES.items():
                if os.environ.get(key) != value:
                    raise ValueError('expected the reviewed compiler profile')
            execute(stage, sysroot, registry)
        parent.check()


if __name__ == '__main__':
    main()
