//! Agent Portal desktop app: runs Agent Portal (with Agent Pool inside it) as a supervised local backend and shows
//! its web UI. The generic shell (supervisor, login-shell PATH, bundled runtime, settings file) is the
//! symbiote-desktop plugin from symbiote-ui; what is specific to Agent Portal is here. See ../README.md.

mod desktop_handover;
mod managed_restart;
mod restart_log;
mod settings;
mod supervisor_failure;

use managed_restart::Restarts;
use settings::Settings;
use std::sync::{Arc, Mutex};
use supervisor_failure::FailureReport;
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

/// Restarts the backend from the menu: through its own drain, or by force when it cannot do that.
fn restart_backend(app: &tauri::AppHandle, forced: bool) {
    let mut log_file = None;
    if let Some(resolved) = app.try_state::<Resolved>() {
        if let Ok(settings) = &resolved.0 {
            log_file = Some(settings.log_file.clone());
            if settings.managed_bundle.is_some() {
                match desktop_handover::read(&settings.state_dir) {
                    Ok(None) => {}
                    Ok(Some(record)) if desktop_handover::terminal(&record) => {}
                    _ => {
                        show_status_page(app);
                        return;
                    }
                }
            }
        }
    }
    if let Some(service) = app.services().find(None) {
        let app = app.clone();
        std::thread::spawn(move || {
            let result = if forced {
                app.state::<Restarts>().force(&service)
            } else {
                match service.status().url {
                    Some(url) => managed_restart::request(&url),
                    None => Err("no backend runs".into()),
                }
            };
            if let (Err(error), Some(file)) = (result, log_file) {
                restart_log::append(&file, &format!("restart from the menu: {error}"));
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
    let force_restart = MenuItem::with_id(
        app,
        "force-restart",
        "Force Restart Backend",
        true,
        None::<&str>,
    )?;
    let backend = Submenu::with_items(app, "Harness", true, &[&status, &restart, &force_restart])?;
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

/// Follows the records the backend and the update helper leave for this app: a restart, and the end of the app.
/// Tells the person when the supervisor gave up; the attempts of one managed restart are over by then.
fn watch_records(app: &tauri::AppHandle, settings: &Settings, supervisor: Arc<Supervisor>) {
    let state = settings.state_dir.clone();
    let managed = settings.managed_bundle.is_some();
    let handle = app.clone();
    let mut failure = FailureReport::new(&state);
    std::thread::spawn(move || loop {
        let mut handover = false;
        if managed {
            match desktop_handover::read(&state) {
                Ok(Some(record))
                    if matches!(record.phase.as_str(), "stop_desktop" | "stop_for_restore") =>
                {
                    handle.exit(0);
                    return;
                }
                Err(error) => {
                    eprintln!("agent portal: cannot read desktop handover: {error}");
                    handle.exit(1);
                    return;
                }
                Ok(Some(record)) => handover = desktop_handover::helper_acts(&record),
                Ok(None) => {}
            }
        }
        handle.state::<Restarts>().serve(&state, &supervisor);
        if failure.observe(&supervisor.status().state, handover) {
            show_status_page(&handle);
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    });
}

/// Starts the backend and shows its page whenever it runs at a new address (a restart picks a new free port).
fn start_backend(app: &tauri::AppHandle, settings: &Settings) -> Result<(), String> {
    let mut switch = None;
    if let Some(bundle) = &settings.managed_bundle {
        let lease = desktop_handover::SupervisorLease::acquire(&settings.state_dir)?;
        switch = desktop_handover::startup(&settings.state_dir, bundle)?;
        if let Some(record) = &switch {
            if matches!(record.phase.as_str(), "candidate_starting" | "restoring")
                && record.generation.is_none()
            {
                return Err("The desktop generation is missing.".into());
            }
        }
        app.manage(lease);
    }
    let (mut config, options) = settings.service();
    if let Some(record) = switch {
        if matches!(record.phase.as_str(), "candidate_starting" | "restoring") {
            config.env.retain(|(key, _)| key != "AGENT_PORTAL_PORT");
            config.env.push(("AGENT_PORTAL_PORT".into(), record.port.to_string()));
            let generation = record.generation.ok_or("The desktop generation is missing.")?;
            config.env.push(("PORTAL_RUNTIME_GENERATION".into(), generation.to_string()));
            config.env.push(("PORTAL_RUNTIME_ACTIVATION".into(), record.id.clone()));
            config.env.push(("PORTAL_DESKTOP_TRIAL".into(), record.id));
        }
    }
    let supervisor = Supervisor::with_options(config, options);
    app.services().add(Arc::clone(&supervisor));
    watch_records(app, settings, Arc::clone(&supervisor));
    let shown = Mutex::new(None::<String>);
    let handle = app.clone();
    let restart_log = restart_log::RestartLog::new(settings.log_file.clone());
    supervisor.on_change(move |status| {
        restart_log.record(&status.state, status.restarts, status.last_error.as_deref());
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
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(symbiote_desktop::init())
        .manage(Restarts::default())
        .setup(|app| {
            let resolved = Settings::resolve(app.handle()).and_then(|settings| {
                start_backend(app.handle(), &settings)?;
                Ok(settings)
            });
            if resolved.is_err() && desktop_handover::state_arg().is_some() {
                eprintln!("agent portal: desktop handover startup failed");
                app.handle().exit(1);
                return Ok(());
            }
            app.manage(Resolved(resolved));
            app.set_menu(menu(app)?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "status" => show_status_page(app),
                "restart" => restart_backend(app, false),
                "force-restart" => restart_backend(app, true),
                _ => {}
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![portal_settings])
        .run(tauri::generate_context!())
        .expect("error while starting Agent Portal");
}
