use serde_json::Value;
use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic::{AtomicU64, Ordering},
    thread,
};
use zryna_driver::{ArtifactOutputRoot, DataOwnershipBuildRequest, TargetSelection};
static NEXT: AtomicU64 = AtomicU64::new(0);
pub fn registry() -> Value {
    serde_json::from_str(include_str!("../../../../tests/m3-conformance-v1.json"))
        .expect("public M3 fixture invariant")
}
struct FixtureDirectory(PathBuf);
impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn checkout_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().expect("public M3 checkout")
}
fn bundle_path(root: &Path, stem: &str, command: &str) -> PathBuf {
    root.join(".zryna/out").join(format!("{stem}.{command}"))
}
pub struct Case {
    pub root: PathBuf,
    pub source: String,
    pub stem: String,
    pub node: PathBuf,
    _fixture: FixtureDirectory,
}
impl Case {
    pub fn new(fixture: &str) -> Self {
        let root = checkout_root();
        let stem =
            format!("m3_public_{}_{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let cache = root.join(".zryna/cache");
        for parent in [root.join(".zryna"), cache.clone()] {
            fs::create_dir_all(&parent).expect("public M3 fixture parent");
            assert_eq!(parent.canonicalize().expect("public M3 fixture parent"), parent);
        }
        let output_is_absent = |command| {
            fs::symlink_metadata(bundle_path(&root, &stem, command))
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        };
        assert!(["build", "run"].into_iter().all(output_is_absent), "stale public M3 output");
        let directory = cache.join(&stem);
        fs::create_dir(&directory).expect("fresh public M3 fixture directory");
        let directory = FixtureDirectory(directory);

        let reg = registry();
        let fixtures = reg["fixtures"].as_array().expect("public M3 fixtures");
        let find = |id: &str| fixtures.iter().find(|f| f["id"] == id).expect("M3 fixture");
        let copy = |entry: &Value, name: &str| {
            let source = entry["path"].as_str().expect("public M3 fixture path");
            fs::copy(root.join(source), directory.0.join(name)).expect("copy public M3 fixture");
        };
        let entry = find(fixture);
        copy(entry, "main.zry");
        if let Some(dependency) = entry["dependency"].as_str() {
            copy(find(dependency), "math.zry");
        }
        let source = format!(".zryna/cache/{stem}/main.zry");
        Self { root, source, stem, node: node_executable(), _fixture: directory }
    }
    pub fn bundle(&self, command: &str) -> PathBuf {
        bundle_path(&self.root, &self.stem, command)
    }
    pub fn run(&self, command: &str, target: &str, extra: &[String]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_zryna"))
            .args([
                command,
                &self.source,
                "--profile",
                "data-ownership-v1",
                "--target",
                target,
                "--name",
                &self.stem,
                "--json",
                "--root",
            ])
            .arg(&self.root)
            .arg("--node")
            .arg(&self.node)
            .args(extra)
            .output()
            .expect("public M3 fixture invariant")
    }
    pub fn request(&self, targets: TargetSelection) -> DataOwnershipBuildRequest {
        DataOwnershipBuildRequest {
            workspace_root: self.root.clone(),
            entrypoint: self.source.clone(),
            artifact_stem: self.stem.clone(),
            targets,
            node_runtime: self.node.clone(),
        }
    }
    pub fn clear(&self, command: &str) {
        fs::remove_dir_all(self.bundle(command)).expect("public M3 fixture invariant");
    }
}
impl Drop for Case {
    fn drop(&mut self) {
        for command in ["build", "run"] {
            let _ = fs::remove_dir_all(self.bundle(command));
        }
    }
}
pub fn successful(output: &Output) -> Value {
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).expect("public M3 fixture invariant");
    assert_eq!(value["ok"], true);
    value
}
pub fn invocation(case: &Value) -> Vec<String> {
    let mut result = vec![
        "--export".to_owned(),
        case["export"].as_str().expect("public M3 fixture invariant").to_owned(),
    ];
    result.extend(
        case["arguments"]
            .as_array()
            .expect("public M3 fixture invariant")
            .iter()
            .map(|arg| format!("--arg=i32:{arg}")),
    );
    result
}
pub fn inventory(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn visit(root: &Path, dir: &Path, result: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(dir).expect("public M3 fixture invariant") {
            let path = entry.expect("public M3 fixture invariant").path();
            if path.is_dir() {
                visit(root, &path, result);
            } else {
                result.insert(
                    path.strip_prefix(root)
                        .expect("public M3 fixture invariant")
                        .to_string_lossy()
                        .replace('\\', "/"),
                    fs::read(path).expect("public M3 fixture invariant"),
                );
            }
        }
    }
    let mut result = BTreeMap::new();
    visit(root, root, &mut result);
    result
}
pub fn node_executable() -> PathBuf {
    let executable = if cfg!(windows) { "node.exe" } else { "node" };
    let node = ["ZRYNA_TEST_NODE", "NODE"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .chain(
            env::var_os("PATH")
                .into_iter()
                .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
                .map(move |directory| directory.join(executable)),
        )
        .find(|path| path.is_file())
        .expect("Node.js must be installed")
        .canonicalize()
        .expect("Node.js executable must canonicalize");
    let version = Command::new(&node).arg("--version").output().expect("Node probe must start");
    assert!(version.status.success());
    assert!(matches!(version.stdout.as_slice(), b"v22.22.1\n" | b"v22.22.1\r\n"));
    assert!(version.stderr.is_empty());
    node
}

static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
pub fn guard() -> std::sync::MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn for_each_valid_case(cases: &[Value], check: impl Fn(&Value, &Case) + Sync) {
    let cores = thread::available_parallelism().ok().map(std::num::NonZeroUsize::get);
    let threads = env::var_os("RUST_TEST_THREADS");
    let pair = pairing_allowed(
        cores,
        threads.as_deref().map(|value| value.to_str().unwrap_or("")),
        env::args().skip(1),
    );
    if pair && cases.len() > 1 {
        ArtifactOutputRoot::prepare_for_workspace(&checkout_root()).expect("public M3 output root");
    }
    let stage = |entry: &Value| Case::new(entry["fixture"].as_str().expect("public M3 fixture id"));
    schedule_cases(cases, pair, stage, check);
}

fn pairing_allowed(
    cores: Option<usize>,
    threads: Option<&str>,
    mut args: impl Iterator<Item = String>,
) -> bool {
    let adequate = |value: &str| value.parse::<usize>().is_ok_and(|limit| limit > 1);
    if cores.is_none_or(|cores| cores < 4) || threads.is_some_and(|limit| !adequate(limit)) {
        return false;
    }
    while let Some(arg) = args.next() {
        let adequate_arg = match arg.as_str() {
            "--" => break,
            "--test-threads" => args.next().as_deref().is_some_and(adequate),
            _ => arg.strip_prefix("--test-threads=").is_none_or(adequate),
        };
        if !adequate_arg {
            return false;
        }
    }
    true
}

fn schedule_cases<T: Sync, S: Sync>(
    cases: &[T],
    pair: bool,
    stage: impl Fn(&T) -> S,
    check: impl Fn(&T, &S) + Sync,
) {
    for batch in cases.chunks(if pair { 2 } else { 1 }) {
        let (first, remaining) = batch.split_first().expect("nonempty case batch");
        let first_fixture = stage(first);
        if let [second] = remaining {
            // Source revalidation observes ancestor timestamps. Stage and release outside the scope.
            let second_fixture = stage(second);
            thread::scope(|scope| {
                let peer = scope.spawn(|| check(second, &second_fixture));
                check(first, &first_fixture);
                peer.join().unwrap_or_else(|failure| std::panic::resume_unwind(failure));
            });
        } else {
            check(first, &first_fixture);
        }
    }
}

#[test]
fn valid_case_scheduling_requires_known_space_for_two_cases() {
    let permits = |cores, threads, args: &[&str]| {
        pairing_allowed(cores, threads, args.iter().map(|arg| (*arg).to_owned()))
    };
    assert!(!permits(None, None, &[]));
    assert!(!permits(Some(3), Some("8"), &[]));
    assert!(!permits(Some(8), Some("2"), &["--test-threads=1"]));
    assert!(!permits(Some(8), None, &["--test-threads", "1"]));
    assert!(!permits(Some(8), Some("1"), &["--test-threads=2"]));
    assert!(permits(Some(4), None, &[]));
    assert!(permits(Some(4), Some("2"), &["--test-threads", "2"]));
}

#[test]
fn valid_case_scheduling_stages_and_drains_complete_batches() {
    use std::sync::atomic::AtomicUsize;
    struct Staged<'a>(&'a AtomicUsize, usize);
    impl Drop for Staged<'_> {
        fn drop(&mut self) {
            self.0.fetch_and(!self.1, Ordering::SeqCst);
        }
    }
    for (pair, stage_panic, check_panic, seen_checks) in [
        (false, None, None, 0b11111),
        (true, None, None, 0b11111),
        (true, Some(1), None, 0),
        (true, None, Some(0), 0b11),
        (true, None, Some(1), 0b11),
    ] {
        let live = AtomicUsize::new(0);
        let checked = AtomicUsize::new(0);
        let result = std::panic::catch_unwind(|| {
            let stage = |&index: &usize| {
                let bit = 1_usize << index;
                let prior = if pair && index % 2 == 1 { bit >> 1 } else { 0 };
                assert_eq!(live.fetch_or(bit, Ordering::SeqCst), prior);
                let fixture = Staged(&live, bit);
                assert_ne!(Some(index), stage_panic, "fixture staging panic");
                fixture
            };
            schedule_cases(&[0, 1, 2, 3, 4], pair, stage, |&index, fixture| {
                let pair_start = index / 2 * 2;
                let mask = if pair && index < 4 { 0b11 << pair_start } else { fixture.1 };
                assert_eq!(fixture.0.load(Ordering::SeqCst), mask);
                assert_eq!(checked.fetch_or(fixture.1, Ordering::SeqCst) & fixture.1, 0);
                assert_ne!(Some(index), check_panic, "fixture check panic");
            });
        });
        assert_eq!(result.is_err(), stage_panic.is_some() || check_panic.is_some());
        assert_eq!(live.into_inner(), 0);
        assert_eq!(checked.into_inner(), seen_checks);
    }
}
