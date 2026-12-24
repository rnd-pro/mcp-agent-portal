//! Where the app finds Node.js, Agent Portal and the installation profile, and how it runs the backend.
//! Environment overrides apply to supported settings in `harness.json`; both are optional. A bundled app runs
//! the Agent Portal and Node.js it carries (`runtime/`, staged by desktop/scripts/stage-portal.mjs); a development
//! build runs the checkout it was built from with the login shell's Node.js.

use crate::desktop_handover;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use symbiote_desktop::supervisor::{HealthWatch, ServiceConfig, ServiceOptions};
use symbiote_desktop::{runtime, shell_env, PARENT_PID_ENV};
use tauri::Manager;

#[cfg(test)]
mod tests;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileSettings {
    node: Option<PathBuf>,
    portal_dir: Option<PathBuf>,
    project_root: Option<PathBuf>,
    profile_dir: Option<PathBuf>,
    state_dir: Option<PathBuf>,
    #[serde(default, deserialize_with = "explicit_path")]
    config_path: Option<PathBuf>,
    port: Option<u16>,
    isolate_cli_homes: Option<bool>,
}

fn explicit_path<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PathBuf>, D::Error> {
    PathBuf::deserialize(deserializer).map(Some)
}

fn load_settings(file: &Path) -> Result<FileSettings, String> {
    match std::fs::read_to_string(file) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|_| "Invalid harness.json: check the settings and configPath type.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(FileSettings::default())
        }
        Err(_) => Err("Cannot read harness.json: check its permissions.".into()),
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub node: PathBuf,
    pub portal_dir: PathBuf,
    pub project_root: PathBuf,
    pub profile_dir: Option<PathBuf>,
    /// Portal state (board, chats, ledger, ...) of this installation.
    pub state_dir: PathBuf,
    #[serde(skip)]
    pub config_path: Option<PathBuf>,
    /// A fixed port; the backend picks a free one otherwise.
    pub port: Option<u16>,
    pub log_file: PathBuf,
    pub settings_file: PathBuf,
    /// The command that signs Claude Code in for this installation's profile.
    pub claude_sign_in: Option<String>,
    /// Only the Node and Portal shipped inside this app participate in managed replacement.
    #[serde(skip)]
    pub managed_bundle: Option<PathBuf>,
    #[serde(skip)]
    path: String,
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// `path` followed by the user's `~/.local/bin`, where agent CLIs install themselves. Many shells add that folder
/// only in the interactive profile, which the login shell does not read.
fn with_user_bin(path: String, home: Option<&Path>) -> String {
    let Some(dir) = home
        .filter(|home| home.is_absolute())
        .map(|home| home.join(".local/bin"))
    else {
        return path;
    };
    let text = dir.display().to_string();
    if text.contains(':') || path.split(':').any(|part| Path::new(part) == dir) {
        return path;
    }
    if path.is_empty() {
        return text;
    }
    format!("{path}:{text}")
}

impl Settings {
    pub fn resolve(app: &tauri::AppHandle) -> Result<Self, String> {
        let handover_state = desktop_handover::state_arg();
        let handover = handover_state
            .as_ref()
            .map(|state| {
                desktop_handover::read(state)?.ok_or_else(|| "Missing desktop handover.".to_string())
            })
            .transpose()?;
        let paths = app.path();
        let settings_file = paths
            .app_config_dir()
            .map_err(|error| error.to_string())?
            .join("harness.json");
        let file = load_settings(&settings_file)?;
        if let Some(path) = &file.config_path {
            if !path.is_absolute() || !path.is_file() {
                return Err("configPath must be an absolute path to an existing file.".into());
            }
        }
        let data_dir = paths.app_data_dir().map_err(|error| error.to_string())?;
        let home = paths.home_dir().ok();

        let bundled_portal =
            runtime::bundled(app, "agent-portal").filter(|dir| dir.join("index.js").is_file());
        let portal_dir = handover
            .as_ref()
            .and_then(|_| desktop_handover::app_path())
            .map(|app| app.join("Contents/Resources/runtime/agent-portal"))
            .or_else(|| env_path("HARNESS_PORTAL_DIR"))
            .or(file.portal_dir)
            .or(bundled_portal);
        // rustc path remapping does not rewrite env! string literals.
        #[cfg(portal_dev_checkout)]
        let portal_dir =
            portal_dir.or_else(|| Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")));
        let portal_dir = portal_dir.ok_or("Agent Portal runtime missing: set HARNESS_PORTAL_DIR")?;
        let portal_dir = portal_dir.canonicalize().unwrap_or(portal_dir);
        if !portal_dir.join("index.js").is_file() {
            return Err(format!(
                "Agent Portal not found at {}: set HARNESS_PORTAL_DIR",
                portal_dir.display()
            ));
        }

        let mut path = with_user_bin(shell_env::merged_path(), home.as_deref());
        let bundled_node = handover
            .as_ref()
            .and_then(|_| desktop_handover::app_path())
            .map(|app| app.join("Contents/Resources/runtime/node/bin/node"));
        let node = runtime::node(
            app,
            bundled_node.or_else(|| env_path("HARNESS_NODE")).or(file.node),
            &path,
        )
        .ok_or("Node.js was not found: install it or set HARNESS_NODE")?;
        let managed_bundle = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.ancestors()
                    .find(|parent| parent.extension().is_some_and(|ext| ext == "app"))
                    .map(Path::to_path_buf)
            })
            .filter(|bundle| portal_dir.starts_with(bundle) && node.starts_with(bundle));
        // The agent CLIs keep the login shell's Node.js; the app's own one is the fallback for those without one.
        if let Some(dir) = node.parent() {
            path = format!("{path}:{}", dir.display());
        }

