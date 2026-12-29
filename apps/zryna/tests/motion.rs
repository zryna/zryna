//! Check the published example against fixed scalar results through the real CLI.
#![forbid(unsafe_code)]

use serde_json::{Value, json};
use std::{env, fs, io::ErrorKind, path::PathBuf, process::Command, thread};

#[path = "fixtures/cli_runtime.rs"]
mod cli_runtime;

#[test]
fn motion_examples_match_fixed_observations() {
    let cases: &[(&str, &[i32], i32)] = &[
        ("missingAddend", &[2, 4], 2),
        ("missingAddend", &[7, -3], -10),
        ("missingAddend", &[1, i32::MIN], i32::MAX),
        ("halfCentimeters", &[2, 1, 4], 32),
        ("halfCentimeters", &[0, -1, 1], -1),
        ("halfCentimeters", &[-3, 2, 0], 0),
        ("halfCentimeters", &[100, 10, 60], 48_000),
        ("halfCentimeters", &[-100, -10, 60], -48_000),
        ("halfCentimeters", &[101, 0, 1], 48_001),
        ("halfCentimeters", &[0, -11, 1], 48_001),
        ("halfCentimeters", &[0, 0, 61], 48_001),
        ("initialVelocity", &[32, 1, 4], 2),
        ("initialVelocity", &[33, 1, 4], 101),
        ("initialVelocity", &[24, 2, 6], -4),
        ("initialVelocity", &[0, 0, 4], 0),
        ("initialVelocity", &[i32::MIN, 0, 60], 101),
        ("initialVelocity", &[0, 11, 0], 102),
        ("initialVelocity", &[-48_000, -10, 60], -100),
        ("initialVelocity", &[48_000, 10, 60], 100),
        ("initialVelocity", &[i32::MAX, 0, 60], 101),
        ("initialVelocity", &[0, 0, -1], 102),
        ("initialVelocity", &[1, 0, 0], 101),
        ("initialVelocity", &[0, 0, 0], 103),
    ];
    let mut checks: Vec<_> = cases
        .iter()
        .map(|&(name, args, value)| (name, args, json!({"type": "i32", "value": value})))
        .collect();
    checks.extend([
        ("sumMatches", &[2, 2, 4][..], json!({"type": "bool", "value": true})),
        ("sumMatches", &[2, 3, 4][..], json!({"type": "bool", "value": false})),
        ("sumMatches", &[1, i32::MAX, i32::MIN][..], json!({"type": "bool", "value": true})),
    ]);
    check_targets(
        "motion",
        "examples/motion/main.zry",
        include_str!("../../../examples/motion/cases.json"),
        &json!({
            "missingAddend": ["known", "total"],
            "sumMatches": ["known", "candidate", "total"],
            "halfCentimeters": ["initial", "acceleration", "seconds"],
            "initialVelocity": ["targetHalfCm", "acceleration", "seconds"]
        }),
        &checks,
    );
}

