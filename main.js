// main.js — Erect Banana v3
// Modal-1: 用 imaging.getPixels 直接读选区像素，完全不做图层操作
// Rust 负责裁剪、合成、坐标对齐

(async () => {
  const { app, core, action, imaging } = require('photoshop');
  const { batchPlay } = action;
  const uxp = require('uxp');
  const fs  = uxp.storage.localFileSystem;

  console.log('[EB] main.js starting...');

  const statusEl     = document.getElementById('status');
  const runBtn       = document.getElementById('runBtn');
  const testBtn      = document.getElementById('testBtn');
  const apiKeyEl     = document.getElementById('apiKey');
  const promptEl     = document.getElementById('promptInput');
  const modelEl      = document.getElementById('modelSelect');

  function setStatus(msg, type = '') {
    if (statusEl) { statusEl.textContent = msg; statusEl.className = 'status-box ' + type; }
    console.log('[EB]', msg);
  }
  function setRunning(on) { if (runBtn) runBtn.disabled = on; }

  async function getDataDir() {
    try { return await fs.getDataFolder(); }
    catch(_) { return await fs.getTemporaryFolder(); }
  }

  async function cleanupTempFiles(dataDir) {
    for (const name of ['nano_out.png', 'nano_composite.png', 'nano_send_crop.png']) {
      try { await (await dataDir.getEntry(name)).delete(); } catch(_) {}
    }
  }

  // 读取保存的设置
  try {
    const dd = await fs.getDataFolder();
    const kf = await dd.getEntry('nano_apikey.txt').catch(() => null);
    if (kf) { const s = await kf.read({ format: uxp.storage.formats.utf8 }); if (s?.trim() && apiKeyEl) apiKeyEl.value = s.trim(); }
    const mf = await dd.getEntry('nano_model.txt').catch(() => null);
    if (mf) { const s = await mf.read({ format: uxp.storage.formats.utf8 }); if (s?.trim() && modelEl) modelEl.value = s.trim(); }
  } catch(_) {}

  // ── WebSocket bridge ──────────────────────────────────────────────────────────
  const WS_URL = 'ws://localhost:18080';
  let _ws = null, _connectPromise = null;
  let _fillResolve = null, _fillReject = null, _fillProgress = null;

  function _onMessage(raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'pong') return;
    if (msg.type === 'progress') { if (_fillProgress) _fillProgress(msg.step, msg.detail); return; }
    if (msg.type === 'done')  { const cb = _fillResolve; _fillResolve = _fillReject = _fillProgress = null; if (cb) cb(msg.composite_path); }
    if (msg.type === 'error') { const cb = _fillReject;  _fillResolve = _fillReject = _fillProgress = null; if (cb) cb(new Error(msg.message)); }
  }

  function getConnection() {
    if (_ws && _ws.readyState === WebSocket.OPEN) return Promise.resolve(_ws);
    if (_connectPromise) return _connectPromise;
    _connectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(WS_URL);
      ws.onopen    = () => { _ws = ws; _connectPromise = null; resolve(ws); };
      ws.onmessage = e => _onMessage(e.data);
      ws.onerror   = () => { _connectPromise = null; reject(new Error('Bridge 连接失败，请先运行 eb_bridge.exe')); };
      ws.onclose   = () => { _ws = null; _connectPromise = null; };
    });
    return _connectPromise;
  }

  async function sendFillTask(params, onProgress) {
    const ws = await getConnection();
    return new Promise((resolve, reject) => {
      _fillResolve = resolve; _fillReject = reject; _fillProgress = onProgress;
      ws.send(JSON.stringify({
        type:      'fill',
        apiKey:    params.apiKey,
        prompt:    params.prompt,
        model:     params.model,
        imageSize: params.imageSize,
        sendPath:  params.sendPath,
        refPath:   params.refPath || null,
        featherPx: params.featherPx,
        cropLeft:  params.cropLeft,
        cropTop:   params.cropTop,
        cropW:     params.cropW,
        cropH:     params.cropH,
        docW:      params.docW,
        docH:      params.docH,
      }));
    });
  }

  setStatus('就绪 — 请先在图中做出精准轮廓选区');

  // ── TEST button ───────────────────────────────────────────────────────────────
  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      const apiKey = apiKeyEl.value.trim();
      if (!apiKey) { setStatus('❌ 请先填写 API Key', 'err'); return; }
      setStatus('⏳ 测试连通性…', 'busy');
      try {
        const ws = await getConnection();
        ws.send(JSON.stringify({ type: 'ping' }));
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
        if (resp.ok) setStatus('✅ Bridge 正常 + API 连通正常', 'ok');
        else setStatus('❌ Bridge 正常，API 错误: ' + resp.status, 'err');
      } catch(e) { setStatus('❌ ' + e.message, 'err'); }
    });
  }

  // ── RUN button ────────────────────────────────────────────────────────────────
  if (runBtn) {
    runBtn.addEventListener('click', async () => {
      const apiKey    = apiKeyEl.value.trim();
      const prompt    = promptEl.value.trim();
      const model     = modelEl?.value ?? 'gemini-2.5-flash-preview-04-17';
      const imageSize = '2K';

      if (!apiKey) { setStatus('❌ 请填写 Gemini API Key', 'err'); return; }
      if (!prompt) { setStatus('❌ 请输入修改指令', 'err'); return; }
      const doc = app.activeDocument;
      if (!doc)  { setStatus('❌ 没有打开的文档', 'err'); return; }

      setRunning(true);

      try {
        const dd = await fs.getDataFolder();
        await (await dd.createFile('nano_apikey.txt', { overwrite: true })).write(apiKey, { format: uxp.storage.formats.utf8 });
        await (await dd.createFile('nano_model.txt',  { overwrite: true })).write(model,  { format: uxp.storage.formats.utf8 });
      } catch(_) {}

      let sendNativePath = null;
      let featherPx = 10;
      let cropLeft = 0, cropTop = 0, cropW = 0, cropH = 0, docW = 0, docH = 0;

      // ── Modal-1: 读选区坐标 + imaging.getPixels 直接读像素 ───────────────────
      try {
        await core.executeAsModal(async () => {
          setStatus('⏳ 读取精准选区…', 'busy');
          const dataDir = await getDataDir();
          await cleanupTempFiles(dataDir);

          docW = Math.round(doc.width);
          docH = Math.round(doc.height);

          // 读取原始选区 bounding box
          const selRes = await batchPlay([{
            _obj: 'get',
            _target: [{ _property: 'selection' },
                      { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }],
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          const sel = selRes[0]?.selection;
          if (!sel) throw new Error('没有找到选区，请先创建精准轮廓选区。');

          const selLeft   = Math.round(sel.left._value);
          const selTop    = Math.round(sel.top._value);
          const selRight  = Math.round(sel.right._value);
          const selBottom = Math.round(sel.bottom._value);
          const selW = selRight  - selLeft;
          const selH = selBottom - selTop;
          if (selW < 4 || selH < 4) throw new Error('选区太小。');

          // 动态 expandPx
          const shortSide = Math.min(selW, selH);
          const expandPx = Math.min(Math.max(10, Math.round(shortSide * 0.05)), 30);
          featherPx = Math.round(expandPx * 0.5);
          console.log(`[EB] sel:${selW}x${selH} expand:${expandPx}px feather:${featherPx}px`);

          // 扩大选区
          await batchPlay([{
            _obj: 'expand',
            by: { _unit: 'pixelsUnit', _value: expandPx },
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          // 读取扩展后 bounding box
          const selRes2 = await batchPlay([{
            _obj: 'get',
            _target: [{ _property: 'selection' },
                      { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }],
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          const sel2 = selRes2[0]?.selection;
          cropLeft = Math.max(0, Math.round(sel2.left._value));
          cropTop  = Math.max(0, Math.round(sel2.top._value));
          const cropRight  = Math.min(docW, Math.round(sel2.right._value));
          const cropBottom = Math.min(docH, Math.round(sel2.bottom._value));
          cropW = cropRight  - cropLeft;
          cropH = cropBottom - cropTop;
          console.log(`[EB] crop world:(${cropLeft},${cropTop}) size:${cropW}x${cropH} doc:${docW}x${docH}`);

          setStatus('⏳ 读取像素…', 'busy');

          // Layer via Copy 把选区内容复制到新图层（alpha = 选区轮廓形状）
          await batchPlay([{
            _obj: 'copyToLayer',
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          // 读新图层在 crop 区域的像素，alpha 通道就是选区轮廓
          const newLayer = doc.activeLayers[0];
          const pixObj = await imaging.getPixels({
            sourceBounds: { left: cropLeft, top: cropTop, width: cropW, height: cropH },
            componentSize: 8,
            colorSpace: 'RGB',
            includeAlpha: true,
            layerID: newLayer.id,
          });
          const pixData = await pixObj.imageData.getData();
          const pixBuf  = new Uint8Array(pixData.buffer.slice(0));
          pixObj.imageData.dispose();

          // 删除临时图层
          await batchPlay([{
            _obj: 'delete',
            _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          // 把像素数据写成 PNG 文件
          // 用 imaging.createImageDataFromBuffer + putPixels 写到临时文档
          setStatus('⏳ 导出选区图…', 'busy');

          // 创建临时文档
          const tmpDoc = await app.createDocument({
            width: cropW, height: cropH,
            resolution: doc.resolution,
            mode: 'RGBColorMode',
            fill: 'transparent',
          });
          app.activeDocument = tmpDoc;

          // 把像素写入临时文档
          const imgData = await imaging.createImageDataFromBuffer(
            pixBuf,
            { width: cropW, height: cropH, components: 4, chunky: true,
              colorSpace: 'RGB', colorProfile: 'sRGB IEC61966-2.1' }
          );
          await imaging.putPixels({
            layerID: tmpDoc.activeLayers[0].id,
            imageData: imgData,
            targetBounds: { left: 0, top: 0 },
            replace: true,
            commandName: 'Write Send Pixels'
          });
          imgData.dispose();

          // 导出为 PNG
          const sendFile = await dataDir.createFile('nano_send.png', { overwrite: true });
          sendNativePath = sendFile.nativePath;
          await tmpDoc.saveAs.png(sendFile, {}, true);
          await tmpDoc.closeWithoutSaving();
          app.activeDocument = doc;

          console.log(`[EB] nano_send.png saved (${cropW}x${cropH}):`, sendNativePath);

        }, { commandName: 'Erect Banana - Prepare' });
      } catch(e) {
        setStatus('❌ 准备阶段错误: ' + e.message, 'err');
        setRunning(false); return;
      }

      if (!sendNativePath) { setRunning(false); return; }

      // ── 发送任务到 bridge ─────────────────────────────────────────────────────
      try {
        setStatus('⏳ 连接 bridge…', 'busy');

        const progressLabels = {
          uploading:   '⏳ 上传图片到 Gemini…',
          generating:  '⏳ Gemini 生成中，请耐心等待…',
          resizing:    '⏳ 调整尺寸…',
          compositing: '⏳ 羽化合成…',
        };

        const compositePath = await sendFillTask(
          { apiKey, prompt, model, imageSize, sendPath: sendNativePath,
            refPath: refNativePath,
            featherPx, cropLeft, cropTop, cropW, cropH, docW, docH },
          (step, detail) => {
            const label = progressLabels[step] ?? `⏳ ${step}…`;
            setStatus(detail ? `${label} ${detail}` : label, 'busy');
          }
        );

        console.log('[EB] composite ready:', compositePath);

        // ── Modal-2: 置入结果图层 ──────────────────────────────────────────────
        await core.executeAsModal(async () => {
          setStatus('⏳ 置入结果图层…', 'busy');
          const dataDir = await getDataDir();
          const compEntry = await dataDir.getEntry('nano_composite.png');
          const compDoc   = await app.open(compEntry);
          app.activeDocument = compDoc;

          const w = Math.round(compDoc.width);
          const h = Math.round(compDoc.height);
          const pixObj  = await imaging.getPixels({
            sourceBounds: { left: 0, top: 0, width: w, height: h },
            componentSize: 8, colorSpace: 'RGB', includeAlpha: true
          });
          const pixData = await pixObj.imageData.getData();
          const pixBuf  = pixData.buffer.slice(0);
          pixObj.imageData.dispose();
          await compDoc.closeWithoutSaving();
          app.activeDocument = doc;

          const bgLayer = doc.layers[doc.layers.length - 1];
          await batchPlay([{
            _obj: 'make', _target: [{ _ref: 'layer' }],
            using: { _obj: 'layer', name: 'Gemini Result',
                     mode: { _enum: 'blendMode', _value: 'normal' },
                     opacity: { _unit: 'percentUnit', _value: 100 } },
            above: { _ref: 'layer', _id: bgLayer.id },
            _options: { dialogOptions: 'dontDisplay' }
          }], { synchronousExecution: true });

          const newLayerID = doc.activeLayers[0].id;
          const imageData  = await imaging.createImageDataFromBuffer(
            new Uint8Array(pixBuf),
            { width: w, height: h, components: 4, chunky: true,
              colorSpace: 'RGB', colorProfile: 'sRGB IEC61966-2.1' }
          );
          await imaging.putPixels({
            layerID: newLayerID,
            imageData,
            targetBounds: { left: 0, top: 0 },
            replace: true,
            commandName: 'Gemini Result'
          });
          imageData.dispose();

          await cleanupTempFiles(dataDir);
          setStatus('✅ 完成！结果已精准置入', 'ok');
        }, { commandName: 'Erect Banana - Place' });

      } catch(e) {
        setStatus('❌ ' + e.message, 'err');
      } finally {
        setRunning(false);
      }
    });
  }

  // ── HARMONIZE button ──────────────────────────────────────────────────────────
  // ── 参考图选择 ──────────────────────────────────────────────────────────────
  const refBtn     = document.getElementById('refBtn');
  const refPreview = document.getElementById('refPreview');
  const refClear   = document.getElementById('refClear');
  let refNativePath = null;

  if (refBtn) {
    refBtn.addEventListener('click', async (e) => {
      // 点 ✕ 清除
      if (e.target === refClear || refClear.contains(e.target)) {
        refNativePath = null;
        refPreview.src = '';
        refBtn.classList.remove('has-img');
        return;
      }
      // 选图
      try {
        const file = await fs.getFileForOpening({
          allowMultiple: false,
          types: ['png', 'jpg', 'jpeg', 'webp']
        });
        if (!file) return;
        refNativePath = file.nativePath;
        // 显示缩略图
        const token = await fs.createSessionToken(file);
        refPreview.src = 'filesystem:' + token;
        refBtn.classList.add('has-img');
      } catch(e) {
        console.log('[EB] 选图取消或失败:', e.message);
      }
    });
  }


  console.log('[EB] main.js loaded OK');
})();
