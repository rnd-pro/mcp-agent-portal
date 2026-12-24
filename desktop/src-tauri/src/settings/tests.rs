use super::{with_user_bin, Settings};
use std::path::Path;

#[test]
fn supervised_backend_claims_the_installation_state() {
    let settings = Settings {
        node: "node".into(),
        portal_dir: "portal".into(),
        project_root: "project".into(),
        profile_dir: None,
        state_dir: "desktop-state".into(),
        config_path: None,
        port: None,
        log_file: "portal.log".into(),
        settings_file: "harness.json".into(),
        claude_sign_in: None,
        managed_bundle: None,
        path: String::new(),
    };

    let (service, _) = settings.service();
    let env: std::collections::HashMap<_, _> = service.env.into_iter().collect();
    assert_eq!(env["PORTAL_STATE_DIR"], "desktop-state");
    assert_eq!(env["PORTAL_BACKEND"], "1");
    assert_eq!(env["PORTAL_DESKTOP_RESTART"], "1");
}

#[test]
fn user_bin_follows_the_login_shell_path_once() {
    let home = Some(Path::new("/home/user"));
    let added = "/opt/bin:/usr/bin:/home/user/.local/bin";
    assert_eq!(with_user_bin("/opt/bin:/usr/bin".into(), home), added);
    assert_eq!(with_user_bin(added.into(), home), added);
    for known in [
        "/home/user/.local/bin:/usr/bin",
        "/home/user/.local/bin/:/usr/bin",
    ] {
        assert_eq!(with_user_bin(known.into(), home), known);
    }
    assert_eq!(with_user_bin(String::new(), home), "/home/user/.local/bin");
}

#[test]
fn user_bin_is_only_an_absolute_folder_below_home() {
    for home in [None, Some(""), Some("home/user"), Some("/home/a:b")] {
        assert_eq!(
            with_user_bin("/usr/bin".into(), home.map(Path::new)),
            "/usr/bin"
        );
    }
}