#[test]
fn two_readings_recover_exact_parameters_and_predictions() {
    let cases: &[(&str, &[i32], i32)] = &[
        ("fitStatus", &[1, 3, 2, 7], 1),
        ("fitStatus", &[0, 0, 4, 32], 2),
        ("fitStatus", &[3, 12, 3, 12], 2),
        ("fitStatus", &[0, 0, 0, 0], 2),
        ("fitStatus", &[3, 12, 3, 13], 0),
        ("fitStatus", &[0, 1, 2, 7], 0),
        ("fitStatus", &[0, 0, 0, 1], 0),
        ("fitStatus", &[1, 3, 21, 7], -1),
        ("fitStatus", &[-1, 3, 2, 7], -1),
        ("fitStatus", &[1, -3001, 2, 0], -1),
        ("fitStatus", &[0, 1, 1, 3001], -1),
        ("fitStatus", &[20, -3000, 1, 3000], 1),
        ("velocityNumerator", &[1, 3, 2, 7], 5),
        ("velocityDenominator", &[1, 3, 2, 7], 4),
        ("accelerationNumerator", &[1, 3, 2, 7], 1),
        ("accelerationDenominator", &[1, 3, 2, 7], 2),
        ("positionNumerator", &[1, 3, 2, 7, 3], 6),
        ("positionDenominator", &[1, 3, 2, 7, 3], 1),
        ("positionNumerator", &[2, 7, 1, 3, 1], 3),
        ("positionDenominator", &[2, 7, 1, 3, 1], 2),
        ("velocityNumerator", &[1, -6, 3, -6], -4),
        ("accelerationNumerator", &[1, -6, 3, -6], 2),
        ("positionNumerator", &[1, -6, 3, -6, 2], -4),
        ("velocityDenominator", &[1, 0, 2, 0], 1),
        ("positionDenominator", &[1, 3, 2, 7, 0], 1),
        ("accelerationDenominator", &[0, 0, 1, 3], 0),
        ("velocityDenominator", &[1, 3, 1, 7], 0),
        ("positionDenominator", &[1, 3, 2, 7, 21], 0),
        ("positionNumerator", &[1, 3000, 2, -3000, 20], -825_000),
        ("positionNumerator", &[20, -3000, 1, 3000, 12], 134_100),
        ("positionDenominator", &[20, -3000, 1, 3000, 12], 19),
        ("velocityNumerator", &[3, 4, 7, -2], 107),
        ("velocityDenominator", &[3, 4, 7, -2], 84),
        ("accelerationNumerator", &[3, 4, 7, -2], -17),
        ("accelerationDenominator", &[3, 4, 7, -2], 42),
        ("positionNumerator", &[3, 4, 7, -2, 9], -69),
        ("positionDenominator", &[3, 4, 7, -2, 9], 14),
        ("fitStatus", &[i32::MIN, 0, 0, 0], -1),
        ("fitStatus", &[0, 0, 1, i32::MAX], -1),
    ];
    let checks: Vec<_> = cases
        .iter()
        .map(|&(name, args, value)| (name, args, json!({"type": "i32", "value": value})))
        .collect();
    let readings = ["t1", "h1", "t2", "h2"];
    let prediction = ["t1", "h1", "t2", "h2", "seconds"];
    check_targets(
        "fit",
        "examples/motion/fit.zry",
        include_str!("../../../examples/motion/fit-cases.json"),
        &json!({
            "fitStatus": readings,
            "velocityNumerator": readings,
            "velocityDenominator": readings,
            "accelerationNumerator": readings,
            "accelerationDenominator": readings,
            "positionNumerator": prediction,
            "positionDenominator": prediction
        }),
        &checks,
    );
}

#[test]
fn recover_linear_inputs_without_wrapping() {
    let cases: &[[i32; 4]] = &[
        [1, 2, 4, 2],
        [3, 2, 8, 2],
        [3, 2, 9, 2],
        [0, 7, 7, i32::MIN],
        [0, 7, 8, 0],
        [1, 0, i32::MIN, i32::MIN],
        [-1, 0, i32::MIN, i32::MIN],
        [1, 1, i32::MIN, i32::MAX],
        [1, -1, i32::MAX, i32::MIN],
        [-1, 0, i32::MAX, -i32::MAX],
        [2, i32::MIN, i32::MAX - 1, -1],
        [2, i32::MAX - 1, i32::MIN, 1],
        [-2, i32::MAX - 1, i32::MIN, i32::MAX],
        [3, i32::MIN, i32::MAX, 1_431_655_765],
        [i32::MAX, i32::MAX, -i32::MAX, -2],
        [i32::MIN, i32::MAX, -1, 1],
        [i32::MIN, i32::MIN, 0, -1],
        [i32::MIN, -1, i32::MAX, -1],
        [2, i32::MIN, i32::MAX, i32::MAX],
        [10, -12, -12, 0],
        [-7, -5, 9, -2],
        [-3, -5, -14, -3],
        [2, 1, 1, i32::MIN],
        [1, i32::MIN, i32::MAX, -1],
    ];
    let mut checks = Vec::new();
    for args in cases {
        let [a, b, c, x] = args.map(i64::from);
        let delta = c - b;
        let (status, value) = if a == 0 {
            (if delta == 0 { 2 } else { 0 }, 0)
        } else if delta % a != 0 {
            (0, 0)
        } else if let Ok(value) = i32::try_from(delta / a) {
            (1, value)
        } else {
            (3, 0)
        };
        checks.push(("linearStatus", &args[..3], json!({"type":"i32", "value":status})));
        checks.push(("linearInput", &args[..3], json!({"type":"i32", "value":value})));
        checks.push(("matchesInput", &args[..], json!({"type":"bool", "value":a*x+b==c})));
    }
    check_targets(
        "linear",
        "examples/motion/linear.zry",
        include_str!("../../../examples/motion/linear-cases.json"),
        &json!({
            "linearStatus": ["a", "b", "c"],
            "linearInput": ["a", "b", "c"],
            "matchesInput": ["a", "b", "c", "x"]
        }),
        &checks,
    );
}

