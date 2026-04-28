/* eslint-disable react-hooks/set-state-in-effect */
import { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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
const CRLF_OPTIONS = [
  { label: "None", value: "none" },
  { label: "CR", value: "cr" },
  { label: "LF", value: "lf" },
  { label: "CR+LF", value: "crlf" },
];

export default function App() {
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
  const [showHex, setShowHex] = useState(true);
  const [showAscii, setShowAscii] = useState(true);
  const [history, setHistory] = useState<string[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  const loadPorts = useCallback(async () => {
    try {
      const portList = await invoke<PortInfo[]>("list_ports");
      setPorts(portList);
    } catch (e) {
      console.error("Failed to list ports:", e);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const hist = await invoke<string[]>("get_history");
      setHistory(hist);
    } catch (e) {
      console.error("Failed to load history:", e);
    }
  }, []);

  useEffect(() => {
    loadPorts();
    loadHistory();

    const unlistenData = listen<SerialData>("serial:data", (event) => {
      setDataList((prev) => [...prev, event.payload]);
    });

    const unlistenClosed = listen("serial:closed", () => {
      setConnected(false);
    });

    return () => {
      unlistenData.then((f) => f());
      unlistenClosed.then((f) => f());
    };
  }, [loadPorts, loadHistory]);

  useEffect(() => {
    if (autoScroll && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [dataList, autoScroll]);

  // Close history dropdown on outside click
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setShowHistory(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const handleConnect = async () => {
    if (connected) {
      try {
        await invoke("close_port");
        setConnected(false);
      } catch (e) {
        console.error("Failed to close:", e);
      }
    } else {
      if (!selectedPort) return;
      try {
        const config: SerialConfig = {
          data_bits: dataBits,
          parity: parity,
          stop_bits: Math.round(stopBits),
        };
        await invoke("open_port", {
          portName: selectedPort,
          baudRate,
          config,
        });
        setConnected(true);
        setDataList([]);
      } catch (e) {
        console.error("Failed to open:", e);
        alert(`Failed to open ${selectedPort}: ${e}`);
      }
    }
  };

  const handleSend = async () => {
    if (!sendInput.trim() || !connected) return;
    try {
      await invoke("send_data", {
        data: sendInput,
        isHex: sendHex,
        crlf,
      });
      setSendInput("");
      loadHistory();
    } catch (e) {
      console.error("Send error:", e);
      alert(`Send failed: ${e}`);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const clearData = () => setDataList([]);

  const selectHistory = (entry: string) => {
    const [type, ...rest] = entry.split(":");
    setSendHex(type === "hex");
    setSendInput(rest.join(":"));
    setShowHistory(false);
  };

  const formatHistoryEntry = (entry: string): string => {
    const [type, data] = entry.split(":", 1);
    const prefix = type === "hex" ? "HEX: " : "ASC: ";
    const display = data.length > 40 ? data.slice(0, 40) + "…" : data;
    return prefix + display;
  };

  return (
    <div style={styles.container}>
      {/* Toolbar */}
      <div style={styles.toolbar}>
        <div style={styles.toolbarLeft}>
          <select
            style={styles.select}
            value={selectedPort}
            onChange={(e) => setSelectedPort(e.target.value)}
            disabled={connected}
          >
            <option value="">Select Port</option>
            {ports.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          <button style={styles.iconBtn} onClick={loadPorts} title="Refresh ports">
            ⟳
          </button>

          <select
            style={styles.select}
            value={baudRate}
            onChange={(e) => setBaudRate(Number(e.target.value))}
            disabled={connected}
          >
            {BAUD_RATES.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>

          <select
            style={styles.select}
            value={dataBits}
            onChange={(e) => setDataBits(Number(e.target.value))}
            disabled={connected}
            title="Data Bits"
          >
            {DATA_BITS_OPTIONS.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>

          <select
            style={styles.select}
            value={parity}
            onChange={(e) => setParity(e.target.value)}
            disabled={connected}
            title="Parity"
          >
            {PARITY_OPTIONS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>

          <select
            style={styles.select}
            value={stopBits}
            onChange={(e) => setStopBits(Number(e.target.value))}
            disabled={connected}
            title="Stop Bits"
          >
            {STOP_BITS_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>

          <button
            style={{
              ...styles.connectBtn,
              backgroundColor: connected ? "#d29922" : "#238636",
            }}
            onClick={handleConnect}
          >
            {connected ? "Disconnect" : "Connect"}
          </button>
        </div>

        <div style={styles.toolbarRight}>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={showHex}
              onChange={(e) => setShowHex(e.target.checked)}
            />
            HEX
          </label>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={showAscii}
              onChange={(e) => setShowAscii(e.target.checked)}
            />
            ASCII
          </label>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(e) => setAutoScroll(e.target.checked)}
            />
            Auto-scroll
          </label>
          <button style={styles.clearBtn} onClick={clearData}>
            Clear
          </button>
        </div>
      </div>

      {/* Data Display */}
      <div style={styles.displayArea}>
        <div style={styles.displayHeader}>
          <span style={{ width: 90 }}>Time</span>
          <span style={{ width: 45 }}>Dir</span>
          {showHex && <span style={{ flex: 1 }}>HEX</span>}
          {showAscii && <span style={{ flex: 1 }}>ASCII</span>}
        </div>
        <div style={styles.displayContent}>
          {dataList.map((d, i) => (
            <div
              key={i}
              style={{
                ...styles.dataRow,
                color: d.direction === "tx" ? "#3fb950" : "#58a6ff",
              }}
            >
              <span style={{ width: 90, color: "#8b949e" }}>{d.timestamp}</span>
              <span style={{ width: 45, fontWeight: "bold" }}>
                {d.direction === "tx" ? "↑ TX" : "↓ RX"}
              </span>
              {showHex && (
                <span style={{ flex: 1, fontFamily: "monospace" }}>{d.hex}</span>
              )}
              {showAscii && (
                <span style={{ flex: 1, fontFamily: "monospace" }}>{d.ascii}</span>
              )}
            </div>
          ))}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Send Panel */}
      <div style={styles.sendPanel}>
        <div style={styles.sendTop}>
          {/* History dropdown */}
          <div style={{ position: "relative" }} ref={historyRef}>
            <button
              style={styles.historyBtn}
              onClick={() => setShowHistory(!showHistory)}
              disabled={history.length === 0 || !connected}
              title="Send History"
            >
              History ▼
            </button>
            {showHistory && history.length > 0 && (
              <div style={styles.historyDropdown}>
                {history.map((entry, i) => (
                  <div
                    key={i}
                    style={styles.historyItem}
                    onClick={() => selectHistory(entry)}
                  >
                    {formatHistoryEntry(entry)}
                  </div>
                ))}
              </div>
            )}
          </div>

          <input
            style={styles.sendInput}
            value={sendInput}
            onChange={(e) => setSendInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={sendHex ? "41 42 43" : "Type here..."}
            disabled={!connected}
          />
          <button
            style={styles.sendBtn}
            onClick={handleSend}
            disabled={!connected}
          >
            Send
          </button>
        </div>
        <div style={styles.sendOptions}>
          <label style={styles.radioLabel}>
            <input
              type="radio"
              checked={sendHex}
              onChange={() => setSendHex(true)}
              disabled={!connected}
            />
            Hex
          </label>
          <label style={styles.radioLabel}>
            <input
              type="radio"
              checked={!sendHex}
              onChange={() => setSendHex(false)}
              disabled={!connected}
            />
            ASCII
          </label>
          <select
            style={{ ...styles.select, marginLeft: 16 }}
            value={crlf}
            onChange={(e) => setCrlf(e.target.value)}
            disabled={!connected}
          >
            {CRLF_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    backgroundColor: "#0d1117",
    color: "#e6edf3",
    fontFamily: "system-ui, sans-serif",
    fontSize: 13,
  },
  toolbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "8px 12px",
    backgroundColor: "#161b22",
    borderBottom: "1px solid #30363d",
    gap: 8,
    flexWrap: "wrap",
  },
  toolbarLeft: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  toolbarRight: {
    display: "flex",
    alignItems: "center",
    gap: 12,
  },
  select: {
    backgroundColor: "#0d1117",
    color: "#e6edf3",
    WebkitTextFillColor: "#e6edf3",
    colorScheme: "dark",
    opacity: 1,
    border: "1px solid #30363d",
    borderRadius: 4,
    padding: "4px 6px",
    fontSize: 12,
    height: 28,
  },
  iconBtn: {
    backgroundColor: "transparent",
    border: "1px solid #30363d",
    borderRadius: 4,
    color: "#e6edf3",
    fontSize: 15,
    width: 28,
    height: 28,
    cursor: "pointer",
  },
  connectBtn: {
    color: "#fff",
    border: "none",
    borderRadius: 4,
    padding: "4px 14px",
    fontSize: 12,
    fontWeight: "bold",
    height: 28,
    cursor: "pointer",
  },
  checkLabel: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    color: "#8b949e",
    fontSize: 12,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  clearBtn: {
    backgroundColor: "transparent",
    border: "1px solid #30363d",
    borderRadius: 4,
    color: "#e6edf3",
    padding: "4px 10px",
    fontSize: 12,
    height: 26,
    cursor: "pointer",
  },
  displayArea: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    backgroundColor: "#0d1117",
  },
  displayHeader: {
    display: "flex",
    padding: "6px 12px",
    backgroundColor: "#161b22",
    borderBottom: "1px solid #30363d",
    color: "#8b949e",
    fontSize: 11,
    fontWeight: "bold",
    textTransform: "uppercase",
    letterSpacing: "0.05em",
  },
  displayContent: {
    flex: 1,
    overflow: "auto",
    padding: "4px 0",
  },
  dataRow: {
    display: "flex",
    padding: "2px 12px",
    fontSize: 12,
    lineHeight: "18px",
    fontFamily: "monospace",
    whiteSpace: "nowrap",
  },
  sendPanel: {
    padding: "10px 12px",
    backgroundColor: "#161b22",
    borderTop: "1px solid #30363d",
  },
  sendTop: {
    display: "flex",
    gap: 8,
    marginBottom: 8,
    alignItems: "center",
  },
  historyBtn: {
    backgroundColor: "#21262d",
    color: "#e6edf3",
    border: "1px solid #30363d",
    borderRadius: 4,
    padding: "6px 10px",
    fontSize: 12,
    cursor: "pointer",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  historyDropdown: {
    position: "absolute",
    bottom: "100%",
    left: 0,
    backgroundColor: "#21262d",
    border: "1px solid #30363d",
    borderRadius: 4,
    minWidth: 200,
    maxWidth: 400,
    maxHeight: 300,
    overflowY: "auto",
    zIndex: 100,
    marginBottom: 4,
  },
  historyItem: {
    padding: "6px 10px",
    fontSize: 12,
    fontFamily: "monospace",
    cursor: "pointer",
    borderBottom: "1px solid #30363d",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  sendInput: {
    flex: 1,
    backgroundColor: "#0d1117",
    color: "#e6edf3",
    border: "1px solid #30363d",
    borderRadius: 4,
    padding: "6px 10px",
    fontSize: 13,
    fontFamily: "monospace",
  },
  sendBtn: {
    backgroundColor: "#238636",
    color: "#fff",
    border: "none",
    borderRadius: 4,
    padding: "6px 18px",
    fontSize: 13,
    fontWeight: "bold",
    cursor: "pointer",
    flexShrink: 0,
  },
  sendOptions: {
    display: "flex",
    alignItems: "center",
  },
  radioLabel: {
    display: "flex",
    alignItems: "center",
    gap: 4,
    color: "#8b949e",
    fontSize: 12,
    marginRight: 12,
    cursor: "pointer",
  },
};
