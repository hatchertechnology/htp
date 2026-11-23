//! Offline inventory of historical positive reports; not an admission test.
use htp_s14_receiver::{check_reconstructed_rules, check_source_bindings, inspect};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::PathBuf,
    time::{Duration, Instant},
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_path = PathBuf::from(
        env::args_os()
            .nth(1)
            .ok_or("supply successor manifest path")?,
    );
    let bytes = fs::read(&manifest_path)?;
    let manifest_hash = format!("{:x}", Sha256::digest(&bytes));
    if manifest_hash != "03c31ee3175c1dfc44ef74fdf2ba4fdafc1d7c2f5ed61495d80f9c196eba1a10" {
        return Err("successor manifest hash mismatch".into());
    }
    let manifest: Value = serde_json::from_slice(&bytes)?;
    let base = manifest_path.parent().ok_or("missing parent")?;
    println!("manifest_sha256={manifest_hash}");
    for entry in manifest["files"].as_array().ok_or("missing files")? {
        if entry["semantic_expectation"] != "accept" {
            continue;
        }
        let path = entry["path"].as_str().ok_or("missing path")?;
        let data = fs::read(base.join(path))?;
        let digest = format!("{:x}", Sha256::digest(&data));
        if entry["sha256"].as_str() != Some(digest.as_str())
            || entry["bytes"].as_u64() != Some(data.len() as u64)
        {
            return Err(format!("fixture integrity mismatch: {path}").into());
        }
        let inspection = inspect(&data, Instant::now() + Duration::from_secs(30)).map(|_| ());
        let rules = check_reconstructed_rules(&data, Instant::now() + Duration::from_secs(30));
        let bindings = check_source_bindings(&data, Instant::now() + Duration::from_secs(30));
        println!(
            "{path}\t{}\t{digest}\tinspect={inspection:?}\trules={rules:?}\tbindings={bindings:?}",
            data.len()
        );
    }
    Ok(())
}
