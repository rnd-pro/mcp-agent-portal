use super::Settings;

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
}
