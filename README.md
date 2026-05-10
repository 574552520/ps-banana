# Erect Banana

A Photoshop UXP panel plugin for AI-powered generative fill using the Gemini API.  
Works together with [eb_bridge](https://github.com/junshaonan-spec/eb_bridge) — a local WebSocket bridge that handles API calls and image compositing.

## Features

- **Generative Fill** — select a layer, write a prompt, generate AI fill via Gemini
- **Reference image** — optionally attach a reference photo to guide the generation
- Automatic feathered mask compositing (blends result seamlessly with the original)
- Supports Gemini `imagen-3.0-generate-002` and `gemini-2.0-flash-exp-image-generation-0121`

## Requirements

- Adobe Photoshop 2023 (v24.2) or later
- [eb_bridge](https://github.com/junshaonan-spec/eb_bridge) running locally
- A [Gemini API key](https://aistudio.google.com/app/apikey)

## Installation

### Option A — From Release (recommended)

1. Download `ErectBanana.ccx` from the [Releases](https://github.com/junshaonan-spec/Erect-Banana/releases) page
2. Double-click the `.ccx` file — Photoshop will install it automatically
3. Download `eb_bridge.exe` from the same release and place it anywhere convenient
4. Run `eb_bridge.exe` (it registers itself in Windows Task Scheduler to auto-start)

### Option B — From source

```bash
git clone https://github.com/junshaonan-spec/Erect-Banana
```

In **UXP Developer Tool** (Window → Utilities → UXP Developer Tool):
1. Click **Add Plugin** → select the `erect-banana` folder
2. Click **Load**

## Usage

1. Make sure `eb_bridge.exe` is running (check system tray / Task Scheduler)
2. Open Photoshop and show the **Erect Banana** panel (Plugins menu)
3. Enter your Gemini API key (saved per session)
4. Select a layer or make a selection
5. Write a prompt and click **生成式填充** (Generative Fill)

## Proxy

`eb_bridge` routes Gemini API calls through a local proxy by default (`http://127.0.0.1:10808`).  
If you don't need a proxy, start it with:

```bash
eb_bridge.exe --proxy none
# or set env var:
set EB_PROXY=none && eb_bridge.exe
```

## Building from source

See [eb_bridge README](https://github.com/junshaonan-spec/eb_bridge#building).  
The plugin itself is pure HTML/JS — no build step required.

## License

MIT
