// harmonize/js/reader.js
// Reads subject layer pixels, background layer pixels, and subject mask
// via UXP Imaging API. Returns raw Uint8Array buffers for C++.

/**
 * Read all pixel data needed for harmonize.
 * @param {object} doc   - app.activeDocument
 * @returns {Promise<{
 *   subjectPixels: Uint8Array,  // BGRA, full image
 *   bgPixels:      Uint8Array,  // BGRA, full image
 *   maskPixels:    Uint8Array,  // grayscale, full image
 *   width:  number,
 *   height: number,
 *   subjectLayerID: number,
 *   bgLayerID:      number
 * }>}
 */
export async function readLayerData(doc) {
    const { imaging } = require("photoshop");

    const w = Math.round(doc.width);
    const h = Math.round(doc.height);

    // Subject layer = currently active layer
    const subjectLayer = doc.activeLayers[0];
    if (!subjectLayer)
        throw new Error("No active layer selected");
    if (subjectLayer.kind !== "pixel" && subjectLayer.kind !== "smartObject")
        throw new Error("Active layer must be a pixel layer");

    // Background layer = always the bottom-most layer
    const layers = doc.layers;
    const bgLayer = layers[layers.length - 1];
    if (!bgLayer)
        throw new Error("No background layer found");

    const subjectLayerID = subjectLayer.id;
    const bgLayerID      = bgLayer.id;

    const bounds = { left: 0, top: 0, width: w, height: h };

    // Read subject pixels (RGBA, 8bit)
    const subjectObj = await imaging.getPixels({
        layerID:      subjectLayerID,
        sourceBounds: bounds,
        componentSize: 8,
        colorSpace:   "RGB",
    });
    const subjectPixels = await subjectObj.imageData.getData();
    subjectObj.imageData.dispose();

    // Read background pixels
    const bgObj = await imaging.getPixels({
        layerID:      bgLayerID,
        sourceBounds: bounds,
        componentSize: 8,
        colorSpace:   "RGB",
    });
    const bgPixels = await bgObj.imageData.getData();
    bgObj.imageData.dispose();

    // Read subject layer mask (grayscale, single channel)
    // If no mask exists, create a solid-white mask (all pixels = subject)
    let maskPixels;
    try {
        const maskObj = await imaging.getLayerMask({
            layerID:      subjectLayerID,
            kind:         "user",
            sourceBounds: bounds,
        });
        maskPixels = await maskObj.imageData.getData();
        maskObj.imageData.dispose();
    } catch (_) {
        // No mask: treat entire layer as subject
        maskPixels = new Uint8Array(w * h).fill(255);
    }

    return { subjectPixels, bgPixels, maskPixels, width: w, height: h,
             subjectLayerID, bgLayerID };
}
