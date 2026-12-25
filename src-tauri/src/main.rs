#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::{Update, UpdaterExt};

enum HostCommand {
    ApplyUpdate,
    CheckUpdate { manual: bool },
    ListPrinters { id: String },
    OpenDrawer { id: String, printer: Option<String>, pin: String },
    PrintRaw { id: String, printer: Option<String>, data_base64: String, doc_name: String },
}

struct UpdateController {
    pending: Mutex<Option<Update>>,
    busy: AtomicBool,
    checking: AtomicBool,
    sender: mpsc::Sender<HostCommand>,
}

struct LocalServer(Mutex<Option<Child>>);

impl LocalServer {
    fn send_line(&self, line: &str) -> bool {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(child) = guard.as_mut() {
                if let Some(stdin) = child.stdin.as_mut() {
                    return writeln!(stdin, "{line}").is_ok() && stdin.flush().is_ok();
                }
            }
        }
        false
    }
    fn replace(&self, next: LocalServer) {
        self.stop();
        if let (Ok(mut dst), Ok(mut src)) = (self.0.lock(), next.0.lock()) {
            *dst = src.take();
        }
    }
    fn stop(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                // Closing stdin requests a clean SQLite shutdown in the Node host.
                drop(child.stdin.take());
                let until = Instant::now() + Duration::from_secs(10);
                while Instant::now() < until {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for LocalServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn ready_url(line: &str) -> Option<Url> {
    let url = Url::parse(line.strip_prefix("FELIX_READY=")?).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some_and(|port| port > 0)
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

enum StartupEvent {
    Ready(Url),
    Failed(String),
}

fn sanitize_diagnostic(raw: &str) -> String {
    raw.chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(360)
        .collect()
}

fn error_message(line: &str) -> Option<String> {
    let text = sanitize_diagnostic(line.strip_prefix("FELIX_ERROR=")?);
    (!text.is_empty()).then_some(text)
}

const APP_WINDOW_TITLE: &str = match option_env!("POS_WINDOW_TITLE") {
    Some(value) if !value.is_empty() => value,
    _ => "Repuestos Félix",
};
const APP_DATA_FOLDER: &str = match option_env!("POS_DATA_FOLDER") {
    Some(value) if !value.is_empty() => value,
    _ => "RepuestosFelix",
};

fn default_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|local| Path::new(&local).join(APP_DATA_FOLDER).join("POS"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|home| {
            Path::new(&home)
                .join("Library")
                .join("Application Support")
                .join(APP_DATA_FOLDER)
                .join("POS")
        })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| Path::new(&home).join(".local").join("share")))
            .map(|base| base.join(APP_DATA_FOLDER).join("POS"))
    }
}

const UPDATE_LOG_MAX_BYTES: usize = 256 * 1024;
const UPDATE_LOG_KEEP_BYTES: usize = 64 * 1024;

fn format_utc_timestamp(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn now_utc_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_timestamp(secs)
}

fn append_update_log(data_dir: Option<&Path>, stage: &str, detail: &str) {
    let Some(dir) = data_dir else { return; };
    let log_path = dir.join("update.log");
    let _ = fs::create_dir_all(dir);
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() as usize > UPDATE_LOG_MAX_BYTES {
            if let Ok(raw) = fs::read(&log_path) {
                let start = raw.len().saturating_sub(UPDATE_LOG_KEEP_BYTES);
                let cut = raw[start..]
                    .iter()
                    .position(|&b| b == b'\n')
                    .map(|offset| start + offset + 1)
                    .unwrap_or(start);
                let _ = fs::write(&log_path, &raw[cut..]);
            }
        }
    }
    let clean_stage = sanitize_diagnostic(stage);
    let clean_detail = sanitize_diagnostic(detail);
    let line = format!("[{}] [{}] {}\r\n", now_utc_timestamp(), clean_stage, clean_detail);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = file.write_all(line.as_bytes());
    }
}

fn record_native_startup_error(data_dir: Option<&Path>, detail: &str) -> Option<PathBuf> {
    let dir = data_dir?;
    let log_path = dir.join("startup-error.log");
    let _ = fs::create_dir_all(dir);
    #[cfg(windows)]
    const LAUNCHER_ORIGIN: &str = "lanzador-windows";
    #[cfg(target_os = "macos")]
    const LAUNCHER_ORIGIN: &str = "lanzador-macos";
    #[cfg(not(any(windows, target_os = "macos")))]
    const LAUNCHER_ORIGIN: &str = "lanzador-escritorio";
    let content = format!(
        "Origen: {LAUNCHER_ORIGIN}\nDiagnostico: {}\n",
        sanitize_diagnostic(detail)
    );
    if !log_path.exists() {
        let _ = fs::write(&log_path, content);
    } else if let Ok(existing) = fs::read_to_string(&log_path) {
        if !existing.contains(&sanitize_diagnostic(detail)) {
            let _ = fs::write(&log_path, format!("{existing}\n{content}"));
        }
    }
    Some(log_path)
}

#[cfg(test)]
fn start_server(resources: &Path, data_dir: &Path) -> Result<(LocalServer, Url), String> {
    start_server_with_commands(resources, data_dir, None)
}

