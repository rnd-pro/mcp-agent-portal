//! Standalone, disposable WebKit client for the Portal comparison fixture on macOS.
use std::{env, error::Error, io::Write, thread, time::Duration};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

// The report stays in the URL fragment and the local process pipe.
fn report(url: &Url) -> i32 {
    let Some(fragment) = url.fragment().filter(|s| !s.is_empty() && s.len() <= 32 * 1024) else {
        eprintln!("Missing or oversized comparison report");
        return 2;
    };
    let mut output = std::io::stdout().lock();
    if let Err(error) = writeln!(output, "PORTAL_COMPARISON={fragment}").and_then(|_| output.flush()) {
        eprintln!("Cannot deliver comparison report: {error}");
        return 2;
    }
    i32::from(url.query() != Some("ok=1"))
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let input = args.next().ok_or("Expected the comparison URL")?;
    let url = Url::parse(&input)?;
    if !input.starts_with("http://127.0.0.1:")
        || url.host_str() != Some("127.0.0.1")
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.port(), Some(1024..))
        || url.path() != "/"
    {
        return Err("Expected an HTTP loopback fixture on an unprivileged port".into());
    }
    let (width, height) = match (args.next(), args.next(), args.next()) {
        (None, None, None) => (1280, 760),
        (Some(w), Some(h), None) => (w.parse::<u16>()?, h.parse::<u16>()?),
        _ => return Err("Pass both window dimensions or neither".into()),
    };
    if width == 0 || height == 0 {
        return Err("Expected positive window dimensions".into());
    }

    // Skip the configured main window, its capabilities and the desktop supervisor.
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = "com.rnd-pro.portal-comparison".into();
    config.app.windows.clear();
    config.app.with_global_tauri = false;
    let origin = url.origin();
    let report_origin = origin.clone();
    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "comparison", WebviewUrl::External(url))
                .title("Portal comparison")
                .incognito(true)
                .inner_size(width.into(), height.into())
                .center()
                .focused(true)
                .devtools(false)
                .disable_drag_drop_handler()
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .on_navigation(move |next| {
                    next.origin() == origin && matches!(next.path(), "/" | "/comparison.html")
                })
                .on_page_load(move |window, page| {
                    if page.event() == PageLoadEvent::Finished
                        && page.url().origin() == report_origin
                        && page.url().path() == "/comparison.html"
                        && matches!(page.url().query(), Some("ok=1" | "ok=0"))
                    {
                        window.app_handle().exit(report(page.url()));
                    }
                })
                .build()?;
            let handle = app.handle().clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(190));
                handle.exit(124);
            });
            Ok(())
        })
        .run(context)?;
    Ok(())
}
