/* eslint-disable react-hooks/set-state-in-effect */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";

interface SerialData {
  direction: string;
  hex: string;
  ascii: string;
  timestamp: string;
}

interface PortInfo {
  name: string;
}

interface SerialConfig {
  data_bits: number;
  parity: string;
  stop_bits: number;
}

interface DebugProbeInfo {
  key: string;
  index: number;
  identifier: string;
  probe_type: string;
  vendor_id: string;
  product_id: string;
  serial_number?: string | null;
  interface?: number | null;
  is_hid_interface: boolean;
}

interface ProbeConfig {
  chip: string;
  probe_selector?: string | null;
  protocol?: string | null;
  speed_khz?: number | null;
  connect_under_reset: boolean;
}

interface ProbeOperationResult {
  ok: boolean;
  operation: string;
  message: string;
  started_at: string;
  finished_at: string;
  details: unknown;
}

interface ProbeProgress {
  operation: string;
  stage: string;
  message: string;
  timestamp: string;
}

interface McpStatus {
  running: boolean;
  port?: number | null;
  url?: string | null;
  tools: string[];
}

type DisplayMode = "both" | "hex" | "ascii";
type DirectionFilter = "all" | "rx" | "tx";
type RxLineBuffer = {
  hexBytes: string[];
  asciiChars: string[];
  timestamp: string;
};

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const DATA_BITS_OPTIONS = [5, 6, 7, 8];
const PARITY_OPTIONS = [
  { label: "None", value: "none" },
  { label: "Odd", value: "odd" },
  { label: "Even", value: "even" },
];
const STOP_BITS_OPTIONS = [
  { label: "1", value: 1 },
  { label: "2", value: 2 },
];
const PROTOCOL_OPTIONS = [
  { label: "SWD", value: "swd" },
  { label: "JTAG", value: "jtag" },
];
const FIRMWARE_FORMAT_OPTIONS = [
  { label: "Auto", value: "auto" },
  { label: "ELF", value: "elf" },
  { label: "HEX", value: "hex" },
  { label: "BIN", value: "bin" },
  { label: "UF2", value: "uf2" },
];
const CRLF_OPTIONS = [
  { label: "None", value: "none" },
  { label: "CR", value: "cr" },
  { label: "LF", value: "lf" },
  { label: "CR+LF", value: "crlf" },
];
const RX_LINE_TIMEOUT_MS = 120;

function countBytes(hex: string) {
  return hex.trim() ? hex.trim().split(/\s+/).length : 0;
}

function validateHexInput(input: string) {
  const withoutPrefixes = input.trim().replace(/0x/gi, "");
  const compact = withoutPrefixes.replace(/[\s,;:_-]/g, "");
  if (!compact) return false;
  return /^[0-9a-fA-F]+$/.test(compact) && compact.length % 2 === 0;
}

function splitHistoryEntry(entry: string) {
  const pos = entry.indexOf(":");
  if (pos < 0) return { type: "asc", data: entry };
  return { type: entry.slice(0, pos), data: entry.slice(pos + 1) };
}

function serializeRows(rows: SerialData[]) {
  return rows
    .map((row) => {
      const dir = row.direction === "tx" ? "TX" : "RX";
      return `${row.timestamp}\t${dir}\t${row.hex}\t${row.ascii}`;
    })
    .join("\n");
}

function createRxLineBuffer(): RxLineBuffer {
  return { hexBytes: [], asciiChars: [], timestamp: "" };
}

function isLineBreakByte(hexByte: string) {
  const value = Number.parseInt(hexByte, 16);
  return value === 0x0A || value === 0x0D;
}