fn start_server_with_commands(
    resources: &Path,
    data_dir: &Path,
    command_tx: Option<mpsc::Sender<HostCommand>>,
) -> Result<(LocalServer, Url), String> {
    // Tauri returns canonical Windows paths. Node's CLI rejects the \\?\ prefix.
    let resources = dunce::simplified(resources);
    let app = resources.join("app");
    #[cfg(windows)]
    const NODE_BINARY: &str = "node.exe";
    #[cfg(not(windows))]
    const NODE_BINARY: &str = "node";
    let node = resources.join("runtime").join(NODE_BINARY);
    let mut command = Command::new(&node);
    command
        .arg(app.join("src").join("desktop").join("main.js"))
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--assets")
        .arg(app.join("assets"))
        .current_dir(&app)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|err| {
        format!(
            "No se pudo iniciar el motor local ({NODE_BINARY}): {}.",
            sanitize_diagnostic(&err.to_string())
        )
    })?;
    let output = child.stdout.take().ok_or("No se pudo abrir la salida del servicio local.")?;
    let stderr = child.stderr.take();
    let server = LocalServer(Mutex::new(Some(child)));
    let (send, receive) = mpsc::sync_channel(1);
    let stderr_handle = std::thread::spawn(move || {
        let mut captured = Vec::new();
        if let Some(mut err) = stderr {
            let mut chunk = [0u8; 512];
            while let Ok(read) = err.read(&mut chunk) {
                if read == 0 {
                    break;
                }
                if captured.len() < 2048 {
                    let take = (2048 - captured.len()).min(read);
                    captured.extend_from_slice(&chunk[..take]);
                }
            }
        }
        sanitize_diagnostic(&String::from_utf8_lossy(&captured))
    });
    std::thread::spawn(move || {
        let mut ready_sent = false;
        let mut reported_error: Option<String> = None;
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            if !ready_sent {
                if let Some(url) = ready_url(&line) {
                    ready_sent = true;
                    let _ = send.try_send(StartupEvent::Ready(url));
                } else if let Some(message) = error_message(&line) {
                    reported_error = Some(message);
                    break;
                }
            } else if line.trim() == "FELIX_APPLY_UPDATE" {
                if let Some(tx) = command_tx.as_ref() {
                    let _ = tx.send(HostCommand::ApplyUpdate);
                }
            } else if line.trim() == "FELIX_CHECK_UPDATE" {
                if let Some(tx) = command_tx.as_ref() {
                    let _ = tx.send(HostCommand::CheckUpdate { manual: true });
                }
            } else if line.trim() == "FELIX_CHECK_UPDATE_SILENT" {
                if let Some(tx) = command_tx.as_ref() {
                    let _ = tx.send(HostCommand::CheckUpdate { manual: false });
                }
            } else if let Some(req_id) = line.trim().strip_prefix("FELIX_PRINTERS_LIST=") {
                if let Some(tx) = command_tx.as_ref() {
                    let id = req_id.trim().to_string();
                    if !id.is_empty() {
                        let _ = tx.send(HostCommand::ListPrinters { id });
                    }
                }
            } else if let Some(raw_json) = line.trim().strip_prefix("FELIX_OPEN_DRAWER=") {
                if let Some(tx) = command_tx.as_ref() {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw_json) {
                        if let Some(id) = parsed.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            let printer = parsed
                                .get("printer")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from);
                            let pin = parsed
                                .get("pin")
                                .and_then(|v| v.as_str())
                                .unwrap_or("both")
                                .to_string();
                            let _ = tx.send(HostCommand::OpenDrawer {
                                id: id.to_string(),
                                printer,
                                pin,
                            });
                        }
                    }
                }
            } else if let Some(raw_json) = line.trim().strip_prefix("FELIX_PRINT_RAW=") {
                if let Some(tx) = command_tx.as_ref() {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw_json) {
                        if let Some(id) = parsed.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            let printer = parsed
                                .get("printer")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from);
                            let data_base64 = parsed
                                .get("dataBase64")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let doc_name = parsed
                                .get("docName")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("Ticket POS")
                                .chars()
                                .take(80)
                                .collect();
                            let _ = tx.send(HostCommand::PrintRaw {
                                id: id.to_string(),
                                printer,
                                data_base64,
                                doc_name,
                            });
                        }
                    }
                }
            }
        }
        if !ready_sent {
            let detail = reported_error.unwrap_or_else(|| {
                let err = stderr_handle.join().unwrap_or_default();
                if err.is_empty() {
                    "El servicio local se cerró antes de quedar listo.".into()
                } else {
                    format!("El servicio local falló al iniciar: {err}")
                }
            });
            let _ = send.try_send(StartupEvent::Failed(detail));
        }
    });
    match receive.recv_timeout(Duration::from_secs(90)) {
        Ok(StartupEvent::Ready(url)) => Ok((server, url)),
        Ok(StartupEvent::Failed(detail)) => {
            server.stop();
            Err(detail)
        }
        Err(_) => {
            server.stop();
            Err("Tiempo de espera agotado (90 s) iniciando el servicio local del POS.".into())
        }
    }
}

#[cfg(windows)]
fn notify_shell_icon_change() {
    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(
            event_id: i32,
            flags: u32,
            item1: *const std::ffi::c_void,
            item2: *const std::ffi::c_void,
        );
    }
    const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
    const SHCNF_IDLIST: u32 = 0x0000;
    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, std::ptr::null(), std::ptr::null());
    }
}

#[cfg(not(windows))]
fn notify_shell_icon_change() {}

fn escpos_drawer_bytes(pin: &str) -> &'static [u8] {
    match pin {
        "pin2" => &[0x1B, 0x70, 0x00, 0x19, 0xFA],
        "pin5" => &[0x1B, 0x70, 0x01, 0x19, 0xFA],
        _ => &[0x1B, 0x70, 0x00, 0x19, 0xFA, 0x1B, 0x70, 0x01, 0x19, 0xFA],
    }
}

