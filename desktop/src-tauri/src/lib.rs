//! Desktop harness: runs Agent Portal (with Agent Pool inside it) as a supervised
//! local backend and shows its web UI. Settings come from environment variables
//! or `harness.json` in the app config folder; see ../README.md.

mod harness;
mod setup;

use harness::{Harness, Status};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Manager, RunEvent, State, Url};

struct App(Arc<Harness>);

#[tauri::command]
fn harness_status(app: State<App>) -> Status {
    app.0.status()
}

#[tauri::command]
fn harness_restart(app: State<App>) -> Status {
    app.0.restart();
    app.0.status()
}

#[tauri::command]
fn harness_settings(app: tauri::AppHandle) -> Result<setup::Settings, String> {
    setup::Settings::resolve(&app).map_err(|error| error.to_string())
}

fn show_status_page(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(url) = Url::parse("tauri://localhost/index.html#status") {
            let _ = window.navigate(url);
        }
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let settings = setup::Settings::resolve(app.handle())?;
            let harness = Harness::new(settings.harness_config()?);
            harness.start();
            app.manage(App(harness));

            let status = MenuItem::with_id(app, "status", "Backend Status", true, Some("CmdOrCtrl+Shift+S"))?;
            let restart = MenuItem::with_id(app, "restart", "Restart Backend", true, Some("CmdOrCtrl+Shift+R"))?;
            let harness_menu = Submenu::with_items(app, "Harness", true, &[&status, &restart])?;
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
                &[&PredefinedMenuItem::about(app, None, None)?, &PredefinedMenuItem::separator(app)?, &PredefinedMenuItem::quit(app, None)?],
            )?;
            app.set_menu(Menu::with_items(app, &[&app_menu, &edit, &harness_menu])?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "status" => show_status_page(app),
                "restart" => {
                    app.state::<App>().0.restart();
                    show_status_page(app);
                }
                _ => {}
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![harness_status, harness_restart, harness_settings])
        .build(tauri::generate_context!())
        .expect("error while building the desktop harness");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(app) = handle.try_state::<App>() {
                app.0.stop();
            }
        }
    });
}
