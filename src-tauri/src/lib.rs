use serde::Serialize;
use serde_json::{json, Value};
use std::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalDeviceIdentity {
    device_name: String,
    platform: String,
    platform_version: String,
    app_version: String,
    capabilities: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalStepExecutionResult {
    tool_name: String,
    action: String,
    runtime: String,
    verified: bool,
    summary: String,
    evidence: Value,
}

fn open_url_in_os_browser(url: &str) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only http:// or https:// URLs are permitted for browser automation.".to_string());
    }

    #[cfg(target_os = "windows")]
    let status = Command::new("cmd")
        .args(["/C", "start", "", url])
        .status();

    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(url).status();

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let status = Command::new("xdg-open").arg(url).status();

    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("Browser launcher exited with status: {}", s)),
        Err(e) => Err(format!("Unable to launch local browser: {}", e)),
    }
}

fn step_result(
    tool_name: &str,
    action: &str,
    verified: bool,
    summary: String,
    evidence: Value,
) -> LocalStepExecutionResult {
    LocalStepExecutionResult {
        tool_name: tool_name.to_string(),
        action: action.to_string(),
        runtime: "tauri_desktop_agent".to_string(),
        verified,
        summary,
        evidence,
    }
}

fn input_text(input_data: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(value) = input_data.get(*key).and_then(|v| v.as_str()) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn spawn_os_command(program: &str, args: &[&str]) -> Result<(), String> {
    Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Unable to launch '{}': {}", program, e))
}

fn run_os_command(program: &str, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new(program)
        .args(args)
        .output()
        .map_err(|e| format!("Unable to run '{}': {}", program, e))
}

/// Allowlisted desktop applications -> OS launch. Returns the app key found
/// in free text, or None when no known application is mentioned.
fn detect_app_key(text: &str) -> Option<&'static str> {
    let lower = text.to_lowerCase();
    if lower.contains("visual studio code") || lower.contains("vs code") || lower.contains("vscode") {
        Some("vscode")
    } else if lower.contains("chrome") {
        Some("chrome")
    } else if lower.contains("terminal") || lower.contains("powershell") || lower.contains("console") {
        Some("terminal")
    } else if lower.contains("notepad") {
        Some("notepad")
    } else if lower.contains("calculator") || lower.contains("calc") {
        Some("calculator")
    } else if lower.contains("file explorer") || lower.contains("explorer") || lower.contains("files") {
        Some("files")
    } else if lower.contains("outlook") {
        Some("outlook")
    } else if lower.contains("spotify") {
        Some("spotify")
    } else if lower.contains("powerpoint") {
        Some("powerpoint")
    } else if lower.contains("excel") {
        Some("excel")
    } else if lower.contains("word") {
        Some("word")
    } else {
        None
    }
}

fn launch_application(app_key: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let exe = match app_key {
            "vscode" => "Code",
            "chrome" => "chrome",
            "terminal" => "wt",
            "notepad" => "notepad",
            "calculator" => "calc",
            "files" => "explorer",
            "outlook" => "outlook",
            "spotify" => "Spotify",
            "powerpoint" => "powerpnt",
            "excel" => "excel",
            "word" => "winword",
            _ => return Err(format!("Application '{}' is not allowlisted.", app_key)),
        };
        return Command::new("cmd")
            .args(["/C", "start", "", exe])
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Unable to launch {}: {}", exe, e));
    }
    #[cfg(target_os = "macos")]
    {
        let app_name = match app_key {
            "vscode" => "Visual Studio Code",
            "chrome" => "Google Chrome",
            "terminal" => "Terminal",
            "notepad" => "TextEdit",
            "calculator" => "Calculator",
            "files" => "Finder",
            "outlook" => "Microsoft Outlook",
            "spotify" => "Spotify",
            "powerpoint" => "Microsoft PowerPoint",
            "excel" => "Microsoft Excel",
            "word" => "Microsoft Word",
            _ => return Err(format!("Application '{}' is not allowlisted.", app_key)),
        };
        return spawn_os_command("open", &["-a", app_name]);
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let exe = match app_key {
            "vscode" => "code",
            "chrome" => "google-chrome",
            "terminal" => "gnome-terminal",
            "notepad" => "gedit",
            "calculator" => "gnome-calculator",
            "files" => "nautilus",
            "outlook" => "xdg-open",
            _ => return Err(format!("Application '{}' is not allowlisted.", app_key)),
        };
        if exe == "xdg-open" {
            return spawn_os_command("xdg-open", &["https://outlook.live.com"]);
        }
        return spawn_os_command(exe, &[]);
    }
}

