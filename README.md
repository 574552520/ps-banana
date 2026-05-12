# PS Banana

Photoshop generative-fill plugin and its local bridge source code.

## Directory Layout

```text
plugin/   Photoshop UXP plugin source.
bridge/   Rust source for eb_bridge.exe.
```

## Install For Use

1. Copy `plugin/` to Photoshop's Plug-ins folder and rename it if desired:

   ```text
   Adobe Photoshop 2026/Plug-ins/Erect-Banana
   ```

2. Build or copy `eb_bridge.exe` to a stable path, for example:

   ```text
   C:\Users\<you>\Downloads\eb_bridge.exe
   ```

3. Start `eb_bridge.exe` once before using the plugin, or add it to Windows auto-start.

The plugin connects to:

```text
ws://localhost:18080
```

The bridge calls Lingke:

```text
https://lingkeapi.com
```

## Build The Bridge

Install Rust first, then run:

```powershell
cd bridge
cargo build --release
```

The executable will be:

```text
bridge/target/release/eb_bridge.exe
```

If Windows cannot find the MSVC linker, install Visual Studio Build Tools with the C++ workload.

## Development Notes

- Edit Photoshop panel code in `plugin/main.js` and UI in `plugin/index.html`.
- Edit the local bridge in `bridge/src/main.rs`.
- Keep `plugin/manifest.json` network permissions in sync with the WebSocket/API URLs.
- Do not commit `bridge/target/`; it is a build output directory.
- `eb_bridge.exe` should normally have only one running process.

## Auto Start

For a user-level Windows auto-start entry, set:

```text
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
ErectBanana_Bridge = "C:\path\to\eb_bridge.exe"
```

This starts the bridge after Windows login. The plugin can then connect when Photoshop opens.
