use std::{env, fs, path::PathBuf, time::SystemTime};

fn main() {
    // Generate a simple base36 tag (single ASCII char) per build.
    let nanos = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let marker = std::char::from_digit((nanos % 36) as u32, 36)
        .unwrap_or('0')
        .to_ascii_uppercase();

    // Emit to a generated file so Cargo sees content changes and rebuilds.
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let tag_rs = out_dir.join("build_tag.rs");
    let _ = fs::write(&tag_rs, format!("pub const BUILD_TAG: &str = \"{marker}\";\n"));

    // Touch a stamp file under target/ so the build script reruns next time.
    let stamp = PathBuf::from("target/writo-build-stamp");
    if let Some(parent) = stamp.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&stamp, format!("{}\n", nanos));

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=target/writo-build-stamp");

    tauri_build::build()
}