        // ~/Projects rather than home: the backend's MCP servers index the project root.
        let project_root = handover
            .as_ref()
            .map(|record| record.project_root.clone())
            .or_else(|| env_path("HARNESS_PROJECT_ROOT"))
            .or(file.project_root)
            .or_else(|| {
                home.as_ref()
                    .map(|home| home.join("Projects"))
                    .filter(|dir| dir.is_dir())
            })
            .or(home)
            .ok_or("no project root")?;
        let isolate = std::env::var("HARNESS_ISOLATE_CLI_HOMES")
            .map(|value| value != "0")
            .ok()
            .or(file.isolate_cli_homes)
            .unwrap_or(true);
        let profile_dir = isolate.then(|| {
            env_path("HARNESS_PROFILE_DIR")
                .or(file.profile_dir)
                .unwrap_or_else(|| data_dir.join("profile"))
        });
        let state_dir = handover_state.or_else(|| env_path("HARNESS_STATE_DIR"))
            .or(file.state_dir)
            .unwrap_or_else(|| data_dir.join("portal-state"));
        let port = handover.as_ref().map(|record| record.port).or_else(|| {
            std::env::var("HARNESS_PORT")
                .ok()
                .and_then(|value| value.parse().ok())
                .or(file.port)
        });
        let log_file = paths
            .app_log_dir()
            .map_err(|error| error.to_string())?
            .join("portal.log");
        let claude_sign_in = profile_dir.as_ref().map(|dir| {
            format!(
                "CLAUDE_CONFIG_DIR=\"{}\" claude   # then /login",
                dir.join("claude").display()
            )
        });
        Ok(Self {
            node,
            portal_dir,
            project_root,
            profile_dir,
            state_dir,
            config_path: file.config_path,
            port,
            log_file,
            settings_file,
            claude_sign_in,
            managed_bundle,
            path,
        })
    }

    /// The backend as a supervised symbiote-desktop service.
    pub fn service(&self) -> (ServiceConfig, ServiceOptions) {
        let mut env = vec![
            ("PATH".to_string(), self.path.clone()),
            (
                "AGENT_PORTAL_DEFAULT_PROVIDER".to_string(),
                "claude".to_string(),
            ),
            // Run Agent Pool from the portal's packages, not the npm release the shared config names.
            ("AGENT_PORTAL_BUNDLED_SERVERS".to_string(), "1".to_string()),
            // The supervised backend claims the state snapshot on each start, including restarts.
            ("PORTAL_BACKEND".to_string(), "1".to_string()),
            (crate::managed_restart::SUPPORT_ENV.to_string(), "1".to_string()),
            // Own state beside a terminal or IDE portal: they share only the settings file.
            (
                "PORTAL_STATE_DIR".to_string(),
                self.state_dir.display().to_string(),
            ),
            // Stay out of portal.local and the backend port file the IDE clients use.
            ("PORTAL_LOCAL_GATEWAY".to_string(), "off".to_string()),
        ];
        if let Some(port) = self.port {
            env.push(("AGENT_PORTAL_PORT".to_string(), port.to_string()));
        }
        if let Some(path) = &self.config_path {
            env.push(("PORTAL_CONFIG_REQUIRED".into(), "1".into()));
            env.push((
                "PORTAL_CONFIG_PATH".into(),
                path.to_string_lossy().into_owned(),
            ));
        }
        if cfg!(target_os = "macos") {
            if let Some(bundle) = &self.managed_bundle {
                env.push(("PORTAL_DESKTOP_MANAGED".into(), "1".into()));
                env.push(("PORTAL_DESKTOP_BUNDLE".into(), bundle.display().to_string()));
                env.push(("PORTAL_DESKTOP_PID".into(), std::process::id().to_string()));
            }
        }
        if let Some(dir) = &self.profile_dir {
            env.push((
                "AGENT_POOL_PROFILE_DIR".to_string(),
                dir.display().to_string(),
            ));
        }
        let config = ServiceConfig {
            id: "agent-portal".into(),
            program: self.node.clone(),
            args: vec![
                self.portal_dir.join("index.js").display().to_string(),
                "--web".into(),
            ],
            cwd: Some(self.project_root.clone()),
            env,
            // The backend stops itself when this app is gone, even after a force quit.
            parent_pid_env: Some(PARENT_PID_ENV.into()),
            health_path: "/api/health".into(),
            startup_timeout: Duration::from_secs(60),
            max_restarts: 5,
            restart_window: Duration::from_secs(120),
        };
        let options = ServiceOptions {
            log_file: Some(self.log_file.clone()),
            health_watch: Some(HealthWatch {
                interval: Duration::from_secs(5),
                failures: 3,
            }),
            // Stopping the backend also stops the agent CLIs it runs.
            process_group: true,
        };
        (config, options)
    }
}
