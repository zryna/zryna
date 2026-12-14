//! Locate the test runtime only for commands that request an explicit Node path.
use std::{env, path::PathBuf};

pub fn node_executable() -> PathBuf {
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