#[cfg(windows)]
fn wide_to_string(ptr: *const u16) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    unsafe {
        while *ptr.add(len) != 0 && len < 1024 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        let text = String::from_utf16_lossy(slice).trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

#[cfg(windows)]
fn windows_default_printer() -> Option<String> {
    #[link(name = "winspool")]
    extern "system" {
        fn GetDefaultPrinterW(buffer: *mut u16, size: *mut u32) -> i32;
    }
    let mut size: u32 = 0;
    unsafe {
        GetDefaultPrinterW(std::ptr::null_mut(), &mut size);
    }
    if size == 0 || size > 4096 {
        return None;
    }
    let mut buf = vec![0u16; size as usize];
    let ok = unsafe { GetDefaultPrinterW(buf.as_mut_ptr(), &mut size) };
    if ok == 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let name = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(windows)]
fn list_windows_printers() -> (Vec<String>, Option<String>) {
    #[repr(C)]
    struct PrinterInfo4W {
        printer_name: *mut u16,
        server_name: *mut u16,
        attributes: u32,
    }
    #[link(name = "winspool")]
    extern "system" {
        fn EnumPrintersW(
            flags: u32,
            name: *const u16,
            level: u32,
            buffer: *mut u8,
            buf_size: u32,
            needed: *mut u32,
            returned: *mut u32,
        ) -> i32;
    }
    const PRINTER_ENUM_LOCAL: u32 = 0x0000_0002;
    const PRINTER_ENUM_CONNECTIONS: u32 = 0x0000_0004;
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
    let default_printer = windows_default_printer();
    let mut needed: u32 = 0;
    let mut returned: u32 = 0;
    unsafe {
        EnumPrintersW(flags, std::ptr::null(), 4, std::ptr::null_mut(), 0, &mut needed, &mut returned);
    }
    let mut printers = Vec::new();
    if needed > 0 && needed <= 4 * 1024 * 1024 {
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            EnumPrintersW(
                flags,
                std::ptr::null(),
                4,
                buf.as_mut_ptr(),
                needed,
                &mut needed,
                &mut returned,
            )
        };
        if ok != 0 && returned > 0 {
            let entries = unsafe {
                std::slice::from_raw_parts(buf.as_ptr() as *const PrinterInfo4W, returned as usize)
            };
            for info in entries {
                if let Some(name) = wide_to_string(info.printer_name) {
                    if !printers.contains(&name) {
                        printers.push(name);
                    }
                }
            }
        }
    }
    if let Some(def) = default_printer.as_ref() {
        if !printers.contains(def) {
            printers.insert(0, def.clone());
        }
    }
    printers.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    (printers, default_printer)
}

#[cfg(windows)]
fn list_platform_printers() -> (Vec<String>, Option<String>) {
    list_windows_printers()
}

fn validate_cups_printer_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.len() > 260
        || name.starts_with('-')
        || name.chars().any(|ch| ch.is_control() || ch.is_whitespace() || ch == '/' || ch == '#')
    {
        return Err("El nombre de la impresora en macOS no es válido.".to_string());
    }
    Ok(name.to_string())
}

fn parse_cups_default_printer(output: &str) -> Option<String> {
    for line in output.lines() {
        let Some((_, rhs)) = line.split_once(':') else { continue };
        let candidate = rhs.trim();
        if let Ok(valid) = validate_cups_printer_name(candidate) {
            return Some(valid);
        }
    }
    None
}

fn parse_cups_printers(output: &str) -> Vec<String> {
    let mut printers = Vec::new();
    for line in output.lines() {
        let Some(token) = line.split_whitespace().next() else { continue };
        if token.contains(':') {
            continue;
        }
        if let Ok(name) = validate_cups_printer_name(token) {
            if !printers.contains(&name) {
                printers.push(name);
            }
        }
    }
    printers.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    printers
}

#[cfg(target_os = "macos")]
fn macos_default_printer() -> Option<String> {
    let output = Command::new("/usr/bin/lpstat")
        .arg("-d")
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_cups_default_printer(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(target_os = "macos")]
fn list_platform_printers() -> (Vec<String>, Option<String>) {
    let default_printer = macos_default_printer();
    let mut printers = Command::new("/usr/bin/lpstat")
        .arg("-a")
        .env("LC_ALL", "C")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| parse_cups_printers(&String::from_utf8_lossy(&out.stdout)))
        .unwrap_or_default();
    if let Some(def) = default_printer.as_ref() {
        if !printers.contains(def) {
            printers.push(def.clone());
            printers.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
        }
    }
    (printers, default_printer)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn list_platform_printers() -> (Vec<String>, Option<String>) {
    (Vec::new(), None)
}

const MAX_RAW_PRINT_BYTES: usize = 256 * 1024;

fn decode_base64(input: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() || clean.len() % 4 != 0 {
        return Err("Los datos de impresión RAW (Base64) no son válidos.".to_string());
    }
    let estimated = (clean.len() / 4) * 3;
    if estimated > max_bytes + 2 {
        return Err("El trabajo de impresión RAW supera el límite de 256 KB.".to_string());
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(estimated);
    for (idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = (idx + 1) * 4 == clean.len();
        let a = val(chunk[0]).ok_or_else(|| "Base64 inválido.".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Base64 inválido.".to_string())?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err("Relleno Base64 inválido.".to_string());
            }
            break;
        }
        let c = val(chunk[2]).ok_or_else(|| "Base64 inválido.".to_string())?;
        out.push((b << 4) | (c >> 2));
        if chunk[3] == b'=' {
            if !is_last {
                return Err("Relleno Base64 inválido.".to_string());
            }
            break;
        }
        let d = val(chunk[3]).ok_or_else(|| "Base64 inválido.".to_string())?;
        out.push((c << 6) | d);
    }
    if out.is_empty() || out.len() > max_bytes {
        return Err("El tamaño de los datos de impresión RAW no es válido.".to_string());
    }
    Ok(out)
}

#[cfg(windows)]
fn send_raw_printer_bytes(
    printer_name: Option<&str>,
    doc_title: &str,
    payload: &[u8],
) -> Result<String, String> {
    #[repr(C)]
    struct DocInfo1W {
        doc_name: *mut u16,
        output_file: *mut u16,
        datatype: *mut u16,
    }
    #[link(name = "winspool")]
    extern "system" {
        fn OpenPrinterW(
            printer_name: *const u16,
            printer_handle: *mut *mut std::ffi::c_void,
            defaults: *const std::ffi::c_void,
        ) -> i32;
        fn StartDocPrinterW(
            printer_handle: *mut std::ffi::c_void,
            level: u32,
            doc_info: *const DocInfo1W,
        ) -> u32;
        fn StartPagePrinter(printer_handle: *mut std::ffi::c_void) -> i32;
        fn WritePrinter(
            printer_handle: *mut std::ffi::c_void,
            buf: *const u8,
            buf_len: u32,
            written: *mut u32,
        ) -> i32;
        fn EndPagePrinter(printer_handle: *mut std::ffi::c_void) -> i32;
        fn EndDocPrinter(printer_handle: *mut std::ffi::c_void) -> i32;
        fn ClosePrinter(printer_handle: *mut std::ffi::c_void) -> i32;
    }
    if payload.is_empty() || payload.len() > MAX_RAW_PRINT_BYTES {
        return Err("El contenido RAW a imprimir está vacío o excede el límite permitido.".to_string());
    }
    let resolved = match printer_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => name.to_string(),
        None => windows_default_printer().ok_or_else(|| {
            "No hay impresora predeterminada en Windows. Selecciona tu impresora térmica en Configuración → Facturación.".to_string()
        })?,
    };
    let wide_printer: Vec<u16> = resolved.encode_utf16().chain(std::iter::once(0)).collect();
    let mut handle: *mut std::ffi::c_void = std::ptr::null_mut();
    let opened = unsafe { OpenPrinterW(wide_printer.as_ptr(), &mut handle, std::ptr::null()) };
    if opened == 0 || handle.is_null() {
        return Err(format!(
            "No se pudo conectar con la impresora «{resolved}». Verifica que esté encendida y seleccionada en Configuración."
        ));
    }
    let mut doc_name: Vec<u16> = doc_title.encode_utf16().chain(std::iter::once(0)).collect();
    let mut datatype: Vec<u16> = "RAW".encode_utf16().chain(std::iter::once(0)).collect();
    let doc_info = DocInfo1W {
        doc_name: doc_name.as_mut_ptr(),
        output_file: std::ptr::null_mut(),
        datatype: datatype.as_mut_ptr(),
    };
    let result = unsafe {
        let job_id = StartDocPrinterW(handle, 1, &doc_info);
        if job_id == 0 {
            Err(format!("La impresora «{resolved}» no aceptó la orden RAW."))
        } else {
            let page_ok = StartPagePrinter(handle) != 0;
            let mut written: u32 = 0;
            let write_ok = if page_ok {
                WritePrinter(handle, payload.as_ptr(), payload.len() as u32, &mut written) != 0
                    && written as usize == payload.len()
            } else {
                false
            };
            if page_ok {
                EndPagePrinter(handle);
            }
            EndDocPrinter(handle);
            if write_ok {
                Ok(resolved.clone())
            } else {
                Err(format!("No se pudo enviar el trabajo RAW a «{resolved}»."))
            }
        }
    };
    unsafe {
        ClosePrinter(handle);
    }
    result
}

