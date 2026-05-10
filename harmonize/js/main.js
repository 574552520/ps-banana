// harmonize/js/main.js
// Entry point for the Harmonize feature.
// Called from the panel UI when user clicks "智能协调".

import { readLayerData }   from "./reader.js";
import { writeResultLayer } from "./writer.js";

/**
 * Run the full harmonize pipeline.
 * @param {object} app    - require("photoshop").app
 * @param {object} core   - require("photoshop").core
 * @param {object} addon  - loaded .uxpaddon (harmonize)
 * @param {function} setStatus - UI status callback (msg, type)
 */
export async function runHarmonize(app, core, addon, setStatus) {
    const doc = app.activeDocument;
    if (!doc) {
        setStatus("❌ 没有打开的文档", "err");
        return;
    }

    // Validate addon
    if (!addon?.harmonizeLayer) {
        setStatus("❌ C++ addon 不可用", "err");
        return;
    }

    // Validate active layer
    const subject = doc.activeLayers[0];
    if (!subject) {
        setStatus("❌ 请先选中需要协调的图层", "err");
        return;
    }

    let layerData = null;

    // ── Modal: read pixels ────────────────────────────────────────────────
    try {
        await core.executeAsModal(async () => {
            setStatus("⏳ 读取图层像素…", "busy");
            layerData = await readLayerData(doc);
        }, { commandName: "Harmonize - Read" });
    } catch (e) {
        setStatus("❌ 读取失败: " + e.message, "err");
        return;
    }

    if (!layerData) return;

    // ── C++ processing (outside modal, can take a few seconds) ────────────
    setStatus("⏳ 融合计算中，请稍候…", "busy");
    let result;
    try {
        result = addon.harmonizeLayer(
            layerData.subjectPixels,
            layerData.bgPixels,
            layerData.maskPixels,
            layerData.width,
            layerData.height
        );
    } catch (e) {
        setStatus("❌ C++ 融合错误: " + e.message, "err");
        return;
    }

    if (!result?.ok) {
        setStatus("❌ 融合失败: " + (result?.msg ?? "未知错误"), "err");
        return;
    }

    if (!result.data) {
        setStatus("❌ C++ 未返回像素数据", "err");
        return;
    }

    // ── Modal: write result layer ─────────────────────────────────────────
    try {
        await core.executeAsModal(async () => {
            setStatus("⏳ 写入结果图层…", "busy");
            await writeResultLayer(
                doc,
                result.data,
                layerData.width,
                layerData.height,
                layerData.subjectLayerID
            );
        }, { commandName: "Harmonize - Write" });
    } catch (e) {
        setStatus("❌ 写入失败: " + e.message, "err");
        return;
    }

    setStatus("✅ 协调完成！结果已作为新图层置入", "ok");
}
