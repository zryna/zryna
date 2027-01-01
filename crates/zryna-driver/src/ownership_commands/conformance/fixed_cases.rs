//! Bounded scheduling for independent M3 cases. The calling test holds the route guard.

use serde_json::Value;
use std::{collections::BTreeSet, thread};

pub(super) fn unique_fixtures(registry: &Value) -> Vec<&str> {
    let mut visited = BTreeSet::new();
    registry["valid"]
        .as_array()
        .expect("valid cases")
        .iter()
        .map(|case| case["fixture"].as_str().expect("fixture"))
        .filter(|fixture| visited.insert(*fixture))
        .collect()
}

fn can_pair(
    cores: Option<usize>,
    threads: Option<&str>,
    mut args: impl Iterator<Item = impl AsRef<str>>,
) -> bool {
    let adequate = |value: &str| value.parse::<usize>().is_ok_and(|limit| limit > 1);
    if cores.is_none_or(|cores| cores < 4) || threads.is_some_and(|limit| !adequate(limit)) {
        return false;
    }
    while let Some(arg) = args.next() {
        let allowed = match arg.as_ref() {
            "--" => break,
            "--test-threads" => args.next().is_some_and(|limit| adequate(limit.as_ref())),
            arg => arg.strip_prefix("--test-threads=").is_none_or(adequate),
        };
        if !allowed {
            return false;
        }
    }
    true
}

pub(super) fn for_each<T: Sync>(cases: &[T], check: impl Fn(&T) + Sync) {
    let cores = thread::available_parallelism().ok().map(std::num::NonZeroUsize::get);
    let threads = std::env::var_os("RUST_TEST_THREADS");
    let threads = threads.as_deref().map(|limit| limit.to_str().unwrap_or(""));
    schedule(cases, can_pair(cores, threads, std::env::args().skip(1)), check);
}

fn schedule<T: Sync>(cases: &[T], paired: bool, check: impl Fn(&T) + Sync) {
    if !paired {
        cases.iter().for_each(check);
        return;
    }
    // A case owns its workspace through cleanup. Join both before the next pair,
    // including when a check panics and the enclosing route guard will unwind.
    let mut pairs = cases.chunks_exact(2);
    for pair in &mut pairs {
        thread::scope(|scope| {
            let second = scope.spawn(|| check(&pair[1]));
            check(&pair[0]);
            second.join().unwrap_or_else(|failure| std::panic::resume_unwind(failure));
        });
    }
    pairs.remainder().iter().for_each(check);
}

#[test]
fn only_pair_with_spare_capacity() {
    for (cores, threads) in
        [(None, None), (Some(3), Some("8")), (Some(4), Some("1")), (Some(8), Some("01"))]
    {
        assert!(!can_pair(cores, threads, std::iter::empty::<&str>()));
    }
    for args in [
        &["--test-threads=1"][..],
        &["--test-threads", "1"],
        &["--test-threads"],
        &["--test-threads=0"],
        &["--test-threads=invalid"],
    ] {
        assert!(!can_pair(Some(4), None, args.iter().copied()));
    }
    assert!(can_pair(Some(4), None, std::iter::empty::<&str>()));
    assert!(can_pair(Some(4), Some("2"), ["--test-threads", "2"].into_iter()));
    assert!(can_pair(Some(4), None, ["--test-threads=2"].into_iter()));
    assert!(can_pair(Some(4), None, ["--", "--test-threads=1"].into_iter()));
    assert!(!can_pair(Some(4), Some("1"), ["--test-threads=2"].into_iter()));
}

#[test]
fn both_schedules_cover_every_case_once_and_preserve_first_fixture_order() {
    let registry = super::registry();
    let cases = registry["valid"].as_array().expect("valid cases");
    let mut expected = Vec::new();
    for case in cases {
        let fixture = case["fixture"].as_str().expect("fixture");
        if !expected.contains(&fixture) {
            expected.push(fixture);
        }
    }
    assert_eq!(unique_fixtures(&registry), expected);
    for paired in [false, true] {
        for count in [0, 1, 2, expected.len(), cases.len()] {
            let indices = (0..count).collect::<Vec<_>>();
            let caller = thread::current().id();
            let observed = std::sync::Mutex::new(Vec::new());
            schedule(&indices, paired, |&index| {
                let on_caller = thread::current().id() == caller;
                observed.lock().expect("visit").push((index, on_caller));
            });
            let mut visits = observed.into_inner().expect("visits");
            visits.sort_unstable();
            let wanted = indices.iter().map(|&i| (i, !paired || i % 2 == 0)).collect::<Vec<_>>();
            assert_eq!(visits, wanted);
        }
    }
}

#[test]
fn failure_drains_the_pair_before_leaving_the_guarded_scope() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    for failing in [0, 1] {
        let visited = AtomicUsize::new(0);
        let failure = std::panic::catch_unwind(|| {
            schedule(&[0, 1, 2], true, |&index| {
                visited.fetch_or(1 << index, Ordering::SeqCst);
                assert_ne!(index, failing, "case failure");
            });
        });
        assert!(failure.is_err());
        assert_eq!(visited.load(Ordering::SeqCst), 0b11);
    }
}
