use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
};

use serde_json::{Value, json};

use super::{BufReader, read_frame, receive, send};

const SOURCE: &str = "import { target as local } from \"./dep.zry\";\nexport function main(): i32 { return local(); }\n";
const BAD: &str = "export function main(): i32 { return missing(); }\n";
static NEXT_ROOT: AtomicUsize = AtomicUsize::new(0);

struct Workspace(PathBuf);

impl Workspace {
    fn create() -> Self {
        let root = std::env::temp_dir().canonicalize().expect("local temp root").join(format!(
            "zryna-lsp-native-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir(&root).expect("workspace");
        fs::write(root.join("main.zry"), SOURCE).expect("saved entry");
        fs::write(root.join("dep.zry"), "export function target(): i32 { return 1; }\n")
            .expect("saved import");
        Self(root)
    }

    fn uri(&self) -> String {
        let path = self.0.to_str().expect("portable fixture path").replace('\\', "/");
        let path = path.strip_prefix("//?/").unwrap_or(&path);
        let encoded = path
            .bytes()
            .map(|byte| {
                if byte.is_ascii_alphanumeric() || b"/:-._~".contains(&byte) {
                    char::from(byte).to_string()
                } else {
                    format!("%{byte:02X}")
                }
            })
            .collect::<String>();
        format!("file://{}{encoded}", if encoded.starts_with('/') { "" } else { "/" })
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Peer {
    child: Child,
    input: ChildStdin,
    rx: mpsc::Receiver<Value>,
    reader: Option<thread::JoinHandle<()>>,
}

impl Peer {
    fn start(root: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_zryna-language-server"))
            .arg("--native-check-root")
            .arg(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("native server");
        let input = child.stdin.take().expect("server input");
        let output = child.stdout.take().expect("server output");
        let (tx, rx) = mpsc::channel();
        let reader = thread::spawn(move || {
            let mut output = BufReader::new(output);
            while let Ok(Some(frame)) = read_frame(&mut output) {
                let value = serde_json::from_slice(&frame).expect("server JSON");
                if tx.send(value).is_err() {
                    return;
                }
            }
        });
        Self { child, input, rx, reader: Some(reader) }
    }

    fn initialize(&mut self, id: u32, uri: &str) -> Value {
        send(
            &mut self.input,
            json!({"jsonrpc":"2.0","id":id,"method":"initialize","params":{
                "rootUri":uri, "capabilities":{}, "initializationOptions":{"zrynaProfile":"control-flow-v1"}
            }}),
        );
        receive(&self.rx)
    }

    fn open(&mut self, uri: &str) {
        send(
            &mut self.input,
            json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{
                "textDocument":{"uri":uri,"languageId":"zryna","version":1,"text":SOURCE}
            }}),
        );
    }

    fn change(&mut self, uri: &str, version: u32, text: &str) {
        send(
            &mut self.input,
            json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{
                "textDocument":{"uri":uri,"version":version}, "contentChanges":[{"text":text}]
            }}),
        );
    }

    fn saved(&mut self, id: u32, params: &Value) {
        send(
            &mut self.input,
            json!({
                "jsonrpc":"2.0","id":id,"method":"zryna/checkSaved","params":params
            }),
        );
    }

    fn shutdown(mut self) {
        send(&mut self.input, json!({"jsonrpc":"2.0","method":"shutdown","id":100}));
        assert_eq!(receive(&self.rx)["id"], 100);
        send(&mut self.input, json!({"jsonrpc":"2.0","method":"exit"}));
        assert!(self.child.wait().expect("stopped").success());
        self.reader.take().expect("reader").join().expect("read thread");
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn native_stdio_editor_and_checkout_share_checks_without_sharing_overlays() {
    let workspace = Workspace::create();
    let mut peer = Peer::start(&workspace.0);
    let root = workspace.uri();
    let entry = format!("{root}/main.zry");
    let mismatch = peer.initialize(1, &format!("{root}/elsewhere"));
    assert_eq!(mismatch["error"]["code"], -32602);
    let initialized = peer.initialize(2, &root);
    assert_eq!(initialized["result"]["capabilities"]["documentFormattingProvider"], false);
    assert_eq!(
        initialized["result"]["capabilities"]["experimental"]["zrynaSavedCheck"],
        "zryna.native-check.v1"
    );

    peer.open(&entry);
    let opened = receive(&peer.rx);
    assert_eq!(opened["method"], "zryna/publishNativeCheck");
    let clean = opened["params"]["check"].clone();
    assert_eq!(clean["graph"]["calls"], json!([[[1, 0], [0, 0]]]));
    assert_eq!(receive(&peer.rx)["params"]["version"], 1);

    peer.change(&entry, 2, BAD);
    peer.saved(3, &json!({"entry":"main.zry"}));
    let mut check = None;
    let mut saved = None;
    for _ in 0..3 {
        let response = receive(&peer.rx);
        if response["method"] == "zryna/publishNativeCheck" {
            assert_eq!(response["params"]["documents"][0]["version"], 2);
            check = Some(response["params"]["check"].clone());
        } else if response["id"] == 3 {
            saved = Some(response["result"].clone());
        } else {
            assert_eq!(response["params"]["version"], 2);
            assert!(
                !response["params"]["diagnostics"].as_array().expect("LSP diagnostics").is_empty()
            );
        }
    }
    assert!(check.expect("overlay diagnostics")["graph"].is_null());
    assert_eq!(saved.expect("saved check result"), clean);

    peer.change(&entry, 3, BAD);
    peer.change(&entry, 4, SOURCE);
    loop {
        let response = receive(&peer.rx);
        if response["method"] == "zryna/publishNativeCheck"
            && response["params"]["documents"][0]["version"] == 4
        {
            assert_eq!(response["params"]["check"], clean);
            break;
        }
    }
    assert_eq!(receive(&peer.rx)["params"]["version"], 4);
    peer.saved(4, &json!({"entry":"../main.zry"}));
    assert_eq!(receive(&peer.rx)["error"]["code"], -32602);
    peer.saved(5, &json!({"entry":"main.zry","root":root}));
    assert_eq!(receive(&peer.rx)["error"]["code"], -32602);

    send(
        &mut peer.input,
        json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{
            "textDocument":{"uri":entry}
        }}),
    );
    assert_eq!(receive(&peer.rx)["params"]["diagnostics"], json!([]));
    peer.shutdown();

    let mut restarted = Peer::start(&workspace.0);
    assert!(restarted.initialize(1, &root).get("result").is_some());
    restarted.saved(2, &json!({"entry":"main.zry"}));
    assert_eq!(receive(&restarted.rx)["result"], clean);
    restarted.shutdown();
}

#[test]
fn native_stdio_rejects_invalid_startup_root() {
    let workspace = Workspace::create();
    let output = Command::new(env!("CARGO_BIN_EXE_zryna-language-server"))
        .arg("--native-check-root")
        .arg(workspace.0.join("missing"))
        .stdin(Stdio::null())
        .output()
        .expect("native startup attempt");
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("native check service is unavailable")
    );
}
