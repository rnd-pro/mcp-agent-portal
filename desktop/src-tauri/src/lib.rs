//! Agent Portal desktop app: runs Agent Portal (with Agent Pool inside it) as a supervised local backend and shows
//! its web UI. The generic shell (supervisor, login-shell PATH, bundled runtime, settings file) is the
//! symbiote-desktop plugin from symbiote-ui; what is specific to Agent Portal is here. See ../README.md.

mod settings;

use settings::Settings;
use std::sync::{Arc, Mutex};
use symbiote_desktop::supervisor::Supervisor;
use symbiote_desktop::DesktopExt;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Manager, Url};

/// The resolved settings, or why the backend could not be started.
struct Resolved(Result<Settings, String>);

/// The settings the status page shows (log file, Claude sign-in), or the reason the backend did not start.
#[tauri::command]
fn portal_settings(resolved: tauri::State<Resolved>) -> Result<Settings, String> {
    resolved.0.clone()
}

fn show_status_page(app: &tauri::AppHandle) {
    if let (Some(window), Ok(url)) = (
        app.get_webview_window("main"),
        Url::parse("tauri://localhost/index.html#status"),
    ) {
        let _ = window.navigate(url);
    }
}

fn restart_backend(app: &tauri::AppHandle) {
    if let Some(service) = app.services().find(None) {
        std::thread::spawn(move || {
            if let Err(error) = service.restart() {
                eprintln!("agent portal: {error}");
            }
        });
    }
    show_status_page(app);
}

fn menu(app: &tauri::App) -> tauri::Result<Menu<tauri::Wry>> {
    let status = MenuItem::with_id(
        app,
        "status",
        "Backend Status",
        true,
        Some("CmdOrCtrl+Shift+S"),
    )?;
    let restart = MenuItem::with_id(
        app,
        "restart",
        "Restart Backend",
        true,
        Some("CmdOrCtrl+Shift+R"),
    )?;
    let backend = Submenu::with_items(app, "Harness", true, &[&status, &restart])?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let app_menu = Submenu::with_items(
        app,
        "Agent Portal",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &backend])
}

/// Starts the backend and shows its page whenever it runs at a new address (a restart picks a new free port).
fn start_backend(app: &tauri::AppHandle, settings: &Settings) {
    let (config, options) = settings.service();
    let supervisor = Supervisor::with_options(config, options);
    app.services().add(Arc::clone(&supervisor));
    let shown = Mutex::new(None::<String>);
    let handle = app.clone();
    supervisor.on_change(move |status| {
        // Checked first: the app stops the service on the main thread, and reading the window URL needs it.
        if status.state != "running" {
            return;
        }
        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        let Some(url) = &status.url else {
            return;
        };
        let mut shown = shown.lock().unwrap();
        // The status page stays open when the person opened it from the menu.
        let on_status_page = window
            .url()
            .is_ok_and(|current| current.fragment() == Some("status"));
        if shown.as_deref() != Some(url.as_str()) && !on_status_page {
            if let Ok(parsed) = Url::parse(url) {
                let _ = window.navigate(parsed);
            }
            *shown = Some(url.clone());
        }
    });
    std::thread::spawn(move || {
        if let Err(error) = supervisor.start() {
            eprintln!("agent portal: {error}");
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(symbiote_desktop::init())
        .setup(|app| {
            let resolved = Settings::resolve(app.handle());
            if let Ok(settings) = &resolved {
                start_backend(app.handle(), settings);
            }
            app.manage(Resolved(resolved));
            app.set_menu(menu(app)?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "status" => show_status_page(app),
                "restart" => restart_backend(app),
                _ => {}
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![portal_settings])
        .run(tauri::generate_context!())
        .expect("error while starting Agent Portal");
}
