//! Where the harness finds Node, Agent Portal and the installation profile.
//! Environment variables win over `harness.json` in the app config folder;
//! both are optional. A GUI app on macOS does not inherit the shell PATH, so
//! the login shell is asked for it once, and the CLIs the agents run (claude,
//! codex, ...) are found the same way they are in a terminal.

use crate::harness::{free_port, HarnessConfig};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Manager;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileSettings {
    node: Option<PathBuf>,
    portal_dir: Option<PathBuf>,
    project_root: Option<PathBuf>,
    profile_dir: Option<PathBuf>,
    state_dir: Option<PathBuf>,
    port: Option<u16>,
    isolate_cli_homes: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub node: PathBuf,
    pub portal_dir: PathBuf,
    pub project_root: PathBuf,
    pub profile_dir: Option<PathBuf>,
    /// Portal state (board, chats, ledger, ...) of this installation; settings stay in ~/.agent-portal.
    pub state_dir: PathBuf,
    pub port: u16,
    pub log_file: PathBuf,
    pub settings_file: PathBuf,
    pub path: String,
    /// The command that signs Claude Code in for this installation's profile.
    pub claude_sign_in: Option<String>,
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// PATH as a login shell sets it, or None when the shell does not answer in 5 s.
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut child = Command::new(shell)
        .args(["-lc", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            let output = child.wait_with_output().ok()?;
            let path = String::from_utf8(output.stdout).ok()?;
            return (!path.trim().is_empty()).then(|| path.trim().to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    None
}

fn find_in(path: &str, name: &str) -> Option<PathBuf> {
    std::env::split_paths(path).map(|dir| dir.join(name)).find(|candidate| candidate.is_file())
}

impl Settings {
    pub fn resolve(app: &tauri::AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let config_dir = app.path().app_config_dir()?;
        let settings_file = config_dir.join("harness.json");
        let file: FileSettings = std::fs::read_to_string(&settings_file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();

        let inherited = std::env::var("PATH").unwrap_or_default();
        let shell_path = login_shell_path().unwrap_or_default();
        let fallback = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
        let path = [shell_path.as_str(), inherited.as_str(), fallback]
            .iter()
            .filter(|part| !part.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join(":");

        let node = env_path("HARNESS_NODE")
            .or(file.node)
            .or_else(|| find_in(&path, "node"))
            .ok_or("Node.js was not found: install it or set HARNESS_NODE")?;
        // A development build runs the Agent Portal checkout it was built from.
        let portal_dir = env_path("HARNESS_PORTAL_DIR")
            .or(file.portal_dir)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."));
        let portal_dir = portal_dir.canonicalize().unwrap_or(portal_dir);
        // ~/Projects rather than home: the backend's MCP servers index the project root.
        let home = app.path().home_dir().ok();
        let project_root = env_path("HARNESS_PROJECT_ROOT")
            .or(file.project_root)
            .or_else(|| home.as_ref().map(|home| home.join("Projects")).filter(|dir| dir.is_dir()))
            .or(home)
            .ok_or("no project root")?;
        let isolate = std::env::var("HARNESS_ISOLATE_CLI_HOMES").map(|value| value != "0").ok()
            .or(file.isolate_cli_homes)
            .unwrap_or(true);
        let profile_dir = if isolate {
            Some(env_path("HARNESS_PROFILE_DIR").or(file.profile_dir).unwrap_or(app.path().app_data_dir()?.join("profile")))
        } else {
            None
        };
        let state_dir = env_path("HARNESS_STATE_DIR")
            .or(file.state_dir)
            .unwrap_or(app.path().app_data_dir()?.join("portal-state"));
        let port = match std::env::var("HARNESS_PORT").ok().and_then(|value| value.parse().ok()).or(file.port) {
            Some(port) => port,
            None => free_port()?,
        };
        let log_file = app.path().app_log_dir()?.join("portal.log");
        let claude_sign_in = profile_dir
            .as_ref()
            .map(|dir| format!("CLAUDE_CONFIG_DIR=\"{}\" claude   # then /login", dir.join("claude").display()));
        Ok(Self { node, portal_dir, project_root, profile_dir, state_dir, port, log_file, settings_file, path, claude_sign_in })
    }

    pub fn harness_config(&self) -> Result<HarnessConfig, Box<dyn std::error::Error>> {
        let entry = self.portal_dir.join("index.js");
        if !entry.is_file() {
            return Err(format!("Agent Portal not found at {}: set HARNESS_PORTAL_DIR", self.portal_dir.display()).into());
        }
        let mut env = vec![
            ("PATH".to_string(), self.path.clone()),
            ("AGENT_PORTAL_PORT".to_string(), self.port.to_string()),
            ("PORTAL_WEB_ONLY".to_string(), "1".to_string()),
            // The backend stops itself when this app is gone, even after a force quit.
            ("PORTAL_PARENT_PID".to_string(), std::process::id().to_string()),
            ("AGENT_PORTAL_DEFAULT_PROVIDER".to_string(), "claude".to_string()),
            // Run Agent Pool from this checkout's submodule, not the npm release the shared config names.
            ("AGENT_PORTAL_BUNDLED_SERVERS".to_string(), "1".to_string()),
            // Own state beside a terminal or IDE portal: they share only the settings file.
            ("PORTAL_STATE_DIR".to_string(), self.state_dir.display().to_string()),
            // Stay out of portal.local and the backend port file the IDE clients use.
            ("PORTAL_LOCAL_GATEWAY".to_string(), "off".to_string()),
        ];
        if let Some(dir) = &self.profile_dir {
            env.push(("AGENT_POOL_PROFILE_DIR".to_string(), dir.display().to_string()));
        }
        Ok(HarnessConfig {
            program: self.node.clone(),
            args: vec![entry.display().to_string(), "--web".to_string()],
            cwd: self.project_root.clone(),
            env,
            port: self.port,
            health_path: "/api/health".to_string(),
            log_file: self.log_file.clone(),
            max_restarts: 5,
            restart_window: Duration::from_secs(120),
            startup_timeout: Duration::from_secs(60),
            max_health_failures: 3,
            tick: Duration::from_millis(250),
        })
    }
}
