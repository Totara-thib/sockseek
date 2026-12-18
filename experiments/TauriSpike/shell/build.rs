fn main() {
    // App commands must be declared to be grantable to a remote origin.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["report", "set_visible", "tray_cycle"]),
    ))
    .expect("tauri build");
}
