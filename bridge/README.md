# eb_bridge

Local WebSocket bridge for the [Erect Banana](https://github.com/junshaonan-spec/Erect-Banana) Photoshop plugin.  
Runs as a background process on Windows, listens on `ws://localhost:18080`, and handles:

- Gemini API image generation (upload → generate → download)
- Feathered mask compositing (blends AI result with original background)
- Photoshop watchdog (auto-exits when PS closes)
- Windows Task Scheduler registration (auto-starts with PS)

## Download

Grab the latest `eb_bridge.exe` from the [Releases](https://github.com/junshaonan-spec/eb_bridge/releases) page.

## Running

```bash
# Default (uses proxy at http://127.0.0.1:10808)
eb_bridge.exe

# Custom proxy
eb_bridge.exe --proxy http://127.0.0.1:7890

# No proxy (direct connection)
eb_bridge.exe --proxy none

# Via environment variable
set EB_PROXY=none
eb_bridge.exe
```

On first run it registers a Windows Task Scheduler task to auto-start whenever Photoshop launches.

## Building

Requires [Rust](https://rustup.rs/) stable and the MSVC toolchain.

```bash
git clone https://github.com/junshaonan-spec/eb_bridge
cd eb_bridge
cargo build --release
# Binary: target/release/eb_bridge.exe
```

For a release build without a console window, add this to the top of `src/main.rs`:

```rust
#![windows_subsystem = "windows"]
```

## Protocol

Communicates over WebSocket with JSON messages.

**Inbound (plugin → bridge):**

```json
{ "type": "fill", "apiKey": "...", "prompt": "...", "sendPath": "C:\\...\\image.png", ... }
{ "type": "ping" }
```

**Outbound (bridge → plugin):**

```json
{ "type": "progress", "step": "upload", "detail": "上传图片..." }
{ "type": "done", "compositePath": "C:\\...\\result.png" }
{ "type": "error", "message": "..." }
{ "type": "pong" }
```

## License

MIT
