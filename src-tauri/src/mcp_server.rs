use crate::log_store::{LogFilter, LogStore};
use crate::probe_debug::{
    ProbeConfig, ProbeDownloadRequest, ProbeEraseAllRequest, ProbeEraseRangeRequest, ProbeState,
    probe_download, probe_erase_all, probe_erase_range, probe_reset,
};
use crate::{SerialPortState, send_serial_data};
use rmcp::{
    ServerHandler,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{ServerCapabilities, ServerInfo},
    schemars::JsonSchema,
    tool, tool_handler, tool_router,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::{Arc, Mutex};
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;

const DEFAULT_MCP_PORT: u16 = 8765;

pub struct McpServerState {
    handle: Mutex<Option<McpServerHandle>>,
}

struct McpServerHandle {
    port: u16,
    url: String,
    cancellation_token: CancellationToken,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct McpStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub tools: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StartMcpServerRequest {
    pub port: Option<u16>,
}

#[derive(Clone)]
struct AgentMcpServer {
    app: AppHandle,
    serial_state: SerialPortState,
    log_store: LogStore,
    probe_state: ProbeState,
    tool_router: ToolRouter<Self>,
}

impl std::fmt::Debug for AgentMcpServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentMcpServer").finish_non_exhaustive()
    }
}

impl Default for McpServerState {
    fn default() -> Self {
        Self {
            handle: Mutex::new(None),
        }
    }
}

impl McpServerState {
    pub fn status(&self) -> McpStatus {
        let handle = self.handle.lock().unwrap();
        match handle.as_ref() {
            Some(handle) if !handle.cancellation_token.is_cancelled() => McpStatus {
                running: true,
                port: Some(handle.port),
                url: Some(handle.url.clone()),
                tools: tool_names(),
            },
            _ => McpStatus {
                running: false,
                port: None,
                url: None,
                tools: tool_names(),
            },
        }
    }

    pub fn stop(&self) -> McpStatus {
        let mut handle = self.handle.lock().unwrap();
        if let Some(handle) = handle.take() {
            handle.cancellation_token.cancel();
        }
        McpStatus {
            running: false,
            port: None,
            url: None,
            tools: tool_names(),
        }
    }
}

pub async fn start_mcp_server(
    app: AppHandle,
    serial_state: SerialPortState,
    log_store: LogStore,
    probe_state: ProbeState,
    state: &McpServerState,
    request: StartMcpServerRequest,
) -> Result<McpStatus, String> {
    {
        let handle = state.handle.lock().unwrap();
        if let Some(handle) = handle.as_ref() {
            if !handle.cancellation_token.is_cancelled() {
                return Ok(McpStatus {
                    running: true,
                    port: Some(handle.port),
                    url: Some(handle.url.clone()),
                    tools: tool_names(),
                });
            }
        }
    }

    let requested_port = request.port.unwrap_or(DEFAULT_MCP_PORT);
    let bind_addr = format!("127.0.0.1:{requested_port}");
    let listener = tokio::net::TcpListener::bind(&bind_addr)
        .await
        .map_err(|e| format!("Failed to bind MCP server on {bind_addr}: {e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("Failed to read MCP listener address: {e}"))?;
    let port = local_addr.port();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let cancellation_token = CancellationToken::new();

    let server_app = app.clone();
    let server_serial_state = serial_state.clone();
    let server_log_store = log_store.clone();
    let server_probe_state = probe_state.clone();
    let service: StreamableHttpService<AgentMcpServer, LocalSessionManager> =
        StreamableHttpService::new(
            move || {
                Ok(AgentMcpServer::new(
                    server_app.clone(),
                    server_serial_state.clone(),
                    server_log_store.clone(),
                    server_probe_state.clone(),
                ))
            },
            Arc::new(LocalSessionManager::default()),
            StreamableHttpServerConfig::default()
                .with_stateful_mode(false)
                .with_json_response(true)
                .with_sse_keep_alive(None)
                .with_cancellation_token(cancellation_token.child_token())
                .with_allowed_hosts([
                    "localhost".to_string(),
                    "127.0.0.1".to_string(),
                    format!("127.0.0.1:{port}"),
                    format!("localhost:{port}"),
                ]),
        );

    let router = axum::Router::new().nest_service("/mcp", service);
    let shutdown = cancellation_token.clone();
    tauri::async_runtime::spawn(async move {
        let result = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                shutdown.cancelled_owned().await;
            })
            .await;
        if let Err(error) = result {
            log::error!("MCP server stopped with error: {error}");
        }
    });

    let status = McpStatus {
        running: true,
        port: Some(port),
        url: Some(url.clone()),
        tools: tool_names(),
    };
    let mut handle = state.handle.lock().unwrap();
    *handle = Some(McpServerHandle {
        port,
        url,
        cancellation_token,
    });
    Ok(status)
}

impl AgentMcpServer {
    fn new(
        app: AppHandle,
        serial_state: SerialPortState,
        log_store: LogStore,
        probe_state: ProbeState,
    ) -> Self {
        Self {
            app,
            serial_state,
            log_store,
            probe_state,
            tool_router: Self::tool_router(),
        }
    }

    fn json<T: Serialize>(value: &T) -> Result<String, String> {
        serde_json::to_string_pretty(value).map_err(|e| e.to_string())
    }
}

