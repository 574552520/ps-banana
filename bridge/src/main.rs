// eb_bridge/src/main.rs
// Erect Banana Bridge - WebSocket server for Photoshop UXP plugin
//
// Functions:
//   - WebSocket server on 127.0.0.1:18080
//   - Gemini API: upload image, generate, download result
//   - compositeWithAlpha: feather blend mask + result
//   - Monitor Photoshop PID, auto-exit when PS closes
//   - First run: register Windows Task Scheduler for auto-start

// NOTE: #![windows_subsystem = "windows"] removed for development.
// Add it back only for final release build so console stays visible during dev.

use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use image::{imageops::FilterType, DynamicImage, GenericImageView, ImageFormat, RgbaImage};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Cursor,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::Mutex, time::sleep};
use tokio_tungstenite::{accept_async, tungstenite::Message};
use tracing::{error, info, warn};
use uuid::Uuid;

// ── Constants ────────────────────────────────────────────────────────────────
const WS_PORT: u16 = 18080;
const GEMINI_BASE: &str = "https://generativelanguage.googleapis.com";
const LINGKE_BASE: &str = "https://lingkeapi.com";
const PS_EXE_NAME: &str = "photoshop.exe";

/// Proxy URL resolution (priority order):
///   1. CLI:     eb_bridge.exe --proxy http://... (or --proxy none)
///   2. Env var: EB_PROXY=http://...
///   3. Windows system proxy (HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings)
///   4. No proxy (direct connection)
fn get_proxy_url() -> Option<String> {
    // 1. CLI argument
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--proxy") {
        if let Some(val) = args.get(i + 1) {
            if val == "none" || val.is_empty() {
                return None;
            }
            return Some(val.clone());
        }
    }
    // 2. Environment variable
    if let Ok(val) = std::env::var("EB_PROXY") {
        if val == "none" || val.is_empty() {
            return None;
        }
        return Some(val);
    }
    // 3. Windows system proxy (same source as IE/Edge/Chrome)
    #[cfg(target_os = "windows")]
    if let Some(url) = read_windows_system_proxy() {
        return Some(url);
    }
    // 4. No proxy
    None
}

/// Read the Windows system proxy from the registry.
/// Returns Some("http://host:port") if proxy is enabled, None otherwise.
#[cfg(target_os = "windows")]
fn read_windows_system_proxy() -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
    };

    unsafe {
        let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\0"
            .encode_utf16()
            .collect();
        let mut hkey = windows::Win32::System::Registry::HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            0,
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }

        // Check ProxyEnable (DWORD)
        let enable_name: Vec<u16> = "ProxyEnable\0".encode_utf16().collect();
        let mut enable: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let _ = RegQueryValueExW(
            hkey,
            PCWSTR(enable_name.as_ptr()),
            None,
            None,
            Some(&mut enable as *mut u32 as *mut u8),
            Some(&mut size),
        );
        if enable == 0 {
            let _ = RegCloseKey(hkey);
            return None;
        }

        // Read ProxyServer (REG_SZ)
        let server_name: Vec<u16> = "ProxyServer\0".encode_utf16().collect();
        let mut buf = vec![0u16; 512];
        let mut buf_size = (buf.len() * 2) as u32;
        let mut reg_type = REG_SZ;
        let ok = RegQueryValueExW(
            hkey,
            PCWSTR(server_name.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut buf_size),
        );
        let _ = RegCloseKey(hkey);

        if ok.is_err() {
            return None;
        }
        let len = (buf_size / 2) as usize;
        let proxy_str = String::from_utf16_lossy(&buf[..len.saturating_sub(1)]);
        if proxy_str.is_empty() {
            return None;
        }

        // ProxyServer can be "host:port" or "http=host:port;https=host:port;..."
        // Extract the http entry, or use the whole string if no protocol prefix
        let url = if proxy_str.contains('=') {
            proxy_str
                .split(';')
                .find(|s| s.starts_with("http="))
                .map(|s| s.trim_start_matches("http=").to_string())
                .unwrap_or_else(|| proxy_str.split(';').next().unwrap_or("").to_string())
        } else {
            proxy_str.clone()
        };

        if url.is_empty() {
            return None;
        }
        // Ensure it has a scheme
        if url.starts_with("http://") || url.starts_with("https://") {
            Some(url)
        } else {
            Some(format!("http://{}", url))
        }
    }
}