export default function SerialDebuggerApp() {
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [selectedPort, setSelectedPort] = useState("");
  const [baudRate, setBaudRate] = useState(115200);
  const [dataBits, setDataBits] = useState(8);
  const [parity, setParity] = useState("none");
  const [stopBits, setStopBits] = useState(1);
  const [connected, setConnected] = useState(false);
  const [dataList, setDataList] = useState<SerialData[]>([]);
  const [sendInput, setSendInput] = useState("");
  const [sendHex, setSendHex] = useState(true);
  const [crlf, setCrlf] = useState("none");
  const [autoScroll, setAutoScroll] = useState(true);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("both");
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>("all");
  const [filterText, setFilterText] = useState("");
  const [paused, setPaused] = useState(false);
  const [pausedLength, setPausedLength] = useState<number | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [repeatSend, setRepeatSend] = useState(false);
  const [repeatInterval, setRepeatInterval] = useState(1000);
  const [notice, setNotice] = useState("");
  const [debugPanelOpen, setDebugPanelOpen] = useState(true);
  const [debugProbes, setDebugProbes] = useState<DebugProbeInfo[]>([]);
  const [selectedProbe, setSelectedProbe] = useState("");
  const [targetChip, setTargetChip] = useState("STM32U575RGT6");
  const [probeProtocol, setProbeProtocol] = useState("swd");
  const [probeSpeed, setProbeSpeed] = useState(4000);
  const [connectUnderReset, setConnectUnderReset] = useState(false);
  const [firmwarePath, setFirmwarePath] = useState("");
  const [firmwareFormat, setFirmwareFormat] = useState("auto");
  const [binBaseAddress, setBinBaseAddress] = useState("");
  const [verifyDownload, setVerifyDownload] = useState(true);
  const [dryRunDownload, setDryRunDownload] = useState(false);
  const [eraseStart, setEraseStart] = useState("");
  const [eraseLength, setEraseLength] = useState("");
  const [eraseAllConfirm, setEraseAllConfirm] = useState("");
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeOperationResult | null>(null);
  const [probeProgress, setProbeProgress] = useState<ProbeProgress[]>([]);
  const [mcpPort, setMcpPort] = useState(8765);
  const [mcpStatus, setMcpStatus] = useState<McpStatus>({
    running: false,
    tools: [],
  });
  const bottomRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const rxLineBufferRef = useRef<RxLineBuffer>(createRxLineBuffer());
  const rxLineTimerRef = useRef<number | null>(null);

  const clearRxLineTimer = useCallback(() => {
    if (rxLineTimerRef.current === null) return;
    window.clearTimeout(rxLineTimerRef.current);
    rxLineTimerRef.current = null;
  }, []);

  const resetRxLineBuffer = useCallback(() => {
    clearRxLineTimer();
    rxLineBufferRef.current = createRxLineBuffer();
  }, [clearRxLineTimer]);

  const flushRxLineBuffer = useCallback(() => {
    const buffer = rxLineBufferRef.current;
    if (buffer.hexBytes.length === 0) {
      resetRxLineBuffer();
      return;
    }

    const row: SerialData = {
      direction: "rx",
      hex: buffer.hexBytes.join(" "),
      ascii: buffer.asciiChars.join(""),
      timestamp: buffer.timestamp,
    };
    rxLineBufferRef.current = createRxLineBuffer();
    clearRxLineTimer();
    setDataList((prev) => [...prev, row]);
  }, [clearRxLineTimer, resetRxLineBuffer]);

  const queueRxChunk = useCallback(
    (chunk: SerialData) => {
      const hexBytes = chunk.hex.trim() ? chunk.hex.trim().split(/\s+/) : [];
      const asciiChars = Array.from(chunk.ascii);

      for (let index = 0; index < hexBytes.length; index += 1) {
        const hexByte = hexBytes[index];
        if (isLineBreakByte(hexByte)) {
          flushRxLineBuffer();
          continue;
        }

        const buffer = rxLineBufferRef.current;
        if (buffer.hexBytes.length === 0) {
          buffer.timestamp = chunk.timestamp;
        }
        buffer.hexBytes.push(hexByte);
        buffer.asciiChars.push(asciiChars[index] ?? ".");
      }

      clearRxLineTimer();
      if (rxLineBufferRef.current.hexBytes.length > 0) {
        rxLineTimerRef.current = window.setTimeout(flushRxLineBuffer, RX_LINE_TIMEOUT_MS);
      }
    },
    [clearRxLineTimer, flushRxLineBuffer],
  );

  const loadPorts = useCallback(async () => {
    try {
      const portList = await invoke<PortInfo[]>("list_ports");
      setPorts(portList);
      if (!selectedPort && portList.length > 0) {
        setSelectedPort(portList[0].name);
      }
    } catch (e) {
      setNotice(`串口列表读取失败: ${String(e)}`);
    }
  }, [selectedPort]);

  const loadHistory = useCallback(async () => {
    try {
      setHistory(await invoke<string[]>("get_history"));
    } catch (e) {
      setNotice(`历史记录读取失败: ${String(e)}`);
    }
  }, []);

  const loadDebugProbes = useCallback(async () => {
    try {
      const probes = await invoke<DebugProbeInfo[]>("list_debug_probes");
      setDebugProbes(probes);
      if (!selectedProbe && probes.length > 0) {
        setSelectedProbe(probes[0].key);
      }
    } catch (e) {
      setNotice(`调试器列表读取失败: ${String(e)}`);
    }
  }, [selectedProbe]);

  const loadMcpStatus = useCallback(async () => {
    try {
      const status = await invoke<McpStatus>("get_mcp_status");
      setMcpStatus(status);
      if (status.port) {
        setMcpPort(status.port);
      }
    } catch (e) {
      setNotice(`MCP 状态读取失败: ${String(e)}`);
    }
  }, []);

  useEffect(() => {
    void loadPorts();
    void loadHistory();
    void loadDebugProbes();
    void loadMcpStatus();

    const unlistenData = listen<SerialData>("serial:data", (event) => {
      if (event.payload.direction === "rx") {
        queueRxChunk(event.payload);
        return;
      }
      setDataList((prev) => [...prev, event.payload]);
    });

    const unlistenClosed = listen("serial:closed", () => {
      flushRxLineBuffer();
      setConnected(false);
      setRepeatSend(false);
      setNotice("串口已关闭");
    });

    const unlistenProbe = listen<ProbeProgress>("probe:progress", (event) => {
      setProbeProgress((prev) => [...prev.slice(-24), event.payload]);
    });

    return () => {
      clearRxLineTimer();
      void unlistenData.then((f) => f());
      void unlistenClosed.then((f) => f());
      void unlistenProbe.then((f) => f());
    };
  }, [
    clearRxLineTimer,
    flushRxLineBuffer,
    loadDebugProbes,
    loadHistory,
    loadMcpStatus,
    loadPorts,
    queueRxChunk,
  ]);

  useEffect(() => {
    if (autoScroll && !paused && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [dataList, autoScroll, paused]);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setShowHistory(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(""), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const hexInputValid = !sendHex || validateHexInput(sendInput);
  const canSend = connected && sendInput.trim().length > 0 && hexInputValid;

  const displaySource = useMemo(() => {
    if (paused && pausedLength !== null) {
      return dataList.slice(0, pausedLength);
    }
    return dataList;
  }, [dataList, paused, pausedLength]);

  const filteredData = useMemo(() => {
    const keyword = filterText.trim().toLowerCase();
    return displaySource.filter((item) => {
      if (directionFilter !== "all" && item.direction !== directionFilter) {
        return false;
      }
      if (!keyword) return true;
      return (
        item.hex.toLowerCase().includes(keyword) ||
        item.ascii.toLowerCase().includes(keyword) ||
        item.timestamp.includes(keyword)
      );
    });
  }, [displaySource, directionFilter, filterText]);

  const stats = useMemo(() => {
    return dataList.reduce(
      (acc, item) => {
        const bytes = countBytes(item.hex);
        if (item.direction === "tx") {
          acc.txFrames += 1;
          acc.txBytes += bytes;
        } else {
          acc.rxFrames += 1;
          acc.rxBytes += bytes;
        }
        return acc;
      },
      { rxFrames: 0, rxBytes: 0, txFrames: 0, txBytes: 0 },
    );
  }, [dataList]);

  const openOrClosePort = async () => {
    if (connected) {
      try {
        await invoke("close_port");
        setConnected(false);
        setRepeatSend(false);
      } catch (e) {
        setNotice(`关闭失败: ${String(e)}`);
      }
      return;
    }

    if (!selectedPort) {
      setNotice("请先选择串口");
      return;
    }

    try {
      const config: SerialConfig = {
        data_bits: dataBits,
        parity,
        stop_bits: stopBits,
      };
      await invoke("open_port", { portName: selectedPort, baudRate, config });
      setConnected(true);
      setDataList([]);
      resetRxLineBuffer();
      setPaused(false);
      setPausedLength(null);
    } catch (e) {
      setNotice(`打开 ${selectedPort} 失败: ${String(e)}`);
    }
  };

  const sendCurrent = useCallback(
    async (clearAfterSend: boolean) => {
      if (!connected || !sendInput.trim()) return;
      if (sendHex && !validateHexInput(sendInput)) {
        setNotice("HEX 输入必须是偶数位十六进制字节");
        setRepeatSend(false);
        return;
      }

      try {
        await invoke("send_data", {
          data: sendInput,
          isHex: sendHex,
          crlf,
        });
        if (clearAfterSend) {
          setSendInput("");
        }
        void loadHistory();
      } catch (e) {
        setRepeatSend(false);
        setNotice(`发送失败: ${String(e)}`);
      }
    },
    [connected, crlf, loadHistory, sendHex, sendInput],
  );

  useEffect(() => {
    if (!repeatSend || !connected) return undefined;
    const interval = Math.max(100, repeatInterval || 1000);
    const timer = window.setInterval(() => {
      void sendCurrent(false);
    }, interval);
    return () => window.clearInterval(timer);
  }, [connected, repeatInterval, repeatSend, sendCurrent]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendCurrent(true);
    }
  };

  const togglePaused = () => {
    if (paused) {
      setPaused(false);
      setPausedLength(null);
      return;
    }
    setPaused(true);
    setPausedLength(dataList.length);
  };

  const clearData = () => {
    setDataList([]);
    resetRxLineBuffer();
    if (paused) setPausedLength(0);
  };

  const selectHistory = (entry: string) => {
    const { type, data } = splitHistoryEntry(entry);
    setSendHex(type === "hex");
    setSendInput(data);
    setShowHistory(false);
  };

  const formatHistoryEntry = (entry: string) => {
    const { type, data } = splitHistoryEntry(entry);
    const prefix = type === "hex" ? "HEX" : "ASC";
    const display = data.length > 46 ? `${data.slice(0, 46)}...` : data;
    return `${prefix}  ${display}`;
  };

  const exportLog = () => {
    const text = serializeRows(dataList);
    if (!text) {
      setNotice("当前没有可导出的日志");
      return;
    }
    const blob = new Blob([`Time\tDir\tHEX\tASCII\n${text}\n`], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `serial-log-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice("日志已导出");
  };

  const copyVisibleLog = async () => {
    const text = serializeRows(filteredData);
    if (!text) {
      setNotice("当前没有可复制的日志");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制当前视图日志");
    } catch (e) {
      setNotice(`复制失败: ${String(e)}`);
    }
  };

  const selectedProbeInfo = debugProbes.find((probe) => probe.key === selectedProbe);
  const canUseProbe = targetChip.trim().length > 0 && !probeBusy;
  const canDownload =
    canUseProbe &&
    firmwarePath.trim().length > 0 &&
    (firmwareFormat !== "bin" || binBaseAddress.trim().length > 0);
  const canEraseRange = canUseProbe && eraseStart.trim().length > 0 && eraseLength.trim().length > 0;
  const canEraseAll = canUseProbe && eraseAllConfirm.trim() === "ERASE_ALL";

  const buildProbeConfig = (): ProbeConfig => ({
    chip: targetChip.trim(),
    probe_selector: selectedProbe || null,
    protocol: probeProtocol,
    speed_khz: probeSpeed > 0 ? probeSpeed : null,
    connect_under_reset: connectUnderReset,
  });

  const runProbeAction = async (
    action: () => Promise<ProbeOperationResult>,
    successLabel: string,
  ) => {
    setProbeBusy(true);
    setProbeResult(null);
    try {
      const result = await action();
      setProbeResult(result);
      setNotice(result.ok ? successLabel : result.message);
    } catch (e) {
      setNotice(`调试操作失败: ${String(e)}`);
    } finally {
      setProbeBusy(false);
    }
  };

  const connectProbe = () =>
    runProbeAction(
      () => invoke<ProbeOperationResult>("probe_connect", { config: buildProbeConfig() }),
      "目标连接检查完成",
    );

  const resetTarget = () =>
    runProbeAction(
      () => invoke<ProbeOperationResult>("probe_reset", { config: buildProbeConfig() }),
      "目标已复位",
    );

  const downloadFirmware = () =>
    runProbeAction(
      () =>
        invoke<ProbeOperationResult>("probe_download", {
          request: {
            ...buildProbeConfig(),
            firmware_path: firmwarePath.trim(),
            format: firmwareFormat,
            bin_base_address: binBaseAddress.trim() || null,
            verify: verifyDownload,
            dry_run: dryRunDownload,
          },
        }),
      dryRunDownload ? "下载 dry-run 完成" : "固件下载完成",
    );

  const eraseRange = () =>
    runProbeAction(
      () =>
        invoke<ProbeOperationResult>("probe_erase_range", {
          request: {
            ...buildProbeConfig(),
            start_address: eraseStart.trim(),
            length: eraseLength.trim(),
          },
        }),
      "范围擦除完成",
    );

  const eraseAll = () =>
    runProbeAction(
      () =>
        invoke<ProbeOperationResult>("probe_erase_all", {
          request: {
            ...buildProbeConfig(),
            confirm: eraseAllConfirm.trim(),
          },
        }),
      "整片擦除完成",
    );

  const chooseFirmware = async () => {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Firmware",
            extensions: ["elf", "hex", "bin", "uf2"],
          },
        ],
      });
      if (typeof selected === "string") {
        setFirmwarePath(selected);
      }
    } catch (e) {
      setNotice(`固件选择失败: ${String(e)}`);
    }
  };

  const startMcp = async () => {
    try {
      const status = await invoke<McpStatus>("start_mcp_server", {
        request: { port: mcpPort || null },
      });
      setMcpStatus(status);
      setNotice(status.url ? `MCP 已启动: ${status.url}` : "MCP 已启动");
    } catch (e) {
      setNotice(`MCP 启动失败: ${String(e)}`);
    }
  };

  const stopMcp = async () => {
    try {
      setMcpStatus(await invoke<McpStatus>("stop_mcp_server"));
      setNotice("MCP 已停止");
    } catch (e) {
      setNotice(`MCP 停止失败: ${String(e)}`);
    }
  };

  const copyMcpUrl = async () => {
    if (!mcpStatus.url) return;
    try {
      await navigator.clipboard.writeText(mcpStatus.url);
      setNotice("已复制 MCP URL");
    } catch (e) {
      setNotice(`复制 MCP URL 失败: ${String(e)}`);
    }
  };

  const lastActivity = dataList[dataList.length - 1]?.timestamp ?? "--:--:--.---";
  const hiddenWhilePaused = paused ? Math.max(0, dataList.length - (pausedLength ?? 0)) : 0;

  return (
    <main className="app-shell">
      <section className="connection-bar" aria-label="Serial connection">
        <div className="brand-block">
          <div className="app-title">串口调试助手</div>
          <div className="status-line">
            <span className={connected ? "status-dot online" : "status-dot"} />
            <span>{connected ? `${selectedPort} 已连接` : "未连接"}</span>
            <span>最后活动 {lastActivity}</span>
          </div>
        </div>

        <div className="control-grid">
          <label>
            串口
            <div className="inline-control">
              <select
                value={selectedPort}
                onChange={(e) => setSelectedPort(e.target.value)}
                disabled={connected}
              >
                <option value="">选择串口</option>
                {ports.map((port) => (
                  <option key={port.name} value={port.name}>
                    {port.name}
                  </option>
                ))}
              </select>
              <button className="icon-button" onClick={() => void loadPorts()} title="刷新串口">
                R
              </button>
            </div>
          </label>

          <label>
            波特率
            <select
              value={baudRate}
              onChange={(e) => setBaudRate(Number(e.target.value))}
              disabled={connected}
            >
              {BAUD_RATES.map((rate) => (
                <option key={rate} value={rate}>
                  {rate}
                </option>
              ))}
            </select>
          </label>

          <label>
            数据位
            <select
              value={dataBits}
              onChange={(e) => setDataBits(Number(e.target.value))}
              disabled={connected}
            >
              {DATA_BITS_OPTIONS.map((bits) => (
                <option key={bits} value={bits}>
                  {bits}
                </option>
              ))}
            </select>
          </label>

          <label>
            校验
            <select value={parity} onChange={(e) => setParity(e.target.value)} disabled={connected}>
              {PARITY_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            停止位
            <select
              value={stopBits}
              onChange={(e) => setStopBits(Number(e.target.value))}
              disabled={connected}
            >
              {STOP_BITS_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <button
          className={connected ? "connect-button disconnect" : "connect-button"}
          onClick={() => void openOrClosePort()}
        >
          {connected ? "断开" : "连接"}
        </button>
      </section>

      <section className={debugPanelOpen ? "debug-panel" : "debug-panel collapsed"} aria-label="Debug probe">
        <div className="debug-panel-header">
          <button className="ghost-button" onClick={() => setDebugPanelOpen((value) => !value)}>
            {debugPanelOpen ? "收起" : "展开"}
          </button>
          <div>
            <div className="section-title">CMSIS-DAP / probe-rs 辅助调试</div>
            <div className="section-subtitle">
              {selectedProbeInfo
                ? `${selectedProbeInfo.identifier} · ${selectedProbeInfo.probe_type}`
                : "选择调试器并填写目标芯片后执行下载、复位、擦除"}
            </div>
          </div>
          <div className="debug-header-actions">
            <span className={mcpStatus.running ? "status-pill online" : "status-pill"}>
              MCP {mcpStatus.running ? "运行中" : "未启动"}
            </span>
            {probeBusy && <span className="status-pill busy">操作中</span>}
          </div>
        </div>

        {debugPanelOpen && (
          <div className="debug-panel-body">
            <div className="debug-card probe-config-card">
              <div className="section-title small">Probe 配置</div>
              <div className="debug-grid">
                <label>
                  调试器
                  <div className="inline-control">
                    <select value={selectedProbe} onChange={(e) => setSelectedProbe(e.target.value)}>
                      <option value="">自动/唯一调试器</option>
                      {debugProbes.map((probe) => (
                        <option key={probe.key} value={probe.key}>
                          {probe.identifier} · {probe.probe_type}
                        </option>
                      ))}
                    </select>
                    <button className="icon-button" onClick={() => void loadDebugProbes()} title="刷新调试器">
                      R
                    </button>
                  </div>
                </label>

                <label>
                  目标芯片
                  <input
                    value={targetChip}
                    onChange={(e) => setTargetChip(e.target.value)}
                    placeholder="例如 STM32F103C8Tx / nRF52840_xxAA"
                  />
                </label>

                <label>
                  协议
                  <select value={probeProtocol} onChange={(e) => setProbeProtocol(e.target.value)}>
                    {PROTOCOL_OPTIONS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  速度 kHz
                  <input
                    type="number"
                    min={1}
                    step={100}
                    value={probeSpeed}
                    onChange={(e) => setProbeSpeed(Number(e.target.value))}
                  />
                </label>

                <label className="check-control debug-check">
                  <input
                    type="checkbox"
                    checked={connectUnderReset}
                    onChange={(e) => setConnectUnderReset(e.target.checked)}
                  />
                  Connect under reset
                </label>
              </div>

              <div className="debug-actions">
                <button className="ghost-button" onClick={() => void connectProbe()} disabled={!canUseProbe}>
                  连接检查
                </button>
                <button className="ghost-button" onClick={() => void resetTarget()} disabled={!canUseProbe}>
                  复位目标
                </button>
              </div>
            </div>

            <div className="debug-card flash-card">
              <div className="section-title small">下载 / 擦除</div>
              <div className="firmware-row">
                <label>
                  固件
                  <div className="inline-control firmware-path-control">
                    <input
                      value={firmwarePath}
                      onChange={(e) => setFirmwarePath(e.target.value)}
                      placeholder="选择 ELF / HEX / BIN / UF2"
                    />
                    <button className="ghost-button" onClick={() => void chooseFirmware()}>
                      选择
                    </button>
                  </div>
                </label>
              </div>

              <div className="debug-grid flash-grid">
                <label>
                  格式
                  <select value={firmwareFormat} onChange={(e) => setFirmwareFormat(e.target.value)}>
                    {FIRMWARE_FORMAT_OPTIONS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  BIN 基地址
                  <input
                    value={binBaseAddress}
                    onChange={(e) => setBinBaseAddress(e.target.value)}
                    placeholder="0x08020000"
                    disabled={firmwareFormat !== "bin"}
                  />
                </label>

                <label className="check-control debug-check">
                  <input
                    type="checkbox"
                    checked={verifyDownload}
                    onChange={(e) => setVerifyDownload(e.target.checked)}
                  />
                  下载后校验
                </label>

                <label className="check-control debug-check">
                  <input
                    type="checkbox"
                    checked={dryRunDownload}
                    onChange={(e) => setDryRunDownload(e.target.checked)}
                  />
                  Dry-run
                </label>

                <button className="connect-button" onClick={() => void downloadFirmware()} disabled={!canDownload}>
                  下载
                </button>
              </div>

              <div className="erase-row">
                <input
                  value={eraseStart}
                  onChange={(e) => setEraseStart(e.target.value)}
                  placeholder="擦除起始地址 0x08020000"
                />
                <input
                  value={eraseLength}
                  onChange={(e) => setEraseLength(e.target.value)}
                  placeholder="长度，例如 0x10000"
                />
                <button className="ghost-button danger" onClick={() => void eraseRange()} disabled={!canEraseRange}>
                  范围擦除
                </button>
              </div>

              <div className="erase-row">
                <input
                  value={eraseAllConfirm}
                  onChange={(e) => setEraseAllConfirm(e.target.value)}
                  placeholder='整片擦除需输入 "ERASE_ALL"'
                />
                <button className="ghost-button danger" onClick={() => void eraseAll()} disabled={!canEraseAll}>
                  整片擦除
                </button>
              </div>
            </div>

            <div className="debug-card mcp-card">
              <div className="section-title small">AI Agent / MCP</div>
              <div className="mcp-row">
                <label>
                  端口
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={mcpPort}
                    onChange={(e) => setMcpPort(Number(e.target.value))}
                    disabled={mcpStatus.running}
                  />
                </label>
                <button className="ghost-button" onClick={() => void startMcp()} disabled={mcpStatus.running}>
                  启动 MCP
                </button>
                <button className="ghost-button" onClick={() => void stopMcp()} disabled={!mcpStatus.running}>
                  停止
                </button>
                <button className="ghost-button" onClick={() => void copyMcpUrl()} disabled={!mcpStatus.url}>
                  复制 URL
                </button>
              </div>
              <div className="mcp-url">{mcpStatus.url ?? "http://127.0.0.1:8765/mcp"}</div>
              <div className="tool-list">
                {(mcpStatus.tools.length > 0 ? mcpStatus.tools : ["serial_get_logs", "debug_reset"]).map((tool) => (
                  <span key={tool}>{tool}</span>
                ))}
              </div>
            </div>

            <div className="debug-card progress-card">
              <div className="section-title small">最近结果</div>
              {probeResult ? (
                <div className={probeResult.ok ? "probe-result ok" : "probe-result failed"}>
                  <strong>{probeResult.operation}</strong>
                  <span>{probeResult.message}</span>
                </div>
              ) : (
                <div className="empty-debug">等待调试操作</div>
              )}
              <div className="progress-list">
                {probeProgress.slice(-5).map((item, index) => (
                  <div key={`${item.timestamp}-${item.operation}-${index}`}>
                    <span>{item.timestamp}</span>
                    <span>{item.operation}/{item.stage}</span>
                    <span>{item.message}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      <section className="monitor-toolbar" aria-label="Log controls">
        <div className="segmented">
          {(["both", "hex", "ascii"] as DisplayMode[]).map((mode) => (
            <button
              key={mode}
              className={displayMode === mode ? "active" : ""}
              onClick={() => setDisplayMode(mode)}
            >
              {mode === "both" ? "HEX+ASCII" : mode.toUpperCase()}
            </button>
          ))}
        </div>

        <div className="segmented">
          {(["all", "rx", "tx"] as DirectionFilter[]).map((mode) => (
            <button
              key={mode}
              className={directionFilter === mode ? "active" : ""}
              onClick={() => setDirectionFilter(mode)}
            >
              {mode === "all" ? "全部" : mode.toUpperCase()}
            </button>
          ))}
        </div>

        <input
          className="filter-input"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="过滤 HEX / ASCII / 时间"
        />

        <label className="check-control">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
          />
          自动滚动
        </label>
        <div className="toolbar-spacer" />
        <button className="ghost-button" onClick={togglePaused}>
          {paused ? "继续" : "暂停"}
        </button>
        <button className="ghost-button" onClick={() => void copyVisibleLog()}>
          复制
        </button>
        <button className="ghost-button" onClick={exportLog}>
          导出
        </button>
        <button className="ghost-button danger" onClick={clearData}>
          清空
        </button>
      </section>

      <section className="stats-bar" aria-label="Serial statistics">
        <span>RX {stats.rxFrames} 帧 / {stats.rxBytes} B</span>
        <span>TX {stats.txFrames} 帧 / {stats.txBytes} B</span>
        <span>显示 {filteredData.length} / {displaySource.length}</span>
        {hiddenWhilePaused > 0 && <span className="warning-text">暂停隐藏 {hiddenWhilePaused} 条新数据</span>}
        {notice && <span className="notice">{notice}</span>}
      </section>

      <section className="log-panel" aria-label="Serial log">
        <div className="log-header">
          <span className="time-cell">Time</span>
          <span className="dir-cell">Dir</span>
          {(displayMode === "both" || displayMode === "hex") && <span className="hex-cell">HEX</span>}
          {(displayMode === "both" || displayMode === "ascii") && <span className="ascii-cell">ASCII</span>}
        </div>

        <div className="log-body">
          {filteredData.length === 0 ? (
            <div className="empty-log">等待串口数据</div>
          ) : (
            filteredData.map((item, index) => (
              <div className={`log-row ${item.direction}`} key={`${item.timestamp}-${index}`}>
                <span className="time-cell">{item.timestamp}</span>
                <span className="dir-cell">{item.direction === "tx" ? "TX" : "RX"}</span>
                {(displayMode === "both" || displayMode === "hex") && (
                  <span className="hex-cell">{item.hex}</span>
                )}
                {(displayMode === "both" || displayMode === "ascii") && (
                  <span className="ascii-cell">{item.ascii}</span>
                )}
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>
      </section>

      <section className="send-panel" aria-label="Send data">
        <div className="send-row">
          <div className="history-control" ref={historyRef}>
            <button
              className="ghost-button"
              onClick={() => setShowHistory((value) => !value)}
              disabled={history.length === 0}
            >
              历史
            </button>
            {showHistory && history.length > 0 && (
              <div className="history-menu">
                {history.map((entry, index) => (
                  <button key={`${entry}-${index}`} onClick={() => selectHistory(entry)}>
                    {formatHistoryEntry(entry)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <textarea
            value={sendInput}
            onChange={(e) => setSendInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={sendHex ? "41 42 43 或 0x41,0x42,0x43" : "输入 ASCII，Enter 发送，Shift+Enter 换行"}
            disabled={!connected}
            rows={2}
          />

          <button className="send-button" onClick={() => void sendCurrent(true)} disabled={!canSend}>
            发送
          </button>
        </div>

        <div className="send-options">
          <div className="segmented">
            <button className={sendHex ? "active" : ""} onClick={() => setSendHex(true)}>
              HEX
            </button>
            <button className={!sendHex ? "active" : ""} onClick={() => setSendHex(false)}>
              ASCII
            </button>
          </div>

          <label>
            结尾
            <select value={crlf} onChange={(e) => setCrlf(e.target.value)} disabled={!connected}>
              {CRLF_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="check-control">
            <input
              type="checkbox"
              checked={repeatSend}
              onChange={(e) => setRepeatSend(e.target.checked)}
              disabled={!canSend}
            />
            定时发送
          </label>

          <label>
            间隔 ms
            <input
              className="interval-input"
              type="number"
              min={100}
              step={100}
              value={repeatInterval}
              onChange={(e) => setRepeatInterval(Number(e.target.value))}
              disabled={!repeatSend}
            />
          </label>

          {sendHex && sendInput.trim() && !hexInputValid && (
            <span className="warning-text">HEX 需要偶数位字节</span>
          )}
        </div>
      </section>
    </main>
  );
}