#[derive(Debug, Deserialize, JsonSchema)]
struct SerialLogParams {
    direction: Option<String>,
    text: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct SerialSendParams {
    data: String,
    is_hex: bool,
    crlf: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProbeConfigParams {
    chip: String,
    probe_selector: Option<String>,
    protocol: Option<String>,
    speed_khz: Option<u32>,
    connect_under_reset: Option<bool>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct DownloadParams {
    #[serde(flatten)]
    config: ProbeConfigParams,
    firmware_path: String,
    format: Option<String>,
    bin_base_address: Option<String>,
    verify: Option<bool>,
    dry_run: Option<bool>,
    allow_hardware_write: bool,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct EraseRangeParams {
    #[serde(flatten)]
    config: ProbeConfigParams,
    start_address: String,
    length: String,
    allow_hardware_write: bool,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct EraseAllParams {
    #[serde(flatten)]
    config: ProbeConfigParams,
    confirm: String,
    allow_hardware_write: bool,
}

#[tool_router(router = tool_router)]
impl AgentMcpServer {
    #[tool(name = "serial_get_logs", description = "Get serial RX/TX logs.")]
    fn serial_get_logs(&self, params: Parameters<SerialLogParams>) -> Result<String, String> {
        let snapshot = self.log_store.snapshot(LogFilter {
            direction: params.0.direction,
            text: params.0.text,
            limit: params.0.limit,
        });
        Self::json(&snapshot)
    }

    #[tool(
        name = "serial_get_filtered_logs",
        description = "Get serial logs filtered by direction and text."
    )]
    fn serial_get_filtered_logs(
        &self,
        params: Parameters<SerialLogParams>,
    ) -> Result<String, String> {
        self.serial_get_logs(params)
    }

    #[tool(name = "serial_clear_logs", description = "Clear stored serial logs.")]
    fn serial_clear_logs(&self) -> Result<String, String> {
        self.log_store.clear();
        Self::json(&json!({ "ok": true, "message": "serial logs cleared" }))
    }

    #[tool(name = "serial_send", description = "Send data over the active serial port.")]
    fn serial_send(&self, params: Parameters<SerialSendParams>) -> Result<String, String> {
        let crlf = params.0.crlf.unwrap_or_else(|| "none".to_string());
        send_serial_data(
            &self.app,
            &self.serial_state,
            &self.log_store,
            params.0.data,
            params.0.is_hex,
            crlf,
        )?;
        Self::json(&json!({ "ok": true, "message": "serial data sent" }))
    }

    #[tool(name = "debug_list_probes", description = "List connected debug probes.")]
    fn debug_list_probes(&self) -> Result<String, String> {
        let probes = crate::probe_debug::list_debug_probes()?;
        Self::json(&probes)
    }

    #[tool(name = "debug_download", description = "Download firmware with probe-rs.")]
    fn debug_download(&self, params: Parameters<DownloadParams>) -> Result<String, String> {
        if !params.0.allow_hardware_write {
            return Err("debug_download requires allow_hardware_write=true".to_string());
        }

        let result = probe_download(
            &self.app,
            &self.probe_state,
            ProbeDownloadRequest {
                config: params.0.config.into(),
                firmware_path: params.0.firmware_path,
                format: params.0.format.unwrap_or_else(|| "auto".to_string()),
                bin_base_address: params.0.bin_base_address,
                verify: params.0.verify.unwrap_or(true),
                dry_run: params.0.dry_run.unwrap_or(false),
            },
        );
        Self::json(&result)
    }

    #[tool(name = "debug_reset", description = "Reset the target via probe-rs.")]
    fn debug_reset(&self, params: Parameters<ProbeConfigParams>) -> Result<String, String> {
        let result = probe_reset(&self.app, &self.probe_state, params.0.into());
        Self::json(&result)
    }

    #[tool(name = "debug_erase_range", description = "Erase a target flash range.")]
    fn debug_erase_range(&self, params: Parameters<EraseRangeParams>) -> Result<String, String> {
        if !params.0.allow_hardware_write {
            return Err("debug_erase_range requires allow_hardware_write=true".to_string());
        }

        let result = probe_erase_range(
            &self.app,
            &self.probe_state,
            ProbeEraseRangeRequest {
                config: params.0.config.into(),
                start_address: params.0.start_address,
                length: params.0.length,
            },
        );
        Self::json(&result)
    }

    #[tool(
        name = "debug_erase_all",
        description = "Erase all nonvolatile target memory. Requires confirm=ERASE_ALL."
    )]
    fn debug_erase_all(&self, params: Parameters<EraseAllParams>) -> Result<String, String> {
        if !params.0.allow_hardware_write {
            return Err("debug_erase_all requires allow_hardware_write=true".to_string());
        }

        let result = probe_erase_all(
            &self.app,
            &self.probe_state,
            ProbeEraseAllRequest {
                config: params.0.config.into(),
                confirm: params.0.confirm,
            },
        );
        Self::json(&result)
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for AgentMcpServer {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            .with_instructions("Serial Debugger MCP server for serial logs and guarded probe-rs debug operations.")
    }
}

impl From<ProbeConfigParams> for ProbeConfig {
    fn from(value: ProbeConfigParams) -> Self {
        Self {
            chip: value.chip,
            probe_selector: value.probe_selector,
            protocol: value.protocol,
            speed_khz: value.speed_khz,
            connect_under_reset: value.connect_under_reset.unwrap_or(false),
        }
    }
}

fn tool_names() -> Vec<String> {
    [
        "serial_get_logs",
        "serial_get_filtered_logs",
        "serial_clear_logs",
        "serial_send",
        "debug_list_probes",
        "debug_download",
        "debug_reset",
        "debug_erase_range",
        "debug_erase_all",
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}
