fn main() {
    println!("cargo:rustc-check-cfg=cfg(portal_dev_checkout)");
    let profile = std::env::var("PROFILE").expect("Missing Cargo profile");
    if profile == "debug" {
        println!("cargo:rustc-cfg=portal_dev_checkout");
    }

    // Cargo exposes the effective target flags to build scripts, even with --target.
    if let Ok(expected) = std::env::var("PORTAL_EXPECTED_RUSTFLAGS") {
        let actual = std::env::var("CARGO_ENCODED_RUSTFLAGS").unwrap_or_default();
        let flags: Vec<_> = actual.split('\x1f').collect();
        if profile != "release" || !expected.split('\x1f').all(|flag| flags.contains(&flag)) {
            panic!("Desktop candidate requires the selected release compiler flags.");
        }
    }
    tauri_build::build()
}