#[cfg(target_os = "macos")]
fn send_raw_printer_bytes(
    printer_name: Option<&str>,
    doc_title: &str,
    payload: &[u8],
) -> Result<String, String> {
    if payload.is_empty() || payload.len() > MAX_RAW_PRINT_BYTES {
        return Err("El contenido RAW a imprimir está vacío o excede el límite permitido.".to_string());
    }
    let resolved_raw = match printer_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => name.to_string(),
        None => macos_default_printer().ok_or_else(|| {
            "No hay impresora predeterminada en macOS. Selecciona tu impresora térmica en Configuración → Facturación.".to_string()
        })?,
    };
    let resolved = validate_cups_printer_name(&resolved_raw)?;
    let safe_title = {
        let cleaned = sanitize_diagnostic(doc_title);
        let trimmed = cleaned.trim_start_matches('-').trim();
        if trimmed.is_empty() {
            "Ticket POS".to_string()
        } else {
            trimmed.chars().take(80).collect()
        }
    };
    let mut child = Command::new("/usr/bin/lp")
        .env("LC_ALL", "C")
        .args(["-d", &resolved, "-t", &safe_title, "-o", "raw"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            format!(
                "No se pudo iniciar el servicio de impresión de macOS (CUPS): {}.",
                sanitize_diagnostic(&err.to_string())
            )
        })?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(payload).map_err(|_| {
            format!("No se pudo enviar el trabajo RAW a «{resolved}».")
        })?;
    }
    let output = child.wait_with_output().map_err(|_| {
        format!("No se pudo confirmar la impresión RAW en «{resolved}».")
    })?;
    if output.status.success() {
        Ok(resolved)
    } else {
        let detail = sanitize_diagnostic(&String::from_utf8_lossy(&output.stderr));
        if detail.is_empty() {
            Err(format!(
                "No se pudo enviar el trabajo RAW a «{resolved}». Verifica que esté encendida y configurada en macOS."
            ))
        } else {
            Err(format!("La impresora «{resolved}» rechazó la orden RAW: {detail}"))
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn send_raw_printer_bytes(
    _printer_name: Option<&str>,
    _doc_title: &str,
    _payload: &[u8],
) -> Result<String, String> {
    Err("La impresión RAW y apertura física de gaveta solo están disponibles en Windows o macOS.".to_string())
}

fn open_cash_drawer_raw(printer_name: Option<&str>, pin: &str) -> Result<String, String> {
    send_raw_printer_bytes(printer_name, "Abrir Gaveta POS", escpos_drawer_bytes(pin))
}

fn print_raw_base64(printer_name: Option<&str>, data_base64: &str, doc_title: &str) -> Result<String, String> {
    let bytes = decode_base64(data_base64, MAX_RAW_PRINT_BYTES)?;
    send_raw_printer_bytes(printer_name, doc_title, &bytes)
}

fn emit_host_result(app: &tauri::AppHandle, payload: serde_json::Value) {
    if let Some(server) = app.try_state::<LocalServer>() {
        server.send_line(&format!("FELIX_HOST_RESULT={payload}"));
    }
}

fn record_version_change(data_dir: &Path, version: &str) -> bool {
    let marker = data_dir.join("last-version.txt");
    let previous = fs::read_to_string(&marker).ok();
    if previous.as_deref().map(str::trim) == Some(version) {
        return false;
    }
    let _ = fs::create_dir_all(data_dir);
    let _ = fs::write(&marker, version);
    true
}

fn refresh_shell_icons_if_version_changed(data_dir: &Path, version: &str) {
    if record_version_change(data_dir, version) {
        let exe = std::env::current_exe()
            .ok()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "desconocido".to_string());
        append_update_log(
            Some(data_dir),
            "APP_START",
            &format!("version_changed version={version} exe={exe}"),
        );
        notify_shell_icon_change();
    }
}

#[cfg(windows)]
fn message_box(title: &str, text: &str, flags: u32) -> i32 {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(window: *mut std::ffi::c_void, text: *const u16, caption: *const u16, flags: u32) -> i32;
    }
    let text: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let title: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), flags) }
}

