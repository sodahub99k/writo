use std::{
    env,
    fs::OpenOptions,
    io::Write,
    path::PathBuf,
    sync::{LazyLock, Mutex},
};

use tauri::{AppHandle, DragDropEvent, Emitter, Manager, RunEvent, State, WindowEvent};

include!(concat!(env!("OUT_DIR"), "/build_tag.rs"));

#[derive(Default)]
struct AppState {
    pending_path: Mutex<Option<String>>,
}

static GLOBAL_PENDING: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

fn normalize_project_path(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches('/');
    let p = std::path::Path::new(trimmed);
    match p.extension().and_then(|s| s.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("writo") => Some(trimmed.to_string()),
        _ => None,
    }
}

fn emit_or_store(app: &AppHandle, path: String) {
    log_line(&format!("emit_or_store: {path}"));
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut guard) = state.pending_path.lock() {
            *guard = Some(path.clone());
        }
    } else if let Ok(mut guard) = GLOBAL_PENDING.lock() {
        log_line("state not ready; storing in GLOBAL_PENDING");
        *guard = Some(path.clone());
    }

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit("open-project-path", path.clone());
    }
}

fn log_line(line: &str) {
    let tagged = format!("[{BUILD_TAG}] {line}");
    let mut targets: Vec<PathBuf> = vec![PathBuf::from("/tmp/writo-open.log")];
    if let Ok(home) = env::var("HOME") {
        targets.push(PathBuf::from(home).join("Library/Logs/writo-open.log"));
    }

    for t in targets {
        if let Some(parent) = t.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&t) {
            let _ = writeln!(f, "{tagged}");
        }
    }
}

#[tauri::command]
fn log_frontend(line: &str) {
    log_line(&format!("frontend: {line}"));
}

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
fn take_pending(state: State<AppState>) -> Option<String> {
    let res = state
        .pending_path
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    log_line(&format!("take_pending -> {:?}", res));
    res
}

#[tauri::command]
fn get_build_tag() -> Option<String> {
    if cfg!(debug_assertions) {
        Some(BUILD_TAG.to_string())
    } else {
        None
    }
}

#[tauri::command]
fn set_window_title(app: AppHandle, title: String) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.set_title(&title).map_err(|e| e.to_string())?
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .menu(|app| {
            let save = tauri::menu::MenuItemBuilder::new("Save")
                .id("file-save")
                .accelerator("CmdOrCtrl+S")
                .build(app)?;

            let save_as = tauri::menu::MenuItemBuilder::new("Save As…")
                .id("file-save-as")
                .accelerator("CmdOrCtrl+Alt+S")
                .build(app)?;

            let file_menu = tauri::menu::SubmenuBuilder::new(app, "File")
                .id("file-menu")
                .items(&[&save, &save_as])
                .build()?;

            tauri::menu::MenuBuilder::new(app)
                .items(&[&file_menu])
                .build()
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "file-save" => {
                let _ = app.emit("file-save", true);
            }
            "file-save-as" => {
                let _ = app.emit("file-save-as", true);
            }
            _ => {}
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .on_page_load(|window, _| {
            let path_opt = {
                let state: State<AppState> = window.state();
                state
                    .pending_path
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone())
            };

            if let Some(path) = path_opt {
                log_line(&format!("on_page_load emit (non-consuming): {path}"));
                let _ = window.emit("open-project-path", path);
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                for path in paths {
                    if let Some(path_str) = path.to_str() {
                        if let Some(normalized) = normalize_project_path(path_str) {
                            emit_or_store(&window.app_handle(), normalized);
                            break;
                        }
                    }
                }
            }
        })
        .setup(|app| {
            app.manage(AppState::default());
            log_line(&format!("launch args: {:?}", std::env::args().collect::<Vec<_>>()));

            // Drain any pending path captured before state was available.
            if let Ok(mut guard) = GLOBAL_PENDING.lock() {
                if let Some(path) = guard.take() {
                    log_line(&format!("drain GLOBAL_PENDING into state: {path}"));
                    if let Some(state) = app.try_state::<AppState>() {
                        if let Ok(mut st) = state.pending_path.lock() {
                            *st = Some(path.clone());
                        }
                    }
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("open-project-path", path.clone());
                    }
                }
            }

            if let Some(win) = app.get_webview_window("main") {
                let prefix = if cfg!(debug_assertions) {
                    format!("[{BUILD_TAG}] ")
                } else {
                    String::new()
                };
                let title = format!("{prefix}writo");
                let _ = win.set_title(&title);
            }
            // Handle initial launch with .writo path (when opening via Finder)
            if let Some(arg) = std::env::args()
                .skip(1)
                .find_map(|a| normalize_project_path(&a))
            {
                emit_or_store(&app.handle(), arg);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![greet, take_pending, get_build_tag, set_window_title, log_frontend]);

    builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            RunEvent::Opened { urls } => {
                log_line(&format!("RunEvent::Opened urls = {:?}", urls));
                for url in urls {
                    if url.scheme() == "file" {
                        if let Ok(path_buf) = url.to_file_path() {
                            if let Some(path_str) = path_buf.to_str() {
                                if let Some(normalized) = normalize_project_path(path_str) {
                                    emit_or_store(app_handle, normalized);
                                }
                            }
                        }
                    }
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                log_line("RunEvent::Reopen");
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        if let Ok(mut guard) = state.pending_path.lock() {
                            if let Some(path) = guard.take() {
                                let _ = app_handle.emit("open-project-path", path);
                            }
                        }
                    }
                }
            }
            _ => {}
        });


}