// ── Message types ─────────────────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum InMsg {
    Fill(FillTask),
    Ping,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FillTask {
    task_id: Option<String>,
    provider: Option<String>,
    api_base: Option<String>,
    api_key: String,
    prompt: String,
    model: Option<String>,
    image_size: Option<String>,
    send_path: String,
    feather_px: Option<u32>,
    // crop coords in world space (original document pixel space)
    crop_left: Option<u32>,
    crop_top: Option<u32>,
    crop_w: Option<u32>,
    crop_h: Option<u32>,
    doc_w: Option<u32>,
    doc_h: Option<u32>,
    ref_path: Option<String>,
    ref_paths: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum OutMsg {
    Pong,
    Progress {
        task_id: Option<String>,
        step: String,
        detail: Option<String>,
    },
    Done {
        task_id: Option<String>,
        composite_path: String,
    },
    Error {
        task_id: Option<String>,
        message: String,
    },
}

fn out(msg: &OutMsg) -> Message {
    Message::Text(serde_json::to_string(msg).unwrap().into())
}

// ── HTTP client with proxy ────────────────────────────────────────────────────
fn make_client() -> Result<Client> {
    let mut builder = Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_secs(600));
    if let Some(proxy_url) = get_proxy_url() {
        builder = builder.proxy(reqwest::Proxy::all(&proxy_url)?);
        info!("Using proxy: {}", proxy_url);
    } else {
        info!("No proxy configured — connecting directly");
    }
    Ok(builder.build()?)
}

// ── Gemini: upload file ───────────────────────────────────────────────────────
async fn upload_file(client: &Client, path: &str, api_key: &str) -> Result<String> {
    let file_bytes = tokio::fs::read(path).await?;
    let file_name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image.png")
        .to_string();

    let boundary = Uuid::new_v4().to_string().replace('-', "");
    let meta = serde_json::to_vec(&json!({
        "file": { "display_name": file_name }
    }))?;

    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
            boundary
        )
        .as_bytes(),
    );
    body.extend_from_slice(&meta);
    body.extend_from_slice(
        format!("\r\n--{}\r\nContent-Type: image/png\r\n\r\n", boundary).as_bytes(),
    );
    body.extend_from_slice(&file_bytes);
    body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());

    let url = format!(
        "{}/upload/v1beta/files?uploadType=multipart&key={}",
        GEMINI_BASE, api_key
    );

    let resp = client
        .post(&url)
        .header(
            "Content-Type",
            format!("multipart/related; boundary={}", boundary),
        )
        .body(body)
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow!(
            "Upload failed HTTP {}: {}",
            status,
            &body[..body.len().min(300)]
        ));
    }

    let json: Value = resp.json().await?;
    let uri = json["file"]["uri"]
        .as_str()
        .ok_or_else(|| anyhow!("No URI in upload response: {}", json))?
        .to_string();

    info!("Upload done -> {}", uri);
    Ok(uri)
}

// ── Gemini: delete file ───────────────────────────────────────────────────────
async fn delete_file(client: &Client, uri: &str, api_key: &str) {
    let name = uri.split("/files/").last().unwrap_or("");
    let url = format!("{}/v1beta/files/{}?key={}", GEMINI_BASE, name, api_key);
    if let Err(e) = client.delete(&url).send().await {
        warn!("Delete file skipped: {}", e);
    }
}

