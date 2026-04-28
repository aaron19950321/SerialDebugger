mod log_store;
mod mcp_server;
mod probe_debug;

use log_store::{LogFilter, LogSnapshot, LogStore};
use mcp_server::{McpServerState, McpStatus, StartMcpServerRequest};
use probe_debug::{
    DebugProbeInfo, ProbeConfig, ProbeDownloadRequest, ProbeEraseAllRequest,
    ProbeEraseRangeRequest, ProbeOperationResult, ProbeState,
};
use serde::{Deserialize, Serialize};
use serialport::{DataBits, FlowControl, Parity, SerialPort, StopBits};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SerialData {
    pub direction: String,
    pub hex: String,
    pub ascii: String,
    pub timestamp: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PortInfo {
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SerialConfig {
    pub data_bits: u32,
    pub parity: String,
    pub stop_bits: u32,
}

fn format_bytes(data: &[u8]) -> (String, String) {
    let hex: String = data
        .iter()
        .map(|b| format!("{:02X}", b))
        .collect::<Vec<_>>()
        .join(" ");
    let ascii: String = data
        .iter()
        .map(|&b| {
            if b >= 0x20 && b <= 0x7E {
                (b as char).to_string()
            } else {
                "·".to_string()
            }
        })
        .collect();
    (hex, ascii)
}

pub(crate) fn get_timestamp() -> String {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap();
    let secs = now.as_secs();
    let ms = now.subsec_millis();
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    format!("{:02}:{:02}:{:02}.{:03}", h, m, s, ms)
}

#[tauri::command]
fn list_ports() -> Result<Vec<PortInfo>, String> {
    let ports = serialport::available_ports().map_err(|e| e.to_string())?;
    Ok(ports.into_iter().map(|p| PortInfo { name: p.port_name }).collect())
}

#[derive(Clone, Default)]
pub struct SerialPortState {
    port: Arc<Mutex<Option<Box<dyn SerialPort>>>>,
    history: Arc<Mutex<VecDeque<String>>>,
}

#[tauri::command]
fn open_port(
    app: AppHandle,
    state: State<SerialPortState>,
    port_name: String,
    baud_rate: u32,
    config: SerialConfig,
) -> Result<(), String> {
    log::info!("Opening port: {} at {} {:?}", port_name, baud_rate, config);

    {
        let port_lock = state.port.lock().unwrap();
        if port_lock.is_some() {
            return Err("Port already open".to_string());
        }
    }

    let data_bits = match config.data_bits {
        5 => DataBits::Five,
        6 => DataBits::Six,
        7 => DataBits::Seven,
        _ => DataBits::Eight,
    };

    let parity = match config.parity.to_lowercase().as_str() {
        "odd" => Parity::Odd,
        "even" => Parity::Even,
        _ => Parity::None,
    };

    let stop_bits = match config.stop_bits {
        2 => StopBits::Two,
        _ => StopBits::One,
    };

    let port = serialport::new(&port_name, baud_rate)
        .data_bits(data_bits)
        .parity(parity)
        .stop_bits(stop_bits)
        .flow_control(FlowControl::None)
        .timeout(std::time::Duration::from_millis(100))
        .open()
        .map_err(|e| format!("Failed to open {}: {}", port_name, e))?;

    {
        let mut port_lock = state.port.lock().unwrap();
        *port_lock = Some(port);
    }

    let app_handle = app.clone();
    std::thread::spawn(move || {
        log::info!("RX thread started");
        loop {
            let port_clone = {
                let s = app_handle.state::<SerialPortState>();
                let port_lock = s.port.lock().unwrap();
                match &*port_lock {
                    Some(p) => p.try_clone(),
                    None => {
                        log::info!("Port closed, RX thread exiting");
                        return;
                    }
                }
            };

            let mut port = match port_clone {
                Ok(p) => p,
                Err(e) => {
                    log::error!("Failed to clone port: {}", e);
                    break;
                }
            };

            let mut buf = [0u8; 1024];
            match port.read(&mut buf) {
                Ok(0) => {
                    continue;
                }
                Ok(n) => {
                    let data = &buf[..n];
                    let (hex, ascii) = format_bytes(data);
                    let serial_data = SerialData {
                        direction: "rx".to_string(),
                        hex,
                        ascii,
                        timestamp: get_timestamp(),
                    };
                    log::info!("RX {} bytes", n);
                    let logs = app_handle.state::<LogStore>();
                    logs.push(serial_data.clone());
                    let _ = app_handle.emit("serial:data", serial_data);
                }
                Err(e) => {
                    let kind = std::io::Error::kind(&e);
                    if kind == std::io::ErrorKind::WouldBlock
                        || kind == std::io::ErrorKind::TimedOut
                    {
                        continue;
                    }
                    log::error!("RX read error: {} ({:?})", e, kind);
                    break;
                }
            }
        }
        log::info!("RX thread ended");
        let _ = app_handle.emit("serial:closed", ());
    });

    Ok(())
}

#[tauri::command]
fn close_port(state: State<SerialPortState>) -> Result<(), String> {
    let mut port_lock = state.port.lock().unwrap();
    *port_lock = None;
    log::info!("Port closed");
    Ok(())
}

#[tauri::command]
fn send_data(
    app: AppHandle,
    state: State<SerialPortState>,
    logs: State<LogStore>,
    data: String,
    is_hex: bool,
    crlf: String,
) -> Result<(), String> {
    send_serial_data(&app, &state, &logs, data, is_hex, crlf)
}

pub(crate) fn send_serial_data(
    app: &AppHandle,
    state: &SerialPortState,
    logs: &LogStore,
    data: String,
    is_hex: bool,
    crlf: String,
) -> Result<(), String> {
    let mut port_lock = state.port.lock().unwrap();
    let port = port_lock.as_mut().ok_or("Port not open")?;

    let bytes = if is_hex {
        parse_hex_string(&data)?
    } else {
        data.clone().into_bytes()
    };

    let final_bytes: Vec<u8> = match crlf.as_str() {
        "cr" => {
            let mut v = bytes;
            v.push(0x0D);
            v
        }
        "lf" => {
            let mut v = bytes;
            v.push(0x0A);
            v
        }
        "crlf" => {
            let mut v = bytes;
            v.push(0x0D);
            v.push(0x0A);
            v
        }
        _ => bytes,
    };

    port.write(&final_bytes).map_err(|e| e.to_string())?;
    port.flush().map_err(|e| e.to_string())?;

    drop(port_lock);

    let (hex, ascii) = format_bytes(&final_bytes);
    let serial_data = SerialData {
        direction: "tx".to_string(),
        hex,
        ascii,
        timestamp: get_timestamp(),
    };
    logs.push(serial_data.clone());
    let _ = app.emit("serial:data", serial_data);
    log::info!("TX {} bytes", final_bytes.len());

    {
        let mut hist = state.history.lock().unwrap();
        let entry = if is_hex {
            format!("hex:{}", data)
        } else {
            format!("asc:{}", data)
        };
        hist.retain(|h| h != &entry);
        hist.push_front(entry);
        while hist.len() > 20 {
            hist.pop_back();
        }
    }

    Ok(())
}

#[tauri::command]
fn get_history(state: State<SerialPortState>) -> Vec<String> {
    let hist = state.history.lock().unwrap();
    hist.iter().cloned().collect()
}

#[tauri::command]
fn get_serial_logs(logs: State<LogStore>) -> LogSnapshot {
    logs.snapshot(LogFilter::default())
}

#[tauri::command]
fn get_filtered_serial_logs(logs: State<LogStore>, filter: LogFilter) -> LogSnapshot {
    logs.snapshot(filter)
}

#[tauri::command]
fn clear_serial_logs(logs: State<LogStore>) -> Result<(), String> {
    logs.clear();
    Ok(())
}

#[tauri::command]
fn list_debug_probes() -> Result<Vec<DebugProbeInfo>, String> {
    probe_debug::list_debug_probes()
}

#[tauri::command]
fn probe_connect(
    app: AppHandle,
    state: State<ProbeState>,
    config: ProbeConfig,
) -> ProbeOperationResult {
    probe_debug::probe_connect(&app, &state, config)
}

#[tauri::command]
fn probe_download(
    app: AppHandle,
    state: State<ProbeState>,
    request: ProbeDownloadRequest,
) -> ProbeOperationResult {
    probe_debug::probe_download(&app, &state, request)
}

#[tauri::command]
fn probe_reset(
    app: AppHandle,
    state: State<ProbeState>,
    config: ProbeConfig,
) -> ProbeOperationResult {
    probe_debug::probe_reset(&app, &state, config)
}

#[tauri::command]
fn probe_erase_range(
    app: AppHandle,
    state: State<ProbeState>,
    request: ProbeEraseRangeRequest,
) -> ProbeOperationResult {
    probe_debug::probe_erase_range(&app, &state, request)
}

#[tauri::command]
fn probe_erase_all(
    app: AppHandle,
    state: State<ProbeState>,
    request: ProbeEraseAllRequest,
) -> ProbeOperationResult {
    probe_debug::probe_erase_all(&app, &state, request)
}

#[tauri::command]
async fn start_mcp_server(
    app: AppHandle,
    serial_state: State<'_, SerialPortState>,
    logs: State<'_, LogStore>,
    probe_state: State<'_, ProbeState>,
    mcp_state: State<'_, McpServerState>,
    request: StartMcpServerRequest,
) -> Result<McpStatus, String> {
    mcp_server::start_mcp_server(
        app,
        serial_state.inner().clone(),
        logs.inner().clone(),
        probe_state.inner().clone(),
        mcp_state.inner(),
        request,
    )
    .await
}

#[tauri::command]
fn stop_mcp_server(state: State<McpServerState>) -> McpStatus {
    state.stop()
}

#[tauri::command]
fn get_mcp_status(state: State<McpServerState>) -> McpStatus {
    state.status()
}

fn parse_hex_string(s: &str) -> Result<Vec<u8>, String> {
    let cleaned = s
        .replace("0x", "")
        .replace("0X", "")
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, ',' | ';' | ':' | '_' | '-'))
        .collect::<String>();

    if cleaned.is_empty() {
        return Err("Hex string is empty".to_string());
    }

    if !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Hex string contains invalid characters".to_string());
    }

    if cleaned.len() % 2 != 0 {
        return Err("Hex string must have even length".to_string());
    }

    (0..cleaned.len())
        .step_by(2)
        .map(|i| {
            u8::from_str_radix(&cleaned[i..i + 2], 16)
                .map_err(|_| format!("Invalid hex at position {}", i))
        })
        .collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            app.manage(SerialPortState::default());
            app.manage(LogStore::default());
            app.manage(ProbeState::default());
            app.manage(McpServerState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_ports,
            open_port,
            close_port,
            send_data,
            get_history,
            get_serial_logs,
            get_filtered_serial_logs,
            clear_serial_logs,
            list_debug_probes,
            probe_connect,
            probe_download,
            probe_reset,
            probe_erase_range,
            probe_erase_all,
            start_mcp_server,
            stop_mcp_server,
            get_mcp_status,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
