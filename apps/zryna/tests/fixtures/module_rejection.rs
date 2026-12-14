//! Fixed public guidance for module requests rejected before source verification.
use serde_json::Value;
use sha2::{Digest as _, Sha256};

pub fn snapshot() -> Value {
    let bytes =
        include_bytes!("../../../../tests/native-provider-public/m2-module-rejection-v1.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "7c94e38730514f5d5d3cdbc05d5b2ec116da4567781ef1a761d1e7dbe2f3ce9f"
    );
    serde_json::from_slice(bytes).expect("module rejection snapshot")
}
