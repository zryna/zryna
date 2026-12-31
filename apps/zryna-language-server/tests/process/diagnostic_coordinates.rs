use serde_json::{Value, json};

use super::{receive, send, start_checkout_server};

const ROOT: &str = "file:///workspace";
const URI: &str = "file:///workspace/src/main.zry";
const SOURCE: &str = "// heading\r\n/* \u{e9}\u{1f600}e\u{301} */ export function identity(x: any): i32 { return 1; }\n";

#[test]
fn stdio_diagnostics_preserve_bytes_and_project_negotiated_coordinates() {
    // The CRLF precedes a line with an accented letter, an astral scalar and a combining mark.
    // The same annotation therefore has one byte span and three distinct column ranges.
    for (requested, selected, start, end) in [
        (Some("utf-8"), "utf-8", 44, 47),
        (Some("utf-16"), "utf-16", 40, 43),
        (Some("utf-32"), "utf-32", 39, 42),
        (None, "utf-16", 40, 43),
    ] {
        let (server, mut input, receiver) = start_checkout_server();
        let case = requested.unwrap_or("default");
        let capabilities = requested.map_or_else(
            || json!({}),
            |encoding| json!({"general":{"positionEncodings":[encoding]}}),
        );
        send(
            &mut input,
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "rootUri":ROOT,"capabilities":capabilities
            }}),
        );
        let initialized = receive(&receiver);
        assert_eq!(initialized["id"], 1, "{case}");
        assert_eq!(initialized["result"]["capabilities"]["positionEncoding"], selected, "{case}");
        send(&mut input, json!({"jsonrpc":"2.0","method":"initialized","params":{}}));

        send(
            &mut input,
            json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{
                "uri":URI,"languageId":"zryna","version":7,
                "text":"export function identity(x: i32): i32 { return 1; }\n"
            }}}),
        );
        let opened = receive(&receiver);
        assert_eq!(opened["method"], "zryna/publishDiagnostics", "{case}");
        assert_eq!(opened["params"]["revision"], 1, "{case}");
        assert_eq!(opened["params"]["documents"], json!([{"uri":URI,"version":7}]), "{case}");
        assert_eq!(
            opened["params"]["report"],
            json!({"schema_version":2,"diagnostics":[]}),
            "{case}"
        );
        assert_eq!(
            receive(&receiver),
            json!({"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{
                "uri":URI,"version":7,"diagnostics":[]
            }}),
            "{case}",
        );
        let opened_snapshot = opened["params"]["snapshot"]
            .as_str()
            .filter(|snapshot| !snapshot.is_empty())
            .expect("opened revision has a snapshot identity");

        send(
            &mut input,
            json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{
                "textDocument":{"uri":URI,"version":8},"contentChanges":[{"text":SOURCE}]
            }}),
        );
        let exact = receive(&receiver);
        assert_eq!(exact["method"], "zryna/publishDiagnostics", "{case}");
        assert_eq!(exact["params"]["revision"], 2, "{case}");
        assert_eq!(exact["params"]["documents"], json!([{"uri":URI,"version":8}]), "{case}");
        let snapshot = exact["params"]["snapshot"]
            .as_str()
            .filter(|snapshot| !snapshot.is_empty())
            .expect("changed revision has a snapshot identity");
        assert_ne!(snapshot, opened_snapshot, "{case}");

        assert_projection(&exact["params"]["report"], &receive(&receiver), case, start, end);

        send(&mut input, json!({"jsonrpc":"2.0","id":2,"method":"shutdown"}));
        assert_eq!(receive(&receiver), json!({"jsonrpc":"2.0","id":2,"result":null}), "{case}");
        send(&mut input, json!({"jsonrpc":"2.0","method":"exit"}));
        drop(input);
        server.finish();
    }
}

fn assert_projection(report: &Value, published: &Value, case: &str, start: u32, end: u32) {
    let diagnostic = &report["diagnostics"][0];
    let message = diagnostic["message"]
        .as_str()
        .filter(|text| !text.is_empty())
        .expect("compiler diagnostic message");
    let guidance = diagnostic["guidance"]
        .as_str()
        .filter(|text| !text.is_empty())
        .expect("compiler diagnostic guidance");
    let location = json!({
        "kind":"source","path":"src/main.zry","byte_start":56,"byte_end":59
    });
    assert_eq!(
        report,
        &json!({"schema_version":2,"diagnostics":[{
            "code":"ZRYNA-M1004","severity":"error","location":location,
            "message":message,"guidance":guidance
        }]}),
        "{case}",
    );
    assert_eq!(
        published,
        &json!({"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{
            "uri":URI,"version":8,"diagnostics":[{
                "range":{"start":{"line":1,"character":start},"end":{"line":1,"character":end}},
                "severity":1,"code":"ZRYNA-M1004","source":"zryna","message":message,
                "data":{"guidance":guidance,"structuredLocation":location}
            }]
        }}),
        "{case}",
    );
}