fn check_targets(
    prefix: &str,
    source: &str,
    document: &str,
    parameters: &Value,
    checks: &[(&str, &[i32], Value)],
) {
    let published: Value = serde_json::from_str(document).expect("example data must be JSON");
    let observations: Vec<_> = checks
        .iter()
        .map(|(name, args, value)| json!({"export": name, "args": args, "expected": value}))
        .collect();
    assert_eq!(
        published,
        json!({
            "source": source,
            "profile": "control-flow-v1",
            "argumentType": "i32",
            "parameters": parameters,
            "cases": observations
        })
    );
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("workspace root");
    let node = cli_runtime::node_executable();
    let native = cfg!(all(target_os = "linux", target_arch = "x86_64", target_env = "gnu"));
    let selections: &[&str] = if native { &["all"] } else { &["javascript", "webassembly"] };
    let run_cases = |lane, lanes| {
        for (index, (name, args, expected)) in checks.iter().enumerate().skip(lane).step_by(lanes) {
            for &selection in selections {
                let stem = format!("{prefix}_{}_{index}_{selection}", std::process::id());
                let bundle = root.join(".zryna/out").join(format!("{stem}.run"));
                assert!(
                    bundle
                        .symlink_metadata()
                        .is_err_and(|error| error.kind() == ErrorKind::NotFound),
                    "expected the example output path to be absent: {}",
                    bundle.display()
                );
                let output = Command::new(env!("CARGO_BIN_EXE_zryna"))
                    .current_dir(&root)
                    .args(["run", source, "--profile", "control-flow-v1"])
                    .args(["--target", selection, "--name", &stem, "--export", name])
                    .args(args.iter().map(|arg| format!("--arg=i32:{arg}")))
                    .args(["--json", "--node"])
                    .arg(&node)
                    .output()
                    .expect("run the example");
                assert!(output.status.success(), "{name}{args:?}: {output:?}");
                // A successful CLI owns the create-only publication at this path.
                let bundle = RunBundle(Some(bundle));
                let response: Value = serde_json::from_slice(&output.stdout).expect("CLI response");
                assert_eq!(response["ok"], true);
                assert_eq!(response["diagnostics"], json!([]));
                let targets: &[&str] =
                    if native { &["javascript", "webassembly", "native"] } else { &[selection] };
                let results: Vec<_> = targets
                    .iter()
                    .map(|target| {
                        json!({
                            "target": target,
                            "outcome": {"kind": "returned", "value": expected}
                        })
                    })
                    .collect();
                assert_eq!(response["results"], json!(results), "{name}{args:?}");
                bundle.remove();
            }
        }
    };

    // M0 runs two suites at a time. A second lane can use another core while its peer waits on a CLI.
    let serial_requested =
        env::var("RUST_TEST_THREADS").is_ok_and(|threads| threads.parse::<usize>() == Ok(1));
    if !serial_requested && thread::available_parallelism().is_ok_and(|cpus| cpus.get() >= 4) {
        thread::scope(|scope| {
            scope.spawn(|| run_cases(1, 2));
            run_cases(0, 2);
        });
    } else {
        run_cases(0, 1);
    }
}

struct RunBundle(Option<PathBuf>);

impl RunBundle {
    fn remove(mut self) {
        let path = self.0.as_ref().expect("owned example output");
        fs::remove_dir_all(path).expect("remove the newly committed example output");
        self.0 = None;
    }
}

impl Drop for RunBundle {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_dir_all(path);
        }
    }
}