// ── Gemini: generate image ────────────────────────────────────────────────────
#[allow(dead_code)]
async fn call_gemini(
    client: &Client,
    api_key: &str,
    prompt: &str,
    img_uri: &str,
    model: &str,
    image_size: &str,
) -> Result<Vec<u8>> {
    let payload = json!({
        "contents": [{
            "role": "user",
            "parts": [
                { "text": format!(
                    "You are a professional photo retouching AI.\nTASK: {}\n\nThe image has transparent areas (background outside the subject).\nEdit ONLY the subject as instructed.\nKeep the overall composition, lighting, and shadows natural.\nOutput EXACT SAME PIXEL DIMENSIONS as input. Return ONLY the image, no text.",
                    prompt
                )},
                { "file_data": { "mime_type": "image/png", "file_uri": img_uri }}
            ]
        }],
        "safetySettings": [
            {"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_HATE_SPEECH", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_SEXUALLY_EXPLICIT", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_DANGEROUS_CONTENT", "threshold": "BLOCK_NONE"}
        ],
        "generationConfig": {
            "responseModalities": ["IMAGE", "TEXT"],
            "imageConfig": { "imageSize": image_size }
        }
    });

    let url = format!(
        "{}/v1beta/models/{}:streamGenerateContent?alt=sse&key={}",
        GEMINI_BASE, model, api_key
    );

    let mut last_err: Option<anyhow::Error> = None;

    for attempt in 1u32..=3 {
        info!(
            "Gemini request {}/3 model={} size={}",
            attempt, model, image_size
        );

        let resp = match client.post(&url).json(&payload).send().await {
            Ok(r) => r,
            Err(e) => {
                warn!("Request error attempt {}: {}", attempt, e);
                last_err = Some(e.into());
                sleep(Duration::from_secs(15 * attempt as u64)).await;
                continue;
            }
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let msg = format!("HTTP {}: {}", status, &body[..body.len().min(300)]);
            warn!("Gemini error attempt {}: {}", attempt, msg);
            last_err = Some(anyhow!(msg));
            if matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504) && attempt < 3 {
                sleep(Duration::from_secs(15 * attempt as u64)).await;
                continue;
            }
            break;
        }

        let text = resp.text().await?;
        let mut raw_img: Option<Vec<u8>> = None;

        for line in text.lines() {
            let line = line.trim();
            if !line.starts_with("data: ") {
                continue;
            }
            let data = &line[6..];
            if data == "[DONE]" || data.is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let parts = obj["candidates"][0]["content"]["parts"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for p in parts {
                let d = p.get("inline_data").or_else(|| p.get("inlineData"));
                if let Some(d) = d {
                    let mime = d["mime_type"]
                        .as_str()
                        .or_else(|| d["mimeType"].as_str())
                        .unwrap_or("");
                    if mime.starts_with("image/") {
                        if let Some(b64) = d["data"].as_str() {
                            if let Ok(bytes) = B64.decode(b64) {
                                raw_img = Some(bytes);
                                break;
                            }
                        }
                    }
                }
            }
            if raw_img.is_some() {
                break;
            }
        }

        if let Some(img) = raw_img {
            return Ok(img);
        }

        last_err = Some(anyhow!("Gemini returned no image"));
        if attempt < 3 {
            sleep(Duration::from_secs(15 * attempt as u64)).await;
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("Gemini failed after 3 attempts")))
}

// ── Image resize ──────────────────────────────────────────────────────────────
fn resize_to_match(result_bytes: &[u8], target_w: u32, target_h: u32) -> Result<Vec<u8>> {
    let img = image::load_from_memory(result_bytes)?;
    let (rw, rh) = img.dimensions();
    let img = if (rw, rh) != (target_w, target_h) {
        info!("Resizing {}x{} -> {}x{}", rw, rh, target_w, target_h);
        img.resize_exact(target_w, target_h, FilterType::Lanczos3)
    } else {
        img
    };
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)?;
    Ok(buf.into_inner())
}

// ── compositeWithAlpha ────────────────────────────────────────────────────────
// Ported from module.cpp
// mask_path:   nano_send.png  (RGBA, alpha = selection shape)
// result_path: nano_out.png   (RGBA, Gemini result, same canvas size)
// out_path:    nano_composite.png
// feather_px:  feather radius
// ── Crop image ───────────────────────────────────────────────────────────────
#[allow(dead_code)]
fn image_inline_part(path: &str) -> Result<Value> {
    let bytes = std::fs::read(path)?;
    let mime_type = match Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "image/png",
    };
    Ok(json!({
        "inline_data": {
            "mime_type": mime_type,
            "data": B64.encode(bytes)
        }
    }))
}

fn extract_image_from_parts(parts: &[Value]) -> Option<Vec<u8>> {
    for p in parts {
        let Some(d) = p.get("inline_data").or_else(|| p.get("inlineData")) else {
            continue;
        };
        let mime = d["mime_type"]
            .as_str()
            .or_else(|| d["mimeType"].as_str())
            .unwrap_or("");
        if !mime.starts_with("image/") {
            continue;
        }
        let Some(b64) = d["data"].as_str() else {
            continue;
        };
        if let Ok(bytes) = B64.decode(b64) {
            if !bytes.is_empty() {
                return Some(bytes);
            }
        }
    }
    None
}

