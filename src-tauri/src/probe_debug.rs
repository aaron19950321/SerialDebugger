use probe_rs::{
    flashing::{
        BinOptions, DownloadOptions, ElfOptions, FlashProgress, Format, download_file_with_options,
        erase, erase_all,
    },
    probe::{DebugProbeInfo as ProbeRsInfo, WireProtocol, list::Lister},
    Permissions, Session,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Default, Clone)]
pub struct ProbeState {
    operation_lock: Arc<Mutex<()>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DebugProbeInfo {
    pub key: String,
    pub index: usize,
    pub identifier: String,
    pub probe_type: String,
    pub vendor_id: String,
    pub product_id: String,
    pub serial_number: Option<String>,
    pub interface: Option<u8>,
    pub is_hid_interface: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ProbeConfig {
    pub chip: String,
    pub probe_selector: Option<String>,
    pub protocol: Option<String>,
    pub speed_khz: Option<u32>,
    pub connect_under_reset: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProbeDownloadRequest {
    #[serde(flatten)]
    pub config: ProbeConfig,
    pub firmware_path: String,
    pub format: String,
    pub bin_base_address: Option<String>,
    pub verify: bool,
    pub dry_run: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProbeEraseRangeRequest {
    #[serde(flatten)]
    pub config: ProbeConfig,
    pub start_address: String,
    pub length: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProbeEraseAllRequest {
    #[serde(flatten)]
    pub config: ProbeConfig,
    pub confirm: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProbeOperationResult {
    pub ok: bool,
    pub operation: String,
    pub message: String,
    pub started_at: String,
    pub finished_at: String,
    pub details: Value,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProbeProgress {
    pub operation: String,
    pub stage: String,
    pub message: String,
    pub timestamp: String,
}

pub fn list_debug_probes() -> Result<Vec<DebugProbeInfo>, String> {
    Ok(Lister::new()
        .list_all()
        .into_iter()
        .enumerate()
        .map(|(index, probe)| map_probe_info(index, &probe))
        .collect())
}

pub fn probe_connect(
    app: &AppHandle,
    state: &ProbeState,
    config: ProbeConfig,
) -> ProbeOperationResult {
    run_probe_operation(app, state, "connect", || {
        let session = attach_session(&config, false)?;
        let target = session.target();
        Ok((
            format!("Connected to {}", target.name),
            json!({
                "chip": target.name,
                "cores": target.cores.len(),
                "memory_regions": target.memory_map.len(),
            }),
        ))
    })
}

pub fn probe_reset(
    app: &AppHandle,
    state: &ProbeState,
    config: ProbeConfig,
) -> ProbeOperationResult {
    run_probe_operation(app, state, "reset", || {
        let mut session = attach_session(&config, false)?;
        let target_name = session.target().name.clone();
        let mut core = session.core(0).map_err(|e| e.to_string())?;
        core.reset().map_err(|e| e.to_string())?;
        Ok((
            format!("Reset {target_name}"),
            json!({
                "chip": target_name,
                "core": 0,
            }),
        ))
    })
}

pub fn probe_download(
    app: &AppHandle,
    state: &ProbeState,
    request: ProbeDownloadRequest,
) -> ProbeOperationResult {
    let app_handle = app.clone();
    run_probe_operation(app, state, "download", move || {
        let firmware_path = PathBuf::from(request.firmware_path.trim());
        if !firmware_path.is_file() {
            return Err(format!(
                "Firmware file does not exist: {}",
                firmware_path.display()
            ));
        }

        let format = resolve_format(
            &firmware_path,
            &request.format,
            request.bin_base_address.as_deref(),
        )?;
        let mut session = attach_session(&request.config, false)?;
        let target_name = session.target().name.clone();

        let progress_app = app_handle.clone();
        let mut options = DownloadOptions::default();
        options.keep_unwritten_bytes = true;
        options.do_chip_erase = false;
        options.verify = request.verify;
        options.dry_run = request.dry_run;
        options.progress = FlashProgress::new(move |event| {
            let _ = progress_app.emit(
                "probe:progress",
                ProbeProgress {
                    operation: "download".to_string(),
                    stage: "flash".to_string(),
                    message: format!("{event:?}"),
                    timestamp: crate::get_timestamp(),
                },
            );
        });

        download_file_with_options(&mut session, &firmware_path, format, options)
            .map_err(|e| e.to_string())?;

        Ok((
            if request.dry_run {
                format!("Dry-run download prepared for {target_name}")
            } else {
                format!("Downloaded firmware to {target_name}")
            },
            json!({
                "chip": target_name,
                "firmware_path": firmware_path,
                "format": request.format,
                "verify": request.verify,
                "dry_run": request.dry_run,
            }),
        ))
    })
}

pub fn probe_erase_range(
    app: &AppHandle,
    state: &ProbeState,
    request: ProbeEraseRangeRequest,
) -> ProbeOperationResult {
    let app_handle = app.clone();
    run_probe_operation(app, state, "erase_range", move || {
        let start = parse_u64(&request.start_address)?;
        let length = parse_u64(&request.length)?;
        if length == 0 {
            return Err("Erase length must be greater than zero".to_string());
        }
        let end = start
            .checked_add(length)
            .ok_or_else(|| "Erase range overflows u64".to_string())?;

        let mut session = attach_session(&request.config, false)?;
        let target_name = session.target().name.clone();
        let progress_app = app_handle.clone();
        let mut progress = FlashProgress::new(move |event| {
            let _ = progress_app.emit(
                "probe:progress",
                ProbeProgress {
                    operation: "erase_range".to_string(),
                    stage: "erase".to_string(),
                    message: format!("{event:?}"),
                    timestamp: crate::get_timestamp(),
                },
            );
        });

        erase(&mut session, &mut progress, start, end, false).map_err(|e| e.to_string())?;
        Ok((
            format!("Erased range 0x{start:08X}..0x{end:08X} on {target_name}"),
            json!({
                "chip": target_name,
                "start_address": format!("0x{start:08X}"),
                "end_address": format!("0x{end:08X}"),
                "length": length,
            }),
        ))
    })
}

pub fn probe_erase_all(
    app: &AppHandle,
    state: &ProbeState,
    request: ProbeEraseAllRequest,
) -> ProbeOperationResult {
    let app_handle = app.clone();
    run_probe_operation(app, state, "erase_all", move || {
        if request.confirm.trim() != "ERASE_ALL" {
            return Err("Full-chip erase requires confirm=\"ERASE_ALL\"".to_string());
        }

        let mut session = attach_session(&request.config, true)?;
        let target_name = session.target().name.clone();
        let progress_app = app_handle.clone();
        let mut progress = FlashProgress::new(move |event| {
            let _ = progress_app.emit(
                "probe:progress",
                ProbeProgress {
                    operation: "erase_all".to_string(),
                    stage: "erase".to_string(),
                    message: format!("{event:?}"),
                    timestamp: crate::get_timestamp(),
                },
            );
        });

        erase_all(&mut session, &mut progress, false).map_err(|e| e.to_string())?;
        Ok((
            format!("Erased all nonvolatile memory on {target_name}"),
            json!({
                "chip": target_name,
                "confirm": request.confirm,
            }),
        ))
    })
}

fn run_probe_operation(
    app: &AppHandle,
    state: &ProbeState,
    operation: &str,
    action: impl FnOnce() -> Result<(String, Value), String>,
) -> ProbeOperationResult {
    let started_at = crate::get_timestamp();
    emit_progress(app, operation, "started", "Operation started");

    let result = match state.operation_lock.lock() {
        Ok(_guard) => action(),
        Err(_) => Err("Probe operation lock is poisoned".to_string()),
    };

    let finished_at = crate::get_timestamp();
    let operation = operation.to_string();
    let output = match result {
        Ok((message, details)) => ProbeOperationResult {
            ok: true,
            operation,
            message,
            started_at,
            finished_at,
            details,
        },
        Err(error) => ProbeOperationResult {
            ok: false,
            operation,
            message: error.clone(),
            started_at,
            finished_at,
            details: json!({ "error": error }),
        },
    };

    let stage = if output.ok { "finished" } else { "failed" };
    emit_progress(app, &output.operation, stage, &output.message);
    output
}

fn emit_progress(app: &AppHandle, operation: &str, stage: &str, message: &str) {
    let _ = app.emit(
        "probe:progress",
        ProbeProgress {
            operation: operation.to_string(),
            stage: stage.to_string(),
            message: message.to_string(),
            timestamp: crate::get_timestamp(),
        },
    );
}

fn attach_session(config: &ProbeConfig, allow_erase_all: bool) -> Result<Session, String> {
    let chip = config.chip.trim();
    if chip.is_empty() {
        return Err("Chip name is required".to_string());
    }

    let (_, probe_info) = select_probe(config.probe_selector.as_deref())?;
    let mut probe = probe_info.open().map_err(|e| e.to_string())?;

    if let Some(protocol) = config.protocol.as_deref().filter(|value| !value.is_empty()) {
        probe
            .select_protocol(WireProtocol::from_str(protocol)?)
            .map_err(|e| e.to_string())?;
    }

    if let Some(speed_khz) = config.speed_khz.filter(|speed| *speed > 0) {
        probe.set_speed(speed_khz).map_err(|e| e.to_string())?;
    }

    let permissions = if allow_erase_all {
        Permissions::default().allow_erase_all()
    } else {
        Permissions::default()
    };

    if config.connect_under_reset {
        probe.attach_under_reset(chip, permissions)
            .map_err(|e| e.to_string())
    } else {
        probe.attach(chip, permissions).map_err(|e| e.to_string())
    }
}

fn select_probe(selector: Option<&str>) -> Result<(usize, ProbeRsInfo), String> {
    let probes = Lister::new().list_all();
    if probes.is_empty() {
        return Err("No debug probes found".to_string());
    }

    let selector = selector.map(str::trim).filter(|value| !value.is_empty());
    if selector.is_none() {
        if probes.len() == 1 {
            return Ok((0, probes[0].clone()));
        }
        return Err("Multiple debug probes found; select one explicitly".to_string());
    }

    let selector = selector.unwrap();
    probes
        .iter()
        .enumerate()
        .find(|(index, probe)| probe_matches_selector(*index, probe, selector))
        .map(|(index, probe)| (index, probe.clone()))
        .ok_or_else(|| format!("No debug probe matches selector '{selector}'"))
}

fn probe_matches_selector(index: usize, probe: &ProbeRsInfo, selector: &str) -> bool {
    let mapped = map_probe_info(index, probe);
    selector == mapped.key
        || selector == mapped.index.to_string()
        || selector == mapped.identifier
        || selector == probe.to_string()
        || mapped
            .serial_number
            .as_deref()
            .is_some_and(|serial| selector == serial)
}

fn map_probe_info(index: usize, probe: &ProbeRsInfo) -> DebugProbeInfo {
    let vendor_id = format!("{:04x}", probe.vendor_id);
    let product_id = format!("{:04x}", probe.product_id);
    let serial = probe.serial_number.clone().unwrap_or_default();
    let interface = probe
        .interface
        .map(|value| value.to_string())
        .unwrap_or_else(|| "-".to_string());
    let key = format!("{index}:{vendor_id}:{product_id}:{interface}:{serial}");

    DebugProbeInfo {
        key,
        index,
        identifier: probe.identifier.clone(),
        probe_type: probe.probe_type(),
        vendor_id,
        product_id,
        serial_number: probe.serial_number.clone(),
        interface: probe.interface,
        is_hid_interface: probe.is_hid_interface,
    }
}

fn resolve_format(path: &Path, format: &str, bin_base_address: Option<&str>) -> Result<Format, String> {
    let mut format = format.trim().to_ascii_lowercase();
    if format.is_empty() || format == "auto" {
        format = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("elf")
            .to_ascii_lowercase();
    }

    match format.as_str() {
        "bin" | "binary" => {
            let base_address = bin_base_address
                .map(parse_u64)
                .transpose()?
                .ok_or_else(|| "BIN downloads require a base address".to_string())?;
            Ok(Format::Bin(BinOptions {
                base_address: Some(base_address),
                skip: 0,
            }))
        }
        "hex" | "ihex" | "intelhex" => Ok(Format::Hex),
        "elf" => Ok(Format::Elf(ElfOptions::default())),
        "uf2" => Ok(Format::Uf2),
        other => Err(format!("Unsupported firmware format '{other}'")),
    }
}

pub fn parse_u64(value: &str) -> Result<u64, String> {
    let trimmed = value.trim().replace('_', "");
    if trimmed.is_empty() {
        return Err("Numeric value is required".to_string());
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        return u64::from_str_radix(hex, 16).map_err(|e| e.to_string());
    }
    trimmed.parse::<u64>().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_decimal_and_hex_numbers() {
        assert_eq!(parse_u64("4096").unwrap(), 4096);
        assert_eq!(parse_u64("0x0802_0000").unwrap(), 0x0802_0000);
    }

    #[test]
    fn requires_bin_base_address() {
        let err = resolve_format(Path::new("app.bin"), "bin", None).unwrap_err();
        assert!(err.contains("base address"));
    }

    #[test]
    fn rejects_empty_numeric_values() {
        assert!(parse_u64(" ").is_err());
    }
}