#[cfg(target_os = "macos")]
fn macos_alert(title: &str, body: &str, critical: bool) {
    eprintln!("[{title}] {body}");
    let style = if critical { "critical" } else { "warning" };
    let script = format!(
        "on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as {style} buttons {{\"Aceptar\"}} default button 1\nend run"
    );
    let _ = Command::new("/usr/bin/osascript")
        .args(["-e", &script, "--", title, body])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn show_startup_error(detail: &str, log_path: Option<&Path>) {
    #[cfg(windows)]
    {
        let clean = sanitize_diagnostic(detail);
        let mut body = format!("No se pudo abrir {APP_WINDOW_TITLE}.");
        if !clean.is_empty() {
            body.push_str("\n\nDetalle:\n");
            body.push_str(&clean);
        }
        if let Some(path) = log_path {
            body.push_str("\n\nRegistro de diagnóstico:\n");
            body.push_str(&path.display().to_string());
        }
        body.push_str("\n\nComprueba que no esté abierto, que WebView2 esté instalado y que la carpeta de datos permita escribir.");
        message_box(APP_WINDOW_TITLE, &body, 0x10);
    }
    #[cfg(target_os = "macos")]
    {
        let clean = sanitize_diagnostic(detail);
        let mut body = format!("No se pudo abrir {APP_WINDOW_TITLE}.");
        if !clean.is_empty() {
            body.push_str("\n\nDetalle:\n");
            body.push_str(&clean);
        }
        if let Some(path) = log_path {
            body.push_str("\n\nRegistro de diagnóstico:\n");
            body.push_str(&path.display().to_string());
        }
        body.push_str("\n\nComprueba que la aplicación no esté ya abierta y que la carpeta de datos de macOS permita escribir.");
        macos_alert(APP_WINDOW_TITLE, &body, true);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        eprintln!("[{APP_WINDOW_TITLE}] {detail} ({log_path:?})");
    }
}

fn show_update_error(detail: &str) {
    #[cfg(windows)]
    {
        message_box(APP_WINDOW_TITLE, detail, 0x30);
    }
    #[cfg(target_os = "macos")]
    {
        macos_alert(APP_WINDOW_TITLE, detail, false);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        eprintln!("[{APP_WINDOW_TITLE}] {detail}");
    }
}

fn format_update_event(state: &str, version: &str, error: Option<&str>) -> String {
    let payload = serde_json::json!({
        "state": state,
        "version": version,
        "error": error,
    });
    format!("FELIX_UPDATE={payload}")
}

fn emit_update_event(app: &tauri::AppHandle, state: &str, version: &str, error: Option<&str>) {
    if let Some(server) = app.try_state::<LocalServer>() {
        server.send_line(&format_update_event(state, version, error));
    }
}

async fn check_for_update(app: tauri::AppHandle, manual: bool) {
    let Some(controller) = app.try_state::<UpdateController>() else { return; };
    if controller.busy.load(Ordering::SeqCst) {
        return;
    }
    if controller
        .checking
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let current_version = app.package_info().version.to_string();
    let prev_version = controller
        .pending
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|u| u.version.clone()));
    if manual && prev_version.is_none() {
        emit_update_event(&app, "checking", &current_version, None);
    }
    let outcome = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(err) => Err(err),
    };
    controller.checking.store(false, Ordering::SeqCst);
    match outcome {
        Ok(Some(update)) => {
            let version = update.version.clone();
            if let Ok(mut pending) = controller.pending.lock() {
                *pending = Some(update);
            }
            if manual || prev_version.as_deref() != Some(version.as_str()) {
                let data_dir = default_data_dir();
                append_update_log(
                    data_dir.as_deref(),
                    "UPDATER_CHECK",
                    &format!("available current={current_version} target={version} manual={manual}"),
                );
                emit_update_event(&app, "available", &version, None);
            }
        }
        Ok(None) => {
            if let Ok(mut pending) = controller.pending.lock() {
                *pending = None;
            }
            if manual {
                emit_update_event(&app, "up_to_date", &current_version, None);
            }
        }
        Err(err) => {
            if manual {
                let data_dir = default_data_dir();
                append_update_log(
                    data_dir.as_deref(),
                    "UPDATER_CHECK",
                    &format!("error current={current_version} detail={err}"),
                );
                if let Some(ver) = prev_version {
                    emit_update_event(&app, "available", &ver, None);
                } else {
                    emit_update_event(
                        &app,
                        "check_error",
                        &current_version,
                        Some("No se pudo buscar actualizaciones. Revisa tu conexión e inténtalo de nuevo."),
                    );
                }
            }
        }
    }
}

