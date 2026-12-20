// Chop Shop desktop: a window around the web app. The app itself lives at the repo root and is
// copied into src-tauri/web/ when you build (tools/stage-web.js). The Rust side grows only where
// the desktop needs it; so far that's saving exports to disk.

// No console window behind the app in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};

use percent_encoding::percent_decode_str;
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

/// Saves an export where the user chooses. A browser turns the page's download link into a Save
/// prompt, but WebView2 (the desktop window) saves it with no prompt at all, so the page sends
/// the finished file here instead: its bytes as the request body and its suggested name,
/// URI-encoded, in the `x-file-name` header. Returns the path it was saved to, or None if the
/// user cancelled.
#[tauri::command]
async fn save_export(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("no file data was sent".into());
    };
    let header = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let name = suggested_name(&percent_decode_str(header).decode_utf8_lossy());
    let ext = Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut dialog = app.dialog().file().set_file_name(&name);
    if !ext.is_empty() {
        dialog = dialog.add_filter(
            format!("{} audio", ext.to_ascii_uppercase()),
            &[ext.as_str()],
        );
    }
    // Waits for the user. Fine here: async commands run off the main thread.
    let Some(chosen) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let mut path: PathBuf = chosen.into_path().map_err(|e| e.to_string())?;
    if path.extension().is_none() && !ext.is_empty() {
        path.set_extension(&ext);
    }
    std::fs::write(&path, data).map_err(|e| format!("couldn't write {}: {e}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

/// The page's suggested file name, reduced to a bare name (no folders) that Windows accepts.
fn suggested_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    if clean.is_empty() {
        "Chop Shop export".into()
    } else {
        clean
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![save_export])
        .run(tauri::generate_context!())
        .expect("error while running Chop Shop");
}

#[cfg(test)]
mod tests {
    use super::suggested_name;

    #[test]
    fn keeps_a_normal_name() {
        assert_eq!(
            suggested_name("End of the Day - Chopped and Screwed.mp3"),
            "End of the Day - Chopped and Screwed.mp3"
        );
    }

    #[test]
    fn drops_folders_and_characters_windows_refuses() {
        assert_eq!(suggested_name("..\\..\\evil/a:b?.wav"), "a_b_.wav");
        assert_eq!(suggested_name("C:\\Users\\x\\song.mp3"), "song.mp3");
    }

    #[test]
    fn falls_back_when_empty() {
        assert_eq!(suggested_name(""), "Chop Shop export");
        assert_eq!(suggested_name(" ... "), "Chop Shop export");
    }
}
