// Chop Shop desktop: a window around the web app. The app itself lives at the repo root and is
// copied into src-tauri/web/ when you build (tools/stage-web.js). The Rust side is only the window
// for now; it grows where the desktop needs it (opening files, saving exports to disk).

// No console window behind the app in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Chop Shop");
}
