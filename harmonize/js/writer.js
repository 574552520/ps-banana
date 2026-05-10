// harmonize/js/writer.js
// Writes harmonized pixel data back into Photoshop as a new pixel layer
// placed directly above the subject layer.

/**
 * Write harmonized result as a new layer above the subject layer.
 * @param {object}     doc        - app.activeDocument
 * @param {Uint8Array} resultBuf  - BGRA buffer returned by C++ harmonizeLayer
 * @param {number}     width
 * @param {number}     height
 * @param {number}     subjectLayerID - ID of the subject layer (new layer goes above it)
 */
export async function writeResultLayer(doc, resultBuf, width, height, subjectLayerID) {
    const { imaging, action } = require("photoshop");
    const { batchPlay } = action;

    // Create a new blank pixel layer above the subject layer
    const newLayerRes = await batchPlay([{
        _obj: "make",
        _target: [{ _ref: "layer" }],
        using: {
            _obj: "layer",
            name: "Harmonize Result",
            mode: { _enum: "blendMode", _value: "normal" },
            opacity: { _unit: "percentUnit", _value: 100 }
        },
        above: { _ref: "layer", _id: subjectLayerID },
        _options: { dialogOptions: "dontDisplay" }
    }], { synchronousExecution: true });

    const newLayerID = newLayerRes[0]?.layerID ?? doc.activeLayers[0].id;

    // Create PhotoshopImageData from the result buffer
    const imageData = await imaging.createImageDataFromBuffer(resultBuf, {
        width,
        height,
        components: 4,       // BGRA
        chunky:     true,
        colorSpace: "RGB",
        colorProfile: "sRGB IEC61966-2.1",
    });

    // Write pixels into the new layer at origin (0, 0)
    await imaging.putPixels({
        layerID:      newLayerID,
        imageData:    imageData,
        targetBounds: { left: 0, top: 0 },
        replace:      true,
        commandName:  "Harmonize Result",
    });

    imageData.dispose();
}