async fn apply_pending_update(app: tauri::AppHandle) {
    let Some(controller) = app.try_state::<UpdateController>() else { return; };
    if controller
        .busy
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let current_version = app.package_info().version.to_string();
    let data_dir = default_data_dir();
    let update = {
        let taken = controller.pending.lock().ok().and_then(|mut guard| guard.take());
        if let Some(found) = taken {
            found
        } else {
            let checked = match app.updater() {
                Ok(updater) => updater.check().await.ok().flatten(),
                Err(_) => None,
            };
            match checked {
                Some(found) => found,
                None => {
                    append_update_log(
                        data_dir.as_deref(),
                        "UPDATER_APPLY",
                        &format!("verify_failed current={current_version}"),
                    );
                    controller.busy.store(false, Ordering::SeqCst);
                    emit_update_event(
                        &app,
                        "error",
                        "",
                        Some("No se pudo verificar la actualización. Revisa tu conexión e inténtalo de nuevo."),
                    );
                    return;
                }
            }
        }
    };
    let version = update.version.clone();
    append_update_log(
        data_dir.as_deref(),
        "UPDATER_APPLY",
        &format!("start current={current_version} target={version}"),
    );
    emit_update_event(&app, "downloading", &version, None);
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => {
            append_update_log(
                data_dir.as_deref(),
                "UPDATER_DOWNLOAD",
                &format!("ok target={version} bytes={}", bytes.len()),
            );
            bytes
        }
        Err(err) => {
            append_update_log(
                data_dir.as_deref(),
                "UPDATER_DOWNLOAD",
                &format!("error target={version} detail={err}"),
            );
            if let Ok(mut pending) = controller.pending.lock() {
                *pending = Some(update);
            }
            controller.busy.store(false, Ordering::SeqCst);
            emit_update_event(
                &app,
                "error",
                &version,
                Some("No se pudo descargar la actualización automática. Puedes seguir trabajando y reintentar."),
            );
            return;
        }
    };
    emit_update_event(&app, "installing", &version, None);
    std::thread::sleep(Duration::from_millis(150));
    // Cerrar el servidor local Node/SQLite antes de que NSIS reemplace app/ y runtime/node.exe.
    append_update_log(
        data_dir.as_deref(),
        "UPDATER_STOP_SERVER",
        &format!("stopping target={version}"),
    );
    if let Some(server) = app.try_state::<LocalServer>() {
        server.stop();
    }
    #[cfg(windows)]
    const INSTALL_STAGE_LABEL: &str = "launching_nsis";
    #[cfg(target_os = "macos")]
    const INSTALL_STAGE_LABEL: &str = "installing_macos_bundle";
    #[cfg(not(any(windows, target_os = "macos")))]
    const INSTALL_STAGE_LABEL: &str = "installing_bundle";
    append_update_log(
        data_dir.as_deref(),
        "UPDATER_INSTALL",
        &format!("{INSTALL_STAGE_LABEL} target={version}"),
    );
    if let Err(err) = update.install(bytes) {
        append_update_log(
            data_dir.as_deref(),
            "UPDATER_INSTALL",
            &format!("error target={version} detail={err}"),
        );
        // Intentar recuperar el servidor local en el mismo puerto guardado para no dejar la ventana muerta.
        let sender = controller.sender.clone();
        let restarted = (|| -> Result<(), String> {
            let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
            let dir = default_data_dir().ok_or_else(|| "Falta la carpeta local de datos del usuario.".to_string())?;
            let (next_server, _) = start_server_with_commands(&resources, &dir, Some(sender))?;
            if let Some(server) = app.try_state::<LocalServer>() {
                server.replace(next_server);
            }
            Ok(())
        })();
        append_update_log(
            data_dir.as_deref(),
            "UPDATER_RECOVERY",
            &format!("target={version} local_server_restarted={}", restarted.is_ok()),
        );
        controller.busy.store(false, Ordering::SeqCst);
        if restarted.is_ok() {
            #[cfg(target_os = "macos")]
            let running_from_dmg = std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().starts_with("/Volumes/"))
                .unwrap_or(false);
            #[cfg(not(target_os = "macos"))]
            let running_from_dmg = false;
            let message = if running_from_dmg {
                "Mueve la aplicación a la carpeta Aplicaciones (/Applications) para instalar actualizaciones automáticas."
            } else {
                "No se pudo completar la instalación. El servicio local se reinició y puedes seguir trabajando."
            };
            emit_update_event(
                &app,
                "error",
                &version,
                Some(message),
            );
        } else {
            show_update_error(&format!(
                "No se pudo completar la instalación de la actualización ni reiniciar el servicio local. Cierra y vuelve a abrir {APP_WINDOW_TITLE} para continuar.",
            ));
            app.exit(1);
        }
        return;
    }
    app.restart();
}

