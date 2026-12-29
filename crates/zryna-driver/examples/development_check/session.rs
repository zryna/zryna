use std::{
    io::{self, BufRead, BufReader, Write},
    sync::mpsc,
    thread,
    time::Duration,
};

use serde_json::{Value, json};
use zryna_driver::diagnostic_sessions::native_checks::{CHECK_DEADLINE, MAX_RESULT_BYTES};

pub(super) enum Failure {
    Unavailable,
    Rejected,
}

pub(super) fn check(entry: &str, id: u32) -> Result<Value, Failure> {
    let request = json!({
        "jsonrpc":"2.0", "id":id, "method":"zryna/checkSaved", "params":{"entry":entry}
    })
    .to_string();
    {
        let mut output = io::stdout().lock();
        write!(output, "Content-Length: {}\r\n\r\n{request}", request.len())
            .and_then(|()| output.flush())
            .map_err(|_| Failure::Unavailable)?;
    }
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new()
        .spawn(move || {
            let _ = sender.send(reply(&mut BufReader::new(io::stdin().lock()), id));
        })
        .map_err(|_| Failure::Unavailable)?;
    receiver
        .recv_timeout(CHECK_DEADLINE + Duration::from_secs(1))
        .map_err(|_| Failure::Unavailable)?
}

fn reply(input: &mut impl BufRead, id: u32) -> Result<Value, Failure> {
    let mut header = [0; 64];
    let mut used = 0;
    while !header[..used].ends_with(b"\r\n\r\n") {
        let byte = header.get_mut(used).ok_or(Failure::Unavailable)?;
        input.read_exact(std::slice::from_mut(byte)).map_err(|_| Failure::Unavailable)?;
        used += 1;
    }
    let count = std::str::from_utf8(&header[..used])
        .ok()
        .and_then(|header| header.strip_prefix("Content-Length: "))
        .and_then(|header| header.strip_suffix("\r\n\r\n"))
        .and_then(|header| header.parse::<usize>().ok())
        .filter(|count| (1..=MAX_RESULT_BYTES + 1024).contains(count))
        .ok_or(Failure::Unavailable)?;
    let mut body = vec![0; count];
    input.read_exact(&mut body).map_err(|_| Failure::Unavailable)?;
    let response: Value = serde_json::from_slice(&body).map_err(|_| Failure::Unavailable)?;
    if response["jsonrpc"] != "2.0" || response["id"] != id {
        return Err(Failure::Unavailable);
    }
    if let Some(result) = response.get("result") {
        if result["format"] == "zryna.native-check.v1"
            && result["profile"] == "control-flow-v1"
            && result["report"]["schema_version"] == 2
            && result["report"]["diagnostics"].is_array()
            && result.get("graph").is_some()
        {
            return Ok(result.clone());
        }
        return Err(Failure::Unavailable);
    }
    if matches!(response["error"]["code"].as_i64(), Some(-32601 | -32803)) {
        return Err(Failure::Unavailable);
    }
    Err(Failure::Rejected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkout_validates_reply_size_id_and_action() {
        fn read(value: &Value) -> Result<Value, Failure> {
            let body = value.to_string();
            let frame = format!("Content-Length: {}\r\n\r\n{body}", body.len());
            reply(&mut frame.as_bytes(), 5)
        }

        let result = json!({"format":"zryna.native-check.v1","profile":"control-flow-v1","graph":null,
            "report":{"schema_version":2,"diagnostics":[]}});
        assert!(read(&json!({"jsonrpc":"2.0","id":5,"result":result})).is_ok());
        assert!(matches!(
            read(&json!({"jsonrpc":"2.0","id":4,"result":result})),
            Err(Failure::Unavailable)
        ));
        assert!(matches!(
            read(&json!({"jsonrpc":"2.0","id":5,"error":{"code":-32602}})),
            Err(Failure::Rejected)
        ));
        assert!(matches!(
            read(&json!({"jsonrpc":"2.0","id":5,"error":{"code":-32601}})),
            Err(Failure::Unavailable)
        ));
        let mut oversized = b"Content-Length: 9999999999\r\n\r\n".as_slice();
        assert!(matches!(reply(&mut oversized, 5), Err(Failure::Unavailable)));
    }
}