fn extract_image_from_response_text(text: &str) -> Option<Vec<u8>> {
    if let Ok(v) = serde_json::from_str::<Value>(text) {
        if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
            if let Some(bytes) = extract_image_from_parts(parts) {
                return Some(bytes);
            }
        }
    }

    for line in text.lines() {
        let line = line.trim();
        let data = line.strip_prefix("data: ").unwrap_or(line);
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
            if let Some(bytes) = extract_image_from_parts(parts) {
                return Some(bytes);
            }
        }
    }
    None
}

async fn call_lingke_with_ref(
    client: &Client,
    api_base: &str,
    api_key: &str,
    prompt: &str,
    send_path: &str,
    ref_paths: &[String],
    model: &str,
    image_size: &str,
) -> Result<Vec<u8>> {
    let ref_count = ref_paths.iter().filter(|p| !p.is_empty()).take(4).count();
    let prompt_text = if ref_count == 1 {
        format!("Image 1 is the area to be edited (selection with alpha mask). Image 2 is a reference image. Please use the reference image to guide the generation and fill Image 1's selection area accordingly. User instruction: {}", prompt)
    } else if ref_count > 1 {
        format!("Image 1 is the area to be edited (selection with alpha mask). Images 2-{} are reference images. Please use the reference images to guide the generation and fill Image 1's selection area accordingly. User instruction: {}", ref_count + 1, prompt)
    } else {
        prompt.to_string()
    };

    let mut parts_json = vec![json!({ "text": prompt_text }), image_inline_part(send_path)?];
    for rp in ref_paths.iter().filter(|p| !p.is_empty()).take(4) {
        parts_json.push(image_inline_part(rp)?);
    }
    info!(
        "Lingke parts prepared: text + main image + {} refs ({} total parts)",
        ref_count,
        parts_json.len()
    );

    let body = json!({
        "contents": [{ "role": "user", "parts": parts_json }],
        "generationConfig": {
            "responseModalities": ["TEXT", "IMAGE"],
            "imageConfig": { "imageSize": image_size }
        }
    });
    let base = api_base.trim_end_matches('/');
    let url = format!("{}/v1beta/models/{}:generateContent", base, model);
    let mut last_err: Option<anyhow::Error> = None;

    for attempt in 1u32..=3 {
        info!(
            "Lingke request {}/3 model={} size={}",
            attempt, model, image_size
        );
        let resp = client
            .post(&url)
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await;

        match resp {
            Err(e) => {
                warn!("Lingke request error attempt {}: {}", attempt, e);
                last_err = Some(anyhow!("{}", e));
            }
            Ok(r) => {
                let status = r.status();
                let text = r.text().await.unwrap_or_default();
                if status.is_success() {
                    if let Some(bytes) = extract_image_from_response_text(&text) {
                        return Ok(bytes);
                    }
                    last_err = Some(anyhow!("Lingke returned no image"));
                    warn!("Lingke returned no image attempt {}", attempt);
                } else {
                    let msg = format!("HTTP {}: {}", status, &text[..text.len().min(500)]);
                    warn!("Lingke error attempt {}: {}", attempt, msg);
                    last_err = Some(anyhow!(msg));
                    if !matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504) {
                        break;
                    }
                }
            }
        }

        if attempt < 3 {
            sleep(Duration::from_secs(15 * attempt as u64)).await;
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("Lingke failed after 3 attempts")))
}

#[allow(dead_code)]
fn crop_image(src_path: &str, dst_path: &str, x: u32, y: u32, w: u32, h: u32) -> Result<()> {
    let img = image::open(src_path)?.to_rgba8();
    let (iw, ih) = img.dimensions();
    let x2 = (x + w).min(iw);
    let y2 = (y + h).min(ih);
    let cw = x2 - x;
    let ch = y2 - y;
    let mut cropped = RgbaImage::new(cw, ch);
    for cy in 0..ch {
        for cx in 0..cw {
            let p = img.get_pixel(x + cx, y + cy);
            cropped.put_pixel(cx, cy, *p);
        }
    }
    DynamicImage::ImageRgba8(cropped).save(dst_path)?;
    info!("Cropped {}x{} from ({},{}) -> {}", cw, ch, x, y, dst_path);
    Ok(())
}

