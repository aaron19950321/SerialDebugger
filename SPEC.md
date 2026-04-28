# Serial Debugger - Tauri Serial Port Assistant

## 1. Project Overview
- **Name**: serial-debugger
- **Type**: Desktop Application (Tauri + React + TypeScript)
- **Core**: Serial port debugging assistant — connect to serial ports, send/receive data with hex string and ASCII display
- **Target**: Embedded developers, hardware debug engineers

## 2. UI/UX Specification

### Layout Structure
- **Single Window**: 900×650 default, resizable, min 700×500
- **3 Sections**: Top (toolbar), Center (data display), Bottom (send panel)

```
┌──────────────────────────────────────────────────────────────┐
│  Toolbar: Port | Baud | DataBits | Parity | StopBits | Conn │
│  [x] Show HEX  [x] Show ASCII  [x] Auto-scroll  [Clear]    │
├──────────────────────────────────────────────────────────────┤
│                                                              │
│  Data Display Area (scrollable, monospace)                   │
│  - Timestamp | Direction | HEX | ASCII                      │
│                                                              │
├──────────────────────────────────────────────────────────────┤
│  Send: [History▼] [Input] [Hex/ASCII] [CRLF] [Send]        │
└──────────────────────────────────────────────────────────────┘
```

### Visual Design
- **Theme**: Dark mode — terminal/hacker aesthetic
- **Colors**:
  - Background: `#0d1117`
  - Panel bg: `#161b22`
  - Border: `#30363d`
  - Text primary: `#e6edf3`
  - Text muted: `#8b949e`
  - Accent green (TX): `#3fb950`
  - Accent blue (RX): `#58a6ff`
  - Accent orange (error): `#d29922`
  - Button primary: `#238636`
- **Typography**:
  - UI: system-ui, 13px
  - Data display: JetBrains Mono / Consolas / monospace, 12px
- **Spacing**: 8px base unit, 12px padding, 4px gap

### Components
- **Toolbar**: port dropdown, baud dropdown, data bits dropdown, parity dropdown, stop bits dropdown, connect button
- **Display toggles**: Show HEX checkbox, Show ASCII checkbox, Auto-scroll checkbox, Clear button
- **Data display**: scrollable area, colored TX/RX rows with timestamp, HEX+ASCII columns (toggleable)
- **Send panel**: history dropdown, input field, hex/ASCII radio, CR/LF dropdown, send button

## 3. Functional Specification

### Serial Port Configuration
- **Port**: dropdown list, refresh button
- **Baud rate**: 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600
- **Data bits**: 5, 6, 7, 8 (default: 8)
- **Parity**: None, Odd, Even (default: None)
- **Stop bits**: 1, 1.5, 2 (default: 1)
- Connect / Disconnect with status indicator

### Data Reception
- Display received bytes in real-time
- **HEX column**: `41 42 43` (space-separated byte pairs) — toggleable
- **ASCII column**: printable chars shown, non-printable as `·` — toggleable
- **Timestamp**: `HH:MM:SS.mmm`
- **Direction indicator**: `↑ TX` (green) / `↓ RX` (blue)
- Auto-scroll to bottom (toggleable)
- Clear display button

### Data Sending
- **Send history**: dropdown showing last 20 sent commands, click to reuse
- **Hex String mode**: input like `41 42 43` or `414243` → sends raw bytes
- **ASCII mode**: raw string sent as-is
- CR/LF append option (None / CR / LF / CRLF)
- Send on Enter key

### Architecture
- **Rust backend**: `serialport` crate with native OS serial support
- **Frontend**: React + TypeScript + Vite
- **State**: Rust-side port state, frontend reactive state via Tauri events
- **Events**: `serial:data` (RX/TX data), `serial:closed` (port disconnected)

## 4. Acceptance Criteria
- [x] App launches without errors
- [x] Serial port list populates on load and on refresh
- [x] Can connect to a valid serial port with configurable 8N1
- [x] RX data displays with HEX + ASCII columns and timestamp
- [x] TX data shows with `↑ TX` prefix in green
- [x] Hex string sending works (e.g., `41 42 43` → `ABC`)
- [x] ASCII sending works
- [x] CR/LF append option works
- [x] Clear button wipes display
- [x] Auto-scroll keeps latest data visible
- [ ] HEX display can be toggled on/off
- [ ] ASCII display can be toggled on/off
- [ ] Send history dropdown with last 20 entries
- [ ] Port configuration: data bits (5-8), parity (None/Odd/Even), stop bits (1/1.5/2)
