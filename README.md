# Serial Debugger

Serial Debugger is a lightweight desktop application for serial port debugging and embedded development workflows. It is built with Tauri, React, TypeScript, and Rust, combining a modern frontend with a native backend for reliable local device interaction.

## Features

- List, open, and close local serial ports.
- Configure baud rate, data bits, parity, and stop bits.
- Send data as ASCII or hexadecimal bytes.
- Append optional CR, LF, or CRLF line endings.
- View RX and TX traffic with timestamp, hex, and ASCII representations.
- Filter, copy, export, and clear serial logs.
- Repeat-send payloads at a configurable interval.
- Use probe-rs based CMSIS-DAP/debug probe helpers for target connect, reset, flash download, range erase, and full-chip erase.
- Start an MCP server for AI-agent access to selected serial log and debug-probe operations.

## Tech Stack

- Tauri 2
- Rust
- React
- TypeScript
- Vite
- probe-rs

## Project Structure

```text
serialDebugger/
  src/          # React frontend
  public/       # Static frontend assets
  src-tauri/    # Tauri and Rust backend
  package.json  # Frontend scripts and dependencies
```

## Prerequisites

- Node.js and npm
- Rust and Cargo
- Tauri CLI for Cargo (`cargo tauri`)
- Platform-specific Tauri system dependencies

If `cargo tauri` is not available, install the Tauri CLI for Tauri 2:

```bash
cargo install tauri-cli --version "^2"
```

## Development

Install frontend dependencies:

```bash
npm install
```

Run the desktop app in development mode:

```bash
cargo tauri dev
```

The Vite development server is configured to use port `1420`, matching `src-tauri/tauri.conf.json`.

## Build

Build the frontend only:

```bash
npm run build
```

Build the full Tauri application:

```bash
cargo tauri build
```

On Linux, the Tauri build can produce DEB, RPM, and AppImage bundles depending on the local environment.

## Scripts

```bash
npm run dev      # Start the Vite dev server
npm run build    # Type-check and build the frontend
npm run lint     # Run ESLint
npm run preview  # Preview the production frontend build
npm run tauri    # Run the Cargo Tauri CLI
```

## License

BSD 3-Clause