fn composite_with_alpha(
    mask_path: &str,
    result_path: &str,
    out_path: &str,
    crop_left: u32,
    crop_top: u32,
    doc_w: u32,
    doc_h: u32,
) -> Result<()> {
    let mask_img = image::open(mask_path)?.to_rgba8();
    let result_img = image::open(result_path)?.to_rgba8();
    let (cw, ch) = mask_img.dimensions();
    let (rw, rh) = result_img.dimensions();
    if cw != rw || ch != rh {
        return Err(anyhow!(
            "Size mismatch mask={}x{} result={}x{}",
            cw,
            ch,
            rw,
            rh
        ));
    }
    let feather_f = ((cw.min(ch) as f32) * 0.02).max(20.0);
    let n = (cw * ch) as usize;
    let mask_pixels = mask_img.as_raw();
    let result_pixels = result_img.as_raw();
    let mut dist = vec![feather_f; n];
    for y in 0..ch {
        let mut d = 0.0f32;
        for x in 0..cw {
            let i = (y * cw + x) as usize;
            if mask_pixels[i * 4 + 3] < 128 {
                d = 0.0;
            } else {
                d += 1.0;
            }
            if d < dist[i] {
                dist[i] = d;
            }
        }
    }
    for y in 0..ch {
        let mut d = 0.0f32;
        for x in (0..cw).rev() {
            let i = (y * cw + x) as usize;
            if mask_pixels[i * 4 + 3] < 128 {
                d = 0.0;
            } else {
                d += 1.0;
            }
            if d < dist[i] {
                dist[i] = d;
            }
        }
    }
    for x in 0..cw {
        let mut d = 0.0f32;
        for y in 0..ch {
            let i = (y * cw + x) as usize;
            if mask_pixels[i * 4 + 3] < 128 {
                d = 0.0;
            } else {
                d += 1.0;
            }
            if d < dist[i] {
                dist[i] = d;
            }
        }
    }
    for x in 0..cw {
        let mut d = 0.0f32;
        for y in (0..ch).rev() {
            let i = (y * cw + x) as usize;
            if mask_pixels[i * 4 + 3] < 128 {
                d = 0.0;
            } else {
                d += 1.0;
            }
            if d < dist[i] {
                dist[i] = d;
            }
        }
    }
    let mut output = RgbaImage::new(doc_w, doc_h);
    for cy in 0..ch {
        for cx in 0..cw {
            let ci = (cy * cw + cx) as usize;
            let ma = mask_pixels[ci * 4 + 3] as f32 / 255.0;
            if ma < 0.01 {
                continue;
            }
            let t = (dist[ci] / feather_f).min(1.0);
            let fa = (ma * t * t * (3.0 - 2.0 * t) * 255.0 + 0.5) as u8;
            let wx = crop_left + cx;
            let wy = crop_top + cy;
            if wx >= doc_w || wy >= doc_h {
                continue;
            }
            let op = output.as_mut();
            let oi = (wy * doc_w + wx) as usize;
            op[oi * 4] = result_pixels[ci * 4];
            op[oi * 4 + 1] = result_pixels[ci * 4 + 1];
            op[oi * 4 + 2] = result_pixels[ci * 4 + 2];
            op[oi * 4 + 3] = fa;
        }
    }
    DynamicImage::ImageRgba8(output).save(out_path)?;
    info!(
        "Composite OK crop={}x{}@({},{}) canvas={}x{} feather={:.0}px",
        cw, ch, crop_left, crop_top, doc_w, doc_h, feather_f
    );
    Ok(())
}