fn main() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let data_dir = default_data_dir();
            let configured: Result<(), Box<dyn std::error::Error>> = (|| {
                let resources = app.path().resource_dir()?;
                #[cfg(windows)]
                let missing_dir_msg = "Falta la carpeta local del usuario (LOCALAPPDATA).";
                #[cfg(not(windows))]
                let missing_dir_msg = "Falta la carpeta local de datos del usuario (HOME / Application Support).";
                let dir = data_dir.as_deref().ok_or(missing_dir_msg)?;
                let (cmd_tx, cmd_rx) = mpsc::channel::<HostCommand>();
                let (server, url) = start_server_with_commands(&resources, dir, Some(cmd_tx.clone()))?;
                app.manage(server);
                app.manage(UpdateController {
                    pending: Mutex::new(None),
                    busy: AtomicBool::new(false),
                    checking: AtomicBool::new(false),
                    sender: cmd_tx,
                });
                let origin = url.origin();
                let current_version = app.package_info().version.to_string();
                refresh_shell_icons_if_version_changed(dir, &current_version);
                #[allow(unused_mut)]
                let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                    .title(APP_WINDOW_TITLE)
                    .inner_size(1200.0, 850.0)
                    .min_inner_size(760.0, 600.0)
                    .maximized(true)
                    .prevent_overflow()
                    .resizable(true)
                    .on_navigation(move |next| next.origin() == origin)
                    .on_new_window(|_, _| NewWindowResponse::Deny);
                #[cfg(not(target_os = "macos"))]
                if let Some(icon) = app.default_window_icon().cloned() {
                    builder = builder.icon(icon)?;
                }
                #[cfg(windows)]
                let window_err_label = "WebView2";
                #[cfg(target_os = "macos")]
                let window_err_label = "WebView de macOS";
                #[cfg(not(any(windows, target_os = "macos")))]
                let window_err_label = "WebView";
                let window = builder
                    .build()
                    .map_err(|err| format!("No se pudo abrir la ventana del POS ({window_err_label}): {err}"))?;
                let _ = window.maximize();
                let command_handle = app.handle().clone();
                std::thread::spawn(move || {
                    for cmd in cmd_rx {
                        let handle = command_handle.clone();
                        match cmd {
                            HostCommand::ApplyUpdate => {
                                tauri::async_runtime::spawn(apply_pending_update(handle));
                            }
                            HostCommand::CheckUpdate { manual } => {
                                tauri::async_runtime::spawn(check_for_update(handle, manual));
                            }
                            HostCommand::ListPrinters { id } => {
                                std::thread::spawn(move || {
                                    let (printers, default_printer) = list_platform_printers();
                                    emit_host_result(
                                        &handle,
                                        serde_json::json!({
                                            "id": id,
                                            "ok": true,
                                            "printers": printers,
                                            "defaultPrinter": default_printer,
                                        }),
                                    );
                                });
                            }
                            HostCommand::OpenDrawer { id, printer, pin } => {
                                std::thread::spawn(move || {
                                    let payload = match open_cash_drawer_raw(printer.as_deref(), &pin) {
                                        Ok(used) => serde_json::json!({ "id": id, "ok": true, "printer": used }),
                                        Err(msg) => serde_json::json!({ "id": id, "ok": false, "error": msg }),
                                    };
                                    emit_host_result(&handle, payload);
                                });
                            }
                            HostCommand::PrintRaw { id, printer, data_base64, doc_name } => {
                                std::thread::spawn(move || {
                                    let payload = match print_raw_base64(printer.as_deref(), &data_base64, &doc_name) {
                                        Ok(used) => serde_json::json!({ "id": id, "ok": true, "printer": used }),
                                        Err(msg) => serde_json::json!({ "id": id, "ok": false, "error": msg }),
                                    };
                                    emit_host_result(&handle, payload);
                                });
                            }
                        }
                    }
                });
                let update_handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(4));
                    loop {
                        tauri::async_runtime::block_on(check_for_update(update_handle.clone(), false));
                        std::thread::sleep(Duration::from_secs(300));
                    }
                });
                Ok(())
            })();
            if let Err(err) = configured {
                let detail = err.to_string();
                let log_path = record_native_startup_error(data_dir.as_deref(), &detail);
                show_startup_error(&detail, log_path.as_deref());
                app.handle().exit(1);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    match result {
        Ok(app) => app.run(|handle, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                if let Some(server) = handle.try_state::<LocalServer>() {
                    server.stop();
                }
            }
        }),
        Err(err) => {
            #[cfg(windows)]
            let detail = format!("No se pudo inicializar la aplicación Windows: {err}");
            #[cfg(target_os = "macos")]
            let detail = format!("No se pudo inicializar la aplicación macOS: {err}");
            #[cfg(not(any(windows, target_os = "macos")))]
            let detail = format!("No se pudo inicializar la aplicación de escritorio: {err}");
            let data_dir = default_data_dir();
            let log_path = record_native_startup_error(data_dir.as_deref(), &detail);
            show_startup_error(&detail, log_path.as_deref());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        append_update_log, decode_base64, error_message, escpos_drawer_bytes, format_update_event,
        format_utc_timestamp, parse_cups_default_printer, parse_cups_printers, ready_url,
        record_version_change, start_server, validate_cups_printer_name, UPDATE_LOG_KEEP_BYTES,
        UPDATE_LOG_MAX_BYTES,
    };

    #[test]
    fn formats_utc_timestamps_accurately() {
        assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
        // 2024-02-29T23:59:59Z (leap day)
        assert_eq!(format_utc_timestamp(1_709_251_199), "2024-02-29T23:59:59Z");
        // 2026-11-30T14:18:23Z
        assert_eq!(format_utc_timestamp(1_796_048_303), "2026-11-30T14:18:23Z");
    }

    #[test]
    fn appends_and_rotates_update_log_safely() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("felix-upd-log-{}-{unique}", std::process::id()));
        append_update_log(Some(&dir), "UPDATER_APPLY", "start\ncon\tcontrol");
        let log_path = dir.join("update.log");
        let first = std::fs::read_to_string(&log_path).unwrap();
        assert!(first.contains("[UPDATER_APPLY] start con control\r\n"));

        // Seed oversized log including a non-UTF-8 Windows-1252 byte (simulating NSIS FileWrite).
        let mut oversized = vec![b'a'; UPDATE_LOG_MAX_BYTES + 2048];
        oversized[10] = 0xE9; // 'é' in Windows-1252
        for chunk in oversized.chunks_mut(128) {
            if let Some(last) = chunk.last_mut() {
                *last = b'\n';
            }
        }
        std::fs::write(&log_path, &oversized).unwrap();

        append_update_log(Some(&dir), "UPDATER_INSTALL", "launching_nsis target=1.2.44");
        let rotated = std::fs::read(&log_path).unwrap();
        assert!(rotated.len() <= UPDATE_LOG_KEEP_BYTES + 512);
        let tail = String::from_utf8_lossy(&rotated);
        assert!(tail.contains("[UPDATER_INSTALL] launching_nsis target=1.2.44\r\n"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builds_standard_escpos_cash_drawer_kick_sequences() {
        assert_eq!(escpos_drawer_bytes("pin2"), &[0x1B, 0x70, 0x00, 0x19, 0xFA]);
        assert_eq!(escpos_drawer_bytes("pin5"), &[0x1B, 0x70, 0x01, 0x19, 0xFA]);
        assert_eq!(
            escpos_drawer_bytes("both"),
            &[0x1B, 0x70, 0x00, 0x19, 0xFA, 0x1B, 0x70, 0x01, 0x19, 0xFA]
        );
    }

    #[test]
    fn records_version_change_only_once_per_version() {
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("felix-ver-test-{}-{unique}", std::process::id()));
        assert_eq!(record_version_change(&dir, "1.2.15"), true);
        assert_eq!(record_version_change(&dir, "1.2.15"), false);
        assert_eq!(record_version_change(&dir, "1.2.16"), true);
        assert_eq!(record_version_change(&dir, "1.2.16"), false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn bundled_server_starts_from_a_canonical_windows_resource_path() {
        let resources = std::fs::canonicalize(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist/windows-payload"),
        ).unwrap();
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let data = std::env::temp_dir().join(format!("felix-native-start-{}-{unique}", std::process::id()));
        let outcome = start_server(&resources, &data);
        if let Ok((server, _)) = &outcome {
            let second_started = std::time::Instant::now();
            let duplicate = start_server(&resources, &data);
            let elapsed = second_started.elapsed();
            assert!(duplicate.is_err(), "a second instance on the same data dir must fail");
            let message = duplicate.err().unwrap();
            assert!(
                message.contains("acceso exclusivo") || message.contains("ya está abierto"),
                "expected clear diagnostic message, got: {message}"
            );
            assert!(elapsed.as_secs() < 20, "duplicate startup must fail fast, took {:?}", elapsed);
            server.stop();
        }
        if data.exists() {
            let actual = std::fs::canonicalize(&data).unwrap();
            let temporary = std::fs::canonicalize(std::env::temp_dir()).unwrap();
            assert_eq!(actual.parent(), Some(temporary.as_path()));
            std::fs::remove_dir_all(actual).unwrap();
        }
        assert!(outcome.is_ok(), "packaged Node failed to start: {:?}", outcome.err());
    }

    #[test]
    fn accepts_only_the_local_hosts_readiness_message() {
        assert!(ready_url("FELIX_READY=http://127.0.0.1:43123").is_some());
        for value in ["http://127.0.0.1:43123", "FELIX_READY=https://example.com", "FELIX_READY=http://127.0.0.1:43123/otra",
            "FELIX_READY=http://user@127.0.0.1:43123", "FELIX_READY=http://127.0.0.1:43123/?token=privado",
            "FELIX_READY=http://localhost:43123", "FELIX_READY=file:///C:/data"] {
            assert!(ready_url(value).is_none(), "{value}");
        }
    }

    #[test]
    fn parses_sanitized_startup_error_lines() {
        assert_eq!(
            error_message("FELIX_ERROR=Error en carga de datos locales: columna faltante"),
            Some("Error en carga de datos locales: columna faltante".into())
        );
        assert_eq!(error_message("FELIX_ERROR=   "), None);
        assert_eq!(error_message("otro mensaje"), None);
    }

    #[test]
    fn formats_single_line_json_update_events() {
        let line = format_update_event("available", "1.2.9", None);
        assert!(line.starts_with("FELIX_UPDATE="));
        assert!(!line.contains('\n'));
        let parsed: serde_json::Value = serde_json::from_str(line.strip_prefix("FELIX_UPDATE=").unwrap()).unwrap();
        assert_eq!(parsed["state"], "available");
        assert_eq!(parsed["version"], "1.2.9");
        assert!(parsed["error"].is_null());

        let err_line = format_update_event("error", "1.2.9", Some("Fallo de red\nreintenta"));
        assert!(!err_line.contains('\n'));
        let err_parsed: serde_json::Value = serde_json::from_str(err_line.strip_prefix("FELIX_UPDATE=").unwrap()).unwrap();
        assert_eq!(err_parsed["state"], "error");
        assert_eq!(err_parsed["error"], "Fallo de red\nreintenta");
    }

    #[test]
    fn decodes_valid_base64_and_rejects_malformed_or_oversized_payloads() {
        assert_eq!(decode_base64("G3AAGfo=", 64).unwrap(), vec![0x1B, 0x70, 0x00, 0x19, 0xFA]);
        assert_eq!(decode_base64("G3AAGfobcAEZ+g==", 64).unwrap(), escpos_drawer_bytes("both"));
        assert_eq!(decode_base64("SG9sYQ==", 64).unwrap(), b"Hola");
        assert!(decode_base64("", 64).is_err());
        assert!(decode_base64("abc", 64).is_err());
        assert!(decode_base64("!!!!", 64).is_err());
        assert!(decode_base64("SG9sYQ==", 2).is_err());
    }

    #[test]
    fn parses_cups_printers_and_default_printer_across_locales() {
        assert_eq!(
            parse_cups_default_printer("system default destination: EPSON_TM_T20III\n"),
            Some("EPSON_TM_T20III".into())
        );
        assert_eq!(
            parse_cups_default_printer("destino por omisión del sistema: EPSON_L3150_Series\n"),
            Some("EPSON_L3150_Series".into())
        );
        assert_eq!(parse_cups_default_printer("no system default destination\n"), None);
        assert_eq!(
            parse_cups_default_printer("no hay ningún destino por omisión del sistema\n"),
            None
        );

        let spanish = "Caysn_Thermal_Printer_3 acepta peticiones desde Fri Mar 28 16:01:09 2025\nEPSON_L3150_Series acepta peticiones desde Mon Jul 13 14:42:22 2026\n";
        let english = "EPSON_L3150_Series accepting requests since Mon Jul 13 14:42:22 2026\nCaysn_Thermal_Printer_3 not accepting requests since Fri Mar 28 16:01:09 2025\n";
        assert_eq!(
            parse_cups_printers(spanish),
            vec!["Caysn_Thermal_Printer_3".to_string(), "EPSON_L3150_Series".to_string()]
        );
        assert_eq!(
            parse_cups_printers(english),
            vec!["Caysn_Thermal_Printer_3".to_string(), "EPSON_L3150_Series".to_string()]
        );
    }

    #[test]
    fn validates_cups_printer_names_against_option_injection() {
        assert_eq!(validate_cups_printer_name("Caysn_Thermal_Printer_3").unwrap(), "Caysn_Thermal_Printer_3");
        assert!(validate_cups_printer_name("").is_err());
        assert!(validate_cups_printer_name("-o").is_err());
        assert!(validate_cups_printer_name("-dEvil").is_err());
        assert!(validate_cups_printer_name("bad name").is_err());
        assert!(validate_cups_printer_name("bad/name").is_err());
        assert!(validate_cups_printer_name("bad\nname").is_err());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn bundled_server_starts_from_a_macos_resource_path_when_prepared() {
        let payload_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist/macos-payload");
        if !payload_dir.join("runtime/node").is_file() {
            return;
        }
        let resources = std::fs::canonicalize(payload_dir).unwrap();
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let data = std::env::temp_dir().join(format!("felix-macos-start-{}-{unique}", std::process::id()));
        let outcome = start_server(&resources, &data);
        if let Ok((server, _)) = &outcome {
            let second_started = std::time::Instant::now();
            let duplicate = start_server(&resources, &data);
            let elapsed = second_started.elapsed();
            assert!(duplicate.is_err(), "a second instance on the same data dir must fail");
            let message = duplicate.err().unwrap();
            assert!(
                message.contains("acceso exclusivo") || message.contains("ya está abierto"),
                "expected clear diagnostic message, got: {message}"
            );
            assert!(elapsed.as_secs() < 20, "duplicate startup must fail fast, took {:?}", elapsed);
            server.stop();
        }
        if data.exists() {
            let actual = std::fs::canonicalize(&data).unwrap();
            let temporary = std::fs::canonicalize(std::env::temp_dir()).unwrap();
            assert_eq!(actual.parent(), Some(temporary.as_path()));
            std::fs::remove_dir_all(actual).unwrap();
        }
        assert!(outcome.is_ok(), "packaged Node failed to start on macOS: {:?}", outcome.err());
    }
}