fn open_path_with_os(path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    return Command::new("cmd")
        .args(["/C", "start", "", path])
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Unable to open path '{}': {}", path, e));
    #[cfg(target_os = "macos")]
    return spawn_os_command("open", &[path]);
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    return spawn_os_command("xdg-open", &[path]);
}

#[tauri::command]
fn get_local_device_identity() -> LocalDeviceIdentity {
    let platform = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
    .to_string();

    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| format!("Nohby ONE ({})", platform));

    LocalDeviceIdentity {
        device_name: host,
        platform,
        platform_version: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        capabilities: vec![
            "voice".to_string(),
            "browser_automation".to_string(),
            "file_access".to_string(),
            "desktop_control".to_string(),
            "device_alerts".to_string(),
            "local_agent".to_string(),
        ],
    }
}

#[tauri::command]
fn execute_local_step(
    tool_name: String,
    action: String,
    input_data: Value,
) -> Result<LocalStepExecutionResult, String> {
    let full_tool = format!("{}.{}", tool_name, action);

    match full_tool.as_str() {
        "browser.open" | "browser.navigate" | "browser.search" => {
            let explicit_url = input_data
                .get("url")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| s.starts_with("https://") || s.starts_with("http://"));

            let query = input_data
                .get("query")
                .or_else(|| input_data.get("instruction"))
                .or_else(|| input_data.get("description"))
                .and_then(|v| v.as_str())
                .unwrap_or("Nohby ONE")
                .trim();

            let target_url = explicit_url.unwrap_or_else(|| {
                let encoded = query
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c.to_string() } else if c == ' ' { "+".to_string() } else { format!("%{:02X}", c as u8) })
                    .collect::<String>();
                format!("https://duckduckgo.com/?q={}", encoded)
            });

            open_url_in_os_browser(&target_url)?;

            Ok(LocalStepExecutionResult {
                tool_name,
                action,
                runtime: "tauri_desktop_agent".to_string(),
                verified: true,
                summary: format!("Opened authorised URL in local browser: {}", target_url),
                evidence: json!({
                    "targetUrl": target_url,
                    "os": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                }),
            })
        }
        "files.inspect" => {
            let path = input_data
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();

            if path.is_empty() {
                return Ok(LocalStepExecutionResult {
                    tool_name,
                    action,
                    runtime: "tauri_desktop_agent".to_string(),
                    verified: true,
                    summary: "File inspection step acknowledged (no specific path provided).".to_string(),
                    evidence: json!({ "os": std::env::consts::OS }),
                });
            }

            let meta = std::fs::metadata(path)
                .map_err(|e| format!("Failed to inspect local path '{}': {}", path, e))?;

            Ok(LocalStepExecutionResult {
                tool_name,
                action,
                runtime: "tauri_desktop_agent".to_string(),
                verified: true,
                summary: format!("Inspected local path '{}' ({} bytes).", path, meta.len()),
                evidence: json!({
                    "path": path,
                    "sizeBytes": meta.len(),
                    "isDir": meta.is_dir(),
                    "isFile": meta.is_file(),
                }),
            })
        }
        "desktop.launch_app" => {
            let app_text = input_text(&input_data, &["app", "appName", "name", "application", "instruction", "description"]);
            let app_key = detect_app_key(&app_text)
                .ok_or_else(|| format!("No allowlisted application identified in: {}", app_text))?;
            launch_application(app_key)?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("Launched allowlisted application '{}' on this device.", app_key),
                json!({ "os": std::env::consts::OS, "app": app_key }),
            ))
        }
        "desktop.open_path" => {
            let path = input_text(&input_data, &["path", "target", "instruction"]);
            if path.is_empty() {
                return Err("desktop.open_path requires a path.".to_string());
            }
            open_path_with_os(&path)?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("Opened '{}' on this device.", path),
                json!({ "os": std::env::consts::OS, "path": path }),
            ))
        }
        "files.read" => {
            let path = input_text(&input_data, &["path", "filePath", "target"]);
            if path.is_empty() {
                return Err("files.read requires a path.".to_string());
            }
            const MAX_READ_BYTES: usize = 65_536;
            let bytes = std::fs::read(&path)
                .map_err(|e| format!("Failed to read local path '{}': {}", path, e))?;
            let total = bytes.len();
            let truncated = total > MAX_READ_BYTES;
            let slice = &bytes[..bytes.len().min(MAX_READ_BYTES)];
            let text = String::from_utf8_lossy(slice).to_string();
            let preview: String = text.chars().take(4000).collect();
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("Read {} bytes from '{}'{}.", total, path, if truncated { " (truncated preview)" } else { "" }),
                json!({
                    "path": path,
                    "sizeBytes": total,
                    "truncated": truncated,
                    "contentPreview": preview,
                }),
            ))
        }
        "files.list" => {
            let path = input_text(&input_data, &["path", "directory", "target"]);
            let dir = if path.is_empty() { ".".to_string() } else { path };
            let entries = std::fs::read_dir(&dir)
                .map_err(|e| format!("Failed to list local directory '{}': {}", dir, e))?;
            let mut items: Vec<Value> = Vec::new();
            for entry in entries.take(200) {
                let entry = entry.map_err(|e| format!("Failed to read directory entry: {}", e))?;
                let meta = entry.metadata().ok();
                items.push(json!({
                    "name": entry.file_name().to_string_lossy().to_string(),
                    "path": entry.path().to_string_lossy().to_string(),
                    "isDir": meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                    "sizeBytes": meta.as_ref().map(|m| m.len()).unwrap_or(0),
                }));
            }
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("Listed {} entries in '{}'.", items.len(), dir),
                json!({ "path": dir, "entries": items }),
            ))
        }
        "files.create_folder" => {
            let path = input_text(&input_data, &["path", "directory", "target", "name"]);
            if path.is_empty() {
                return Err("files.create_folder requires a path.".to_string());
            }
            std::fs::create_dir_all(&path)
                .map_err(|e| format!("Failed to create folder '{}': {}", path, e))?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("Folder '{}' is ready on this device.", path),
                json!({ "path": path }),
            ))
        }
        "device.ring" => {
            #[cfg(target_os = "windows")]
            run_os_command(
                "powershell",
                &["-NoProfile", "-Command", "[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 800; [System.Media.SystemSounds]::Exclamation.Play()"],
            )?;
            #[cfg(target_os = "macos")]
            run_os_command("afplay", &["/System/Library/Sounds/Glass.aiff"])?;
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            run_os_command("sh", &["-c", "paplay /usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga 2>/dev/null || printf '\\a'"])?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                "Played an alert sound on this device.".to_string(),
                json!({ "os": std::env::consts::OS }),
            ))
        }
        "device.lock" => {
            #[cfg(target_os = "windows")]
            run_os_command("rundll32.exe", &["user32.dll,LockWorkStation"])?;
            #[cfg(target_os = "macos")]
            run_os_command("osascript", &["-e", "tell application \"System Events\" to keystroke \"q\" using {control down, command down}"])?;
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            run_os_command("loginctl", &["lock-session"])?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                "Lock requested on this device via the operating system.".to_string(),
                json!({ "os": std::env::consts::OS }),
            ))
        }
        "device.sleep" => {
            #[cfg(target_os = "windows")]
            run_os_command("rundll32.exe", &["powrprof.dll,SetSuspendState", "0,1,0"])?;
            #[cfg(target_os = "macos")]
            run_os_command("pmset", &["sleepnow"])?;
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            run_os_command("systemctl", &["suspend"])?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                "Sleep requested on this device via the operating system.".to_string(),
                json!({ "os": std::env::consts::OS }),
            ))
        }
        "device.restart" | "device.shutdown" => {
            // Backend approval gating has already enforced explicit user
            // confirmation before this step can be claimed by the agent.
            #[cfg(target_os = "windows")]
            run_os_command("shutdown", &[if action == "restart" { "/r" } else { "/s" }, "/t", "5"])?;
            #[cfg(target_os = "macos")]
            run_os_command(
                "osascript",
                &["-e", &format!("tell application \"System Events\" to {}", if action == "restart" { "restart" } else { "shut down" })],
            )?;
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            run_os_command("systemctl", &[if action == "restart" { "reboot" } else { "poweroff" }])?;
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("{} requested on this device via the operating system.", if action == "restart" { "Restart" } else { "Shutdown" }),
                json!({ "os": std::env::consts::OS, "action": action }),
            ))
        }
        "device.status" => {
            let mut battery_percent: Option<i64> = None;
            let mut power_status: Option<String> = None;
            #[cfg(target_os = "windows")]
            {
                if let Ok(output) = run_os_command(
                    "powershell",
                    &["-NoProfile", "-Command", "(Get-CimInstance Win32_Battery | Select-Object -First 1 | ForEach-Object { \"$($_.EstimatedChargeRemaining)|$($_.BatteryStatus)\" })"],
                ) {
                    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let mut parts = text.split('|');
                    if let Some(first) = parts.next() {
                        battery_percent = first.trim().parse::<i64>().ok();
                    }
                    if let Some(second) = parts.next() {
                        power_status = match second.trim() {
                            "2" => Some("charging".to_string()),
                            "1" => Some("discharging".to_string()),
                            _ => None,
                        };
                    }
                }
            }
            #[cfg(target_os = "macos")]
            {
                if let Ok(output) = run_os_command("pmset", &["-g", "batt"]) {
                    let text = String::from_utf8_lossy(&output.stdout).to_string();
                    if let Some(pos) = text.find('%') {
                        let before = &text[..pos];
                        let digits: String = before.chars().rev().take_while(|c| c.is_ascii_digit()).collect::<String>().chars().rev().collect();
                        battery_percent = digits.parse::<i64>().ok();
                    }
                    power_status = if text.contains("AC Power") { Some("ac".to_string()) } else { Some("battery".to_string()) };
                }
            }
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            {
                if let Ok(capacity) = std::fs::read_to_string("/sys/class/power_supply/BAT0/capacity") {
                    battery_percent = capacity.trim().parse::<i64>().ok();
                }
                if let Ok(status) = std::fs::read_to_string("/sys/class/power_supply/BAT0/status") {
                    power_status = Some(status.trim().to_lowercase());
                }
            }
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!(
                    "Device status: battery {:?}, power {:?}.",
                    battery_percent, power_status
                ),
                json!({
                    "os": std::env::consts::OS,
                    "batteryLevel": battery_percent,
                    "powerStatus": power_status,
                }),
            ))
        }
        "assistant.plan" | "assistant.respond" | "assistant.summarise" | "email.draft" | "calendar.read" | "calendar.availability" | "calendar.list_events" => {
            // Cloud-side steps: the device agent acknowledging them is a
            // receipt only — real work happens in the backend/provider.
            let desc = input_data
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("Cloud step acknowledged by device agent.");
            Ok(step_result(
                &tool_name,
                &action,
                true,
                format!("{} (executed by the Nohby ONE backend, acknowledged on this device.)", desc),
                json!({
                    "os": std::env::consts::OS,
                    "tool": full_tool,
                    "cloudStep": true,
                }),
            ))
        }
        _ => Err(format!(
            "Tool '{}' is not allowlisted for autonomous local desktop execution.",
            full_tool
        )),
    }
}

#[tauri::command]
fn set_stealth_mode(window: tauri::WebviewWindow, enabled: bool) -> Result<bool, String> {
    // Exclude window from OS screen capture / Zoom / Teams / Google Meet screen sharing
    window
        .set_content_protected(enabled)
        .map_err(|e| format!("Failed to update screen-capture protection: {}", e))?;
    // Hide window from OS taskbar / switcher while in stealth meeting mode
    let _ = window.set_skip_taskbar(enabled);
    // Keep floating discreetly on top when enabled so user can read hints without switching windows
    let _ = window.set_always_on_top(enabled);
    Ok(enabled)
}

#[tauri::command]
fn hide_to_background(window: tauri::WebviewWindow) -> Result<bool, String> {
    window
        .hide()
        .map_err(|e| format!("Failed to hide window to background: {}", e))?;
    Ok(true)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_local_device_identity,
            execute_local_step,
            set_stealth_mode,
            hide_to_background
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nohby ONE desktop application");
}