async fn call_gemini_with_ref(
    client: &Client,
    api_key: &str,
    prompt: &str,
    img_uri: &str,
    ref_uri: Option<&str>,
    model: &str,
    image_size: &str,
) -> Result<Vec<u8>> {
    let mut parts_json =
        vec![serde_json::json!({ "fileData": { "mimeType": "image/png", "fileUri": img_uri } })];
    if let Some(ru) = ref_uri {
        parts_json
            .push(serde_json::json!({ "fileData": { "mimeType": "image/png", "fileUri": ru } }));
        parts_json.push(serde_json::json!({ "text": format!("Image 1 is the area to be edited (selection with alpha mask). Image 2 is a reference image. Please use the reference image to guide the generation and fill Image 1's selection area accordingly. User instruction: {}", prompt) }));
    } else {
        parts_json.push(serde_json::json!({ "text": prompt }));
    }

    let mut last_err: Option<anyhow::Error> = None;
    for attempt in 1u32..=3 {
        info!(
            "Gemini request {}/3 model={} size={}",
            attempt, model, image_size
        );
        let body = serde_json::json!({
            "contents": [{ "parts": parts_json }],
            "generationConfig": {
                "responseModalities": ["IMAGE", "TEXT"],
                "imageConfig": { "imageSize": image_size }
            }
        });
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:streamGenerateContent?alt=sse&key={}",
            model, api_key
        );
        let resp = client.post(&url).json(&body).send().await;
        match resp {
            Err(e) => {
                warn!("Request error attempt {}: {}", attempt, e);
                last_err = Some(anyhow!("{}", e));
                if attempt < 3 {
                    tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                }
            }
            Ok(r) => {
                let status = r.status();
                let text = r.text().await.unwrap_or_default();
                if !status.is_success() {
                    warn!(
                        "Gemini error attempt {}: HTTP {}: {}",
                        attempt, status, text
                    );
                    last_err = Some(anyhow!("HTTP {} {}", status, text));
                    if attempt < 3 {
                        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                    }
                    continue;
                }
                // Parse SSE for image data
                for line in text.lines() {
                    let line = line.trim_start_matches("data: ");
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                        if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
                            for p in parts {
                                if let Some(mime) = p["inlineData"]["mimeType"].as_str() {
                                    if mime.starts_with("image/") {
                                        if let Some(b64) = p["inlineData"]["data"].as_str() {
                                            if let Ok(bytes) =
                                                base64::engine::general_purpose::STANDARD
                                                    .decode(b64)
                                            {
                                                if !bytes.is_empty() {
                                                    return Ok(bytes);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                warn!("No image in response attempt {}", attempt);
                last_err = Some(anyhow!("No image in response"));
                if attempt < 3 {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow!("Gemini failed after 3 attempts")))
}

async fn run_fill<F>(task: FillTask, mut progress: F) -> Result<String>
where
    F: FnMut(OutMsg) + Send,
{
    let client = make_client()?;
    let task_id = task
        .task_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string().replace('-', ""));
    let model = task
        .model
        .unwrap_or_else(|| "gemini-3.1-flash-image-preview".to_string());
    let provider = task.provider.as_deref().unwrap_or("gemini");
    let api_base = task.api_base.as_deref().unwrap_or(LINGKE_BASE);
    let image_size = task.image_size.unwrap_or_else(|| "2K".to_string());
    let feather_px = task.feather_px.unwrap_or(10);

    let send_path = PathBuf::from(&task.send_path);
    let data_dir = send_path
        .parent()
        .ok_or_else(|| anyhow!("Cannot get parent of send_path"))?;
    let safe_task_id: String = task_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let out_path = data_dir.join(format!("eb_{}_out.png", safe_task_id));
    let composite_path = data_dir.join(format!("eb_{}_composite.png", safe_task_id));

    // Step 1: JS sends pre-cropped image — use directly
    let crop_left = task.crop_left.unwrap_or(0);
    let crop_top = task.crop_top.unwrap_or(0);
    let doc_w = task.doc_w.unwrap_or(0);
    let doc_h = task.doc_h.unwrap_or(0);
    let (sw, sh) = image::open(&send_path)?.dimensions();
    info!("Send image: {}x{} at ({},{})", sw, sh, crop_left, crop_top);

    let raw_result = if provider.eq_ignore_ascii_case("lingke") {
        progress(OutMsg::Progress {
            task_id: Some(task_id.clone()),
            step: "uploading".to_string(),
            detail: Some(format!("Preparing {}x{} crop", sw, sh)),
        });
        progress(OutMsg::Progress {
            task_id: Some(task_id.clone()),
            step: "generating".to_string(),
            detail: Some(format!("Calling Lingke {}...", model)),
        });
        let mut ref_paths = task.ref_paths.clone().unwrap_or_default();
        if ref_paths.is_empty() {
            if let Some(ref_path) = task.ref_path.clone() {
                if !ref_path.is_empty() {
                    ref_paths.push(ref_path);
                }
            }
        }
        call_lingke_with_ref(
            &client,
            api_base,
            &task.api_key,
            &task.prompt,
            &task.send_path,
            &ref_paths,
            &model,
            &image_size,
        )
        .await?
    } else {
        // Step 2: Upload
        progress(OutMsg::Progress {
            task_id: Some(task_id.clone()),
            step: "uploading".to_string(),
            detail: Some(format!("Uploading {}x{} crop", sw, sh)),
        });
        let img_uri = upload_file(&client, &task.send_path, &task.api_key).await?;

        // Upload ref image if provided
        let ref_uri = if let Some(ref rp) = task.ref_path {
            if !rp.is_empty() {
                progress(OutMsg::Progress {
                    task_id: Some(task_id.clone()),
                    step: "uploading".to_string(),
                    detail: Some("Uploading reference image".to_string()),
                });
                Some(upload_file(&client, rp, &task.api_key).await?)
            } else {
                None
            }
        } else {
            None
        };

        // Step 3: Generate
        progress(OutMsg::Progress {
            task_id: Some(task_id.clone()),
            step: "generating".to_string(),
            detail: Some(format!("Calling Gemini {}...", model)),
        });
        let raw_result = call_gemini_with_ref(
            &client,
            &task.api_key,
            &task.prompt,
            &img_uri,
            ref_uri.as_deref(),
            &model,
            &image_size,
        )
        .await;
        delete_file(&client, &img_uri, &task.api_key).await;
        if let Some(ref ru) = ref_uri {
            delete_file(&client, ru, &task.api_key).await;
        }
        raw_result?
    };

    // Step 4: Resize result to match send image
    progress(OutMsg::Progress {
        task_id: Some(task_id.clone()),
        step: "resizing".to_string(),
        detail: None,
    });
    let result_bytes = resize_to_match(&raw_result, sw, sh)?;
    tokio::fs::write(&out_path, &result_bytes).await?;
    info!(
        "Result saved: {} ({} KB)",
        out_path.display(),
        result_bytes.len() / 1024
    );

    // Step 5: Composite
    progress(OutMsg::Progress {
        task_id: Some(task_id),
        step: "compositing".to_string(),
        detail: Some(format!("crop={}x{}@({},{})", sw, sh, crop_left, crop_top)),
    });
    let mask_str = send_path.to_string_lossy().to_string();
    let out_str = out_path.to_string_lossy().to_string();
    let comp_str = composite_path.to_string_lossy().to_string();
    let fdw = if doc_w > 0 { doc_w } else { sw };
    let fdh = if doc_h > 0 { doc_h } else { sh };
    tokio::task::spawn_blocking(move || {
        composite_with_alpha(
            &mask_str, &out_str, &comp_str, crop_left, crop_top, fdw, fdh,
        )
    })
    .await??;

    Ok(composite_path.to_string_lossy().to_string())
}

// ── WebSocket handler ─────────────────────────────────────────────────────────
async fn handle_connection(stream: tokio::net::TcpStream) {
    let ws = match accept_async(stream).await {
        Ok(ws) => ws,
        Err(e) => {
            error!("WS handshake failed: {}", e);
            return;
        }
    };
    info!("Client connected");

    let (write, mut read) = ws.split();
    let write = Arc::new(Mutex::new(write));

    while let Some(msg) = read.next().await {
        let msg = match msg {
            Ok(m) => m,
            Err(e) => {
                warn!("WS read error: {}", e);
                break;
            }
        };

        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            _ => continue,
        };

        let parsed: InMsg = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(e) => {
                warn!("Parse error: {}", e);
                let _ = write
                    .lock()
                    .await
                    .send(out(&OutMsg::Error {
                        task_id: None,
                        message: format!("Parse error: {}", e),
                    }))
                    .await;
                continue;
            }
        };

        match parsed {
            InMsg::Ping => {
                let _ = write.lock().await.send(out(&OutMsg::Pong)).await;
            }
            InMsg::Fill(task) => {
                let task_id = task.task_id.clone();
                let write_clone = Arc::clone(&write);
                tokio::spawn(async move {
                    let send = |msg: OutMsg| {
                        let w = Arc::clone(&write_clone);
                        async move {
                            let _ = w.lock().await.send(out(&msg)).await;
                        }
                    };

                    let write_prog = Arc::clone(&write_clone);
                    let result = run_fill(task, move |msg| {
                        let w = Arc::clone(&write_prog);
                        let m = out(&msg);
                        tokio::spawn(async move {
                            let _ = w.lock().await.send(m).await;
                        });
                    })
                    .await;

                    match result {
                        Ok(composite_path) => {
                            send(OutMsg::Done {
                                task_id,
                                composite_path,
                            })
                            .await;
                        }
                        Err(e) => {
                            error!("Fill failed: {}", e);
                            send(OutMsg::Error {
                                task_id,
                                message: e.to_string(),
                            })
                            .await;
                        }
                    }
                });
            }
        }
    }
    info!("Client disconnected");
}

// ── PS watchdog ───────────────────────────────────────────────────────────────
#[cfg(target_os = "windows")]
fn find_ps_pid() -> Option<u32> {
    use std::process::Command;
    let out = Command::new("tasklist")
        .args([
            "/FI",
            &format!("IMAGENAME eq {}", PS_EXE_NAME),
            "/FO",
            "CSV",
            "/NH",
        ])
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    for line in s.lines() {
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() >= 2 {
            let pid_str = parts[1].trim().trim_matches('"');
            if let Ok(pid) = pid_str.parse::<u32>() {
                return Some(pid);
            }
        }
    }
    None
}

async fn ps_watchdog() {
    info!("PS watchdog started");
    let mut ps_pid: Option<u32> = None;
    for _ in 0..60 {
        ps_pid = find_ps_pid();
        if ps_pid.is_some() {
            break;
        }
        sleep(Duration::from_secs(1)).await;
    }

    let pid = match ps_pid {
        Some(p) => {
            info!("Photoshop PID: {}", p);
            p
        }
        None => {
            warn!("Photoshop not found after 60s, bridge will keep running");
            return;
        }
    };

    loop {
        sleep(Duration::from_secs(3)).await;
        let still_running = find_ps_pid() == Some(pid);
        if !still_running {
            info!("Photoshop exited, bridge shutting down");
            std::process::exit(0);
        }
    }
}

// ── Task Scheduler registration ───────────────────────────────────────────────
#[cfg(target_os = "windows")]
fn register_task_scheduler() -> Result<()> {
    use std::process::Command;

    let exe_path = std::env::current_exe()?;
    let exe_str = exe_path.to_string_lossy();

    let check = Command::new("schtasks")
        .args(["/Query", "/TN", "ErectBanana_Bridge"])
        .output()?;

    if check.status.success() {
        info!("Task Scheduler task already exists");
        return Ok(());
    }

    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>{}</Command>
    </Exec>
  </Actions>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Hidden>true</Hidden>
  </Settings>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
</Task>"#,
        exe_str
    );

    let tmp = std::env::temp_dir().join("eb_bridge_task.xml");
    std::fs::write(&tmp, xml.as_bytes())?;

    let result = Command::new("schtasks")
        .args([
            "/Create",
            "/TN",
            "ErectBanana_Bridge",
            "/XML",
            &tmp.to_string_lossy(),
            "/F",
        ])
        .output()?;

    if result.status.success() {
        info!("Task Scheduler task registered successfully");
    } else {
        warn!(
            "Task Scheduler registration failed: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    let _ = std::fs::remove_file(&tmp);
    Ok(())
}

// ── Main ──────────────────────────────────────────────────────────────────────
#[tokio::main]
async fn main() {
    // Simple stderr logging for development.
    // For release, swap this for file logging.
    tracing_subscriber::fmt().init();

    info!("eb_bridge starting on port {}", WS_PORT);

    // Register Task Scheduler on first run
    #[cfg(target_os = "windows")]
    if let Err(e) = register_task_scheduler() {
        warn!("Task Scheduler registration error: {}", e);
    }

    // Start PS watchdog
    tokio::spawn(ps_watchdog());

    // Start WebSocket server
    let addr = format!("localhost:{}", WS_PORT);
    let listener = match TcpListener::bind(&addr).await {
        Ok(l) => {
            info!("Listening on {}", addr);
            l
        }
        Err(e) => {
            error!("Failed to bind {}: {}", addr, e);
            return;
        }
    };

    loop {
        match listener.accept().await {
            Ok((stream, addr)) => {
                info!("New connection from {}", addr);
                tokio::spawn(handle_connection(stream));
            }
            Err(e) => {
                error!("Accept error: {}", e);
            }
        }
    }
}
