//! Check the published example against fixed scalar results through the real CLI.
#![forbid(unsafe_code)]

use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, process::Command};

fn node_executable() -> PathBuf {
    let executable = if cfg!(windows) { "node.exe" } else { "node" };
    ["ZRYNA_TEST_NODE", "NODE"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .chain(
            env::var_os("PATH")
                .into_iter()
                .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
                .map(move |dir| dir.join(executable)),
        )
        .find(|path| path.is_file())
        .expect("Node.js is required for the portable targets")
        .canonicalize()
        .expect("canonical Node.js path")
}

#[test]
fn motion_examples_match_fixed_observations() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("workspace root");
    let node = node_executable();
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
    let published: Value =
        serde_json::from_str(include_str!("../../../examples/motion/cases.json"))
            .expect("example data must be JSON");
    let observations: Vec<_> = checks
        .iter()
        .map(|(name, args, value)| json!({"export": name, "args": args, "expected": value}))
        .collect();
    assert_eq!(
        published,
        json!({
            "source": "examples/motion/main.zry",
            "profile": "control-flow-v1",
            "argumentType": "i32",
            "parameters": {
                "missingAddend": ["known", "total"],
                "sumMatches": ["known", "candidate", "total"],
                "halfCentimeters": ["initial", "acceleration", "seconds"],
                "initialVelocity": ["targetHalfCm", "acceleration", "seconds"]
            },
            "cases": observations
        })
    );
    let native = cfg!(all(target_os = "linux", target_arch = "x86_64", target_env = "gnu"));
    let selections: &[&str] = if native { &["all"] } else { &["javascript", "webassembly"] };
    for (index, (name, args, expected)) in checks.iter().enumerate() {
        for &selection in selections {
            let stem = format!("motion_{}_{index}_{selection}", std::process::id());
            let output = Command::new(env!("CARGO_BIN_EXE_zryna"))
                .current_dir(&root)
                .args(["run", "examples/motion/main.zry", "--profile", "control-flow-v1"])
                .args(["--target", selection, "--name", &stem, "--export", name])
                .args(args.iter().map(|arg| format!("--arg=i32:{arg}")))
                .args(["--json", "--node"])
                .arg(&node)
                .output()
                .expect("run the example");
            assert!(output.status.success(), "{name}{args:?}: {output:?}");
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
            fs::remove_dir_all(root.join(".zryna/out").join(format!("{stem}.run")))
                .expect("remove the newly committed example output");
        }
    }
}
