// Erect Banana panel

(async () => {
  const { app, core, action, imaging } = require('photoshop');
  const { batchPlay } = action;
  const uxp = require('uxp');
  const fs = uxp.storage.localFileSystem;

  const statusEl = document.getElementById('status');
  const runBtn = document.getElementById('runBtn');
  const testBtn = document.getElementById('testBtn');
  const apiKeyEl = document.getElementById('apiKey');
  const promptEl = document.getElementById('promptInput');
  const modelEl = document.getElementById('modelSelect');
  const refBtn = document.getElementById('refBtn');
  const refClearBtn = document.getElementById('refClearBtn');
  const refGrid = document.getElementById('refGrid');
  const taskListEl = document.getElementById('taskList');

  const PROVIDER = 'lingke';
  const API_BASE = 'https://lingkeapi.com';
  const WS_URL = 'ws://localhost:18080';
  const DEFAULT_MODEL = 'gemini-3.1-flash-image-preview';
  const ALLOWED_MODELS = new Set([
    'gemini-3.1-flash-image-preview',
    'gemini-3-pro-image-preview',
  ]);
  const MAX_REF_IMAGES = 4;

  let ws = null;
  let connectPromise = null;
  let preparing = false;
  const tasks = new Map();
  const refImages = [];

  function setStatus(msg, type = '') {
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.className = 'status-box ' + type;
    }
    console.log('[EB]', msg);
  }

  function setPreparing(on) {
    preparing = on;
    if (runBtn) runBtn.disabled = on;
  }

  function makeTaskId() {
    return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function shortModelName(model) {
    return model.includes('pro') ? 'Pro' : 'Flash';
  }

  async function getDataDir() {
    try { return await fs.getDataFolder(); }
    catch (_) { return await fs.getTemporaryFolder(); }
  }

  async function getDataEntryFromPath(path) {
    const name = String(path || '').split(/[\\/]/).pop();
    if (!name) throw new Error('Missing result file name');
    const dataDir = await getDataDir();
    return dataDir.getEntry(name);
  }

  function renderRefs() {
    if (!refGrid) return;
    refGrid.innerHTML = '';
    for (const ref of refImages) {
      const item = document.createElement('div');
      item.className = 'ref-thumb';
      if (ref.previewIndex == null) ref.previewIndex = 0;
      const src = ref.previewSrcs?.[ref.previewIndex];
      if (src) {
        const img = document.createElement('img');
        img.src = src;
        img.alt = ref.name || '';
        img.onerror = () => {
          if (ref.previewIndex < ref.previewSrcs.length - 1) {
            ref.previewIndex += 1;
            renderRefs();
          } else {
            item.classList.add('no-preview');
          }
        };
        item.appendChild(img);
      } else {
        item.classList.add('no-preview');
      }
      const label = document.createElement('span');
      label.className = 'ref-name';
      label.textContent = ref.name || '参考图';
      const removeBtn = document.createElement('button');
      removeBtn.textContent = 'x';
      removeBtn.title = '移除';
      removeBtn.dataset.refRemove = ref.id;
      item.appendChild(label);
      item.appendChild(removeBtn);
      refGrid.appendChild(item);
    }

    for (let i = refImages.length; i < MAX_REF_IMAGES; i += 1) {
      const empty = document.createElement('div');
      empty.className = 'ref-thumb empty';
      empty.textContent = '+';
      refGrid.appendChild(empty);
    }
  }

  function getMimeType(file) {
    const name = (file?.name || file?.nativePath || '').toLowerCase();
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    return 'image/png';
  }

  function toBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  }

  function pathToFileUrl(path) {
    if (!path) return null;
    return 'file:///' + String(path).replace(/\\/g, '/').replace(/^\/+/, '');
  }

  async function makePreviewSrcs(file) {
    const mimeType = getMimeType(file);
    const previews = [];
    const fileUrl = pathToFileUrl(file.nativePath);
    if (fileUrl) previews.push({ src: fileUrl, revoke: false });

    if (typeof URL !== 'undefined' && URL.createObjectURL) {
      try {
        previews.push({ src: URL.createObjectURL(file), revoke: true });
      } catch (_) {}
    }

    try {
      const readOptions = uxp.storage.formats.binary
        ? { format: uxp.storage.formats.binary }
        : {};
      const data = await file.read(readOptions);
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);

      if (typeof URL !== 'undefined' && URL.createObjectURL && typeof Blob !== 'undefined') {
        try {
          const blob = new Blob([bytes], { type: mimeType });
          previews.push({ src: URL.createObjectURL(blob), revoke: true });
        } catch (_) {}
      }

      previews.push({
        src: `data:${mimeType};base64,${toBase64(bytes)}`,
        revoke: false,
      });
    } catch (_) {
      // Keep the file URL/object URL candidates above.
    }

    return previews;
  }

  function releaseRef(ref) {
    if (!ref?.previewSrcs || typeof URL === 'undefined' || !URL.revokeObjectURL) return;
    for (const preview of ref.previewSrcs) {
      if (preview.revoke) URL.revokeObjectURL(preview.src);
    }
  }

  function normalizePickedFiles(picked) {
    if (!picked) return [];
    if (Array.isArray(picked)) return picked;
    if (typeof picked[Symbol.iterator] === 'function') return Array.from(picked);
    if (typeof picked.length === 'number') {
      const files = [];
      for (let i = 0; i < picked.length; i += 1) {
        if (picked[i]) files.push(picked[i]);
      }
      return files;
    }
    return [picked];
  }

  function taskStateText(task) {
    if (task.status === 'done') return '完成';
    if (task.status === 'pending_place') return '待放置';
    if (task.status === 'error') return '失败';
    return '生成中';
  }

  function renderTasks() {
    if (!taskListEl) return;
    taskListEl.innerHTML = '';
    const list = Array.from(tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
    for (const task of list) {
      const item = document.createElement('div');
      item.className = 'task-item ' + (task.status === 'error' ? 'err' : (task.status === 'done' ? 'ok' : ''));
      item.dataset.taskId = task.id;
      const action = task.status === 'pending_place'
        ? `<button class="task-action" data-place-task="${task.id}">放置结果</button>`
        : '';
      item.innerHTML = `
        <div class="task-top">
          <span class="task-name">${task.docName}</span>
          <span class="task-state">${taskStateText(task)}</span>
        </div>
        <div class="task-detail">${shortModelName(task.model)} · ${task.detail || task.step || ''}</div>
        ${action}
      `;
      taskListEl.appendChild(item);
    }
  }

  function updateTask(id, patch) {
    const task = tasks.get(id);
    if (!task) return;
    Object.assign(task, patch);
    renderTasks();
  }

  function onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.type === 'pong') return;

    const taskId = msg.taskId || msg.task_id;
    if (!taskId) {
      if (msg.type === 'error') setStatus(msg.message || 'Bridge error', 'err');
      return;
    }

    const task = tasks.get(taskId);
    if (!task) return;

    if (msg.type === 'progress') {
      updateTask(taskId, {
        status: 'running',
        step: msg.step,
        detail: msg.detail || msg.step,
      });
      return;
    }

    if (msg.type === 'done') {
      updateTask(taskId, {
        status: 'placing',
        compositePath: msg.compositePath || msg.composite_path,
        detail: '放置结果中',
      });
      placeTaskResult(taskId, true);
      return;
    }

    if (msg.type === 'error') {
      updateTask(taskId, {
        status: 'error',
        detail: msg.message || '生成失败',
      });
      setStatus(msg.message || '生成失败', 'err');
    }
  }

  function getConnection() {
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    if (connectPromise) return connectPromise;
    connectPromise = new Promise((resolve, reject) => {
      const next = new WebSocket(WS_URL);
      next.onopen = () => { ws = next; connectPromise = null; resolve(next); };
      next.onmessage = e => onMessage(e.data);
      next.onerror = () => { connectPromise = null; reject(new Error('Bridge 连接失败，请先运行 eb_bridge.exe')); };
      next.onclose = () => { ws = null; connectPromise = null; };
    });
    return connectPromise;
  }

  async function sendFillTask(task) {
    const conn = await getConnection();
    conn.send(JSON.stringify({
      type: 'fill',
      taskId: task.id,
      provider: PROVIDER,
      apiBase: API_BASE,
      apiKey: task.apiKey,
      prompt: task.prompt,
      model: task.model,
      imageSize: task.imageSize,
      sendPath: task.sendPath,
      refPath: task.refPaths[0] || null,
      refPaths: task.refPaths,
      featherPx: task.featherPx,
      cropLeft: task.cropLeft,
      cropTop: task.cropTop,
      cropW: task.cropW,
      cropH: task.cropH,
      docW: task.docW,
      docH: task.docH,
    }));
  }

  async function placeTaskResult(taskId, automatic = false) {
    const task = tasks.get(taskId);
    if (!task || !task.compositePath) return;

    try {
      await core.executeAsModal(async () => {
        setStatus('放置结果图层...', 'busy');
        const compEntry = await getDataEntryFromPath(task.compositePath);
        const compDoc = await app.open(compEntry);
        app.activeDocument = compDoc;

        const w = Math.round(compDoc.width);
        const h = Math.round(compDoc.height);
        const pixObj = await imaging.getPixels({
          sourceBounds: { left: 0, top: 0, width: w, height: h },
          componentSize: 8,
          colorSpace: 'RGB',
          includeAlpha: true,
        });
        const pixData = await pixObj.imageData.getData();
        const pixBuf = pixData.buffer.slice(0);
        pixObj.imageData.dispose();
        await compDoc.closeWithoutSaving();

        let targetDoc = task.doc;
        try {
          app.activeDocument = targetDoc;
          void targetDoc.id;
        } catch (_) {
          if (automatic) throw new Error('Original document is not available');
          targetDoc = app.activeDocument;
          if (!targetDoc) throw new Error('No active document to place result');
        }

        const bgLayer = targetDoc.layers[targetDoc.layers.length - 1];
        await batchPlay([{
          _obj: 'make',
          _target: [{ _ref: 'layer' }],
          using: {
            _obj: 'layer',
            name: 'Lingke Result',
            mode: { _enum: 'blendMode', _value: 'normal' },
            opacity: { _unit: 'percentUnit', _value: 100 },
          },
          above: { _ref: 'layer', _id: bgLayer.id },
          _options: { dialogOptions: 'dontDisplay' },
        }], { synchronousExecution: true });

        const newLayerID = targetDoc.activeLayers[0].id;
        const imageData = await imaging.createImageDataFromBuffer(
          new Uint8Array(pixBuf),
          {
            width: w,
            height: h,
            components: 4,
            chunky: true,
            colorSpace: 'RGB',
            colorProfile: 'sRGB IEC61966-2.1',
          }
        );
        await imaging.putPixels({
          layerID: newLayerID,
          imageData,
          targetBounds: { left: 0, top: 0 },
          replace: true,
          commandName: 'Lingke Result',
        });
        imageData.dispose();
      }, { commandName: 'Erect Banana - Place Result' });

      updateTask(taskId, { status: 'done', detail: '已放置到原文档' });
      setStatus('完成，结果已放置', 'ok');
    } catch (e) {
      updateTask(taskId, {
        status: 'pending_place',
        detail: automatic ? '原文档不可用，结果已保留' : e.message,
      });
      setStatus('结果已生成，等待手动放置', 'err');
    }
  }

  async function loadSavedSettings() {
    try {
      const dd = await fs.getDataFolder();
      const kf = await dd.getEntry('nano_apikey.txt').catch(() => null);
      if (kf) {
        const s = await kf.read({ format: uxp.storage.formats.utf8 });
        if (s?.trim() && apiKeyEl) apiKeyEl.value = s.trim();
      }
      const mf = await dd.getEntry('nano_model.txt').catch(() => null);
      if (mf && modelEl) {
        const s = await mf.read({ format: uxp.storage.formats.utf8 });
        const savedModel = s?.trim();
        modelEl.value = ALLOWED_MODELS.has(savedModel) ? savedModel : DEFAULT_MODEL;
      } else if (modelEl) {
        modelEl.value = DEFAULT_MODEL;
      }
    } catch (_) {}
  }

  async function saveSettings(apiKey, model) {
    try {
      const dd = await fs.getDataFolder();
      await (await dd.createFile('nano_apikey.txt', { overwrite: true })).write(apiKey, { format: uxp.storage.formats.utf8 });
      await (await dd.createFile('nano_model.txt', { overwrite: true })).write(model, { format: uxp.storage.formats.utf8 });
    } catch (_) {}
  }

  async function prepareTask(task) {
    await core.executeAsModal(async () => {
      setStatus('读取选区...', 'busy');
      const dataDir = await getDataDir();
      const doc = task.doc;

      task.docW = Math.round(doc.width);
      task.docH = Math.round(doc.height);

      const selRes = await batchPlay([{
        _obj: 'get',
        _target: [
          { _property: 'selection' },
          { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' },
        ],
        _options: { dialogOptions: 'dontDisplay' },
      }], { synchronousExecution: true });

      const sel = selRes[0]?.selection;
      if (!sel) throw new Error('没有找到选区，请先创建选区');

      const selLeft = Math.round(sel.left._value);
      const selTop = Math.round(sel.top._value);
      const selRight = Math.round(sel.right._value);
      const selBottom = Math.round(sel.bottom._value);
      const selW = selRight - selLeft;
      const selH = selBottom - selTop;
      if (selW < 4 || selH < 4) throw new Error('选区太小');

      const shortSide = Math.min(selW, selH);
      const expandPx = Math.min(Math.max(10, Math.round(shortSide * 0.05)), 30);
      task.featherPx = Math.round(expandPx * 0.5);

      await batchPlay([{
        _obj: 'expand',
        by: { _unit: 'pixelsUnit', _value: expandPx },
        _options: { dialogOptions: 'dontDisplay' },
      }], { synchronousExecution: true });

      const selRes2 = await batchPlay([{
        _obj: 'get',
        _target: [
          { _property: 'selection' },
          { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' },
        ],
        _options: { dialogOptions: 'dontDisplay' },
      }], { synchronousExecution: true });

      const sel2 = selRes2[0]?.selection;
      task.cropLeft = Math.max(0, Math.round(sel2.left._value));
      task.cropTop = Math.max(0, Math.round(sel2.top._value));
      const cropRight = Math.min(task.docW, Math.round(sel2.right._value));
      const cropBottom = Math.min(task.docH, Math.round(sel2.bottom._value));
      task.cropW = cropRight - task.cropLeft;
      task.cropH = cropBottom - task.cropTop;

      await batchPlay([{
        _obj: 'copyToLayer',
        _options: { dialogOptions: 'dontDisplay' },
      }], { synchronousExecution: true });

      const newLayer = doc.activeLayers[0];
      const pixObj = await imaging.getPixels({
        sourceBounds: {
          left: task.cropLeft,
          top: task.cropTop,
          width: task.cropW,
          height: task.cropH,
        },
        componentSize: 8,
        colorSpace: 'RGB',
        includeAlpha: true,
        layerID: newLayer.id,
      });
      const pixData = await pixObj.imageData.getData();
      const pixBuf = new Uint8Array(pixData.buffer.slice(0));
      pixObj.imageData.dispose();

      await batchPlay([{
        _obj: 'delete',
        _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
        _options: { dialogOptions: 'dontDisplay' },
      }], { synchronousExecution: true });

      const tmpDoc = await app.createDocument({
        width: task.cropW,
        height: task.cropH,
        resolution: doc.resolution,
        mode: 'RGBColorMode',
        fill: 'transparent',
      });
      app.activeDocument = tmpDoc;

      const imgData = await imaging.createImageDataFromBuffer(
        pixBuf,
        {
          width: task.cropW,
          height: task.cropH,
          components: 4,
          chunky: true,
          colorSpace: 'RGB',
          colorProfile: 'sRGB IEC61966-2.1',
        }
      );
      await imaging.putPixels({
        layerID: tmpDoc.activeLayers[0].id,
        imageData: imgData,
        targetBounds: { left: 0, top: 0 },
        replace: true,
        commandName: 'Write Send Pixels',
      });
      imgData.dispose();

      const sendFile = await dataDir.createFile(`eb_${task.id}_send.png`, { overwrite: true });
      task.sendPath = sendFile.nativePath;
      await tmpDoc.saveAs.png(sendFile, {}, true);
      await tmpDoc.closeWithoutSaving();
      app.activeDocument = doc;
    }, { commandName: 'Erect Banana - Prepare Task' });
  }

  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      const apiKey = apiKeyEl.value.trim();
      if (!apiKey) { setStatus('请先填写灵客 API Key', 'err'); return; }
      setStatus('测试连通性...', 'busy');
      try {
        const conn = await getConnection();
        conn.send(JSON.stringify({ type: 'ping' }));
        const resp = await fetch(`${API_BASE}/v1beta/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (resp.ok) setStatus('Bridge 正常 + 灵客 API 连通正常', 'ok');
        else setStatus('Bridge 正常，灵客 API 错误: ' + resp.status, 'err');
      } catch (e) {
        setStatus(e.message, 'err');
      }
    });
  }

  if (runBtn) {
    runBtn.addEventListener('click', async () => {
      if (preparing) return;

      const apiKey = apiKeyEl.value.trim();
      const prompt = promptEl.value.trim();
      const selectedModel = modelEl?.value ?? DEFAULT_MODEL;
      const model = ALLOWED_MODELS.has(selectedModel) ? selectedModel : DEFAULT_MODEL;
      const imageSize = '2K';
      const doc = app.activeDocument;

      if (!apiKey) { setStatus('请填写灵客 API Key', 'err'); return; }
      if (!prompt) { setStatus('请输入修改指令', 'err'); return; }
      if (!doc) { setStatus('没有打开的文档', 'err'); return; }

      const task = {
        id: makeTaskId(),
        createdAt: Date.now(),
        status: 'preparing',
        step: 'preparing',
        detail: '准备选区',
        apiKey,
        prompt,
        model,
        imageSize,
        doc,
        docName: doc.title || doc.name || '未命名文档',
        refPaths: refImages.map(r => r.nativePath),
        sendPath: null,
        compositePath: null,
        featherPx: 10,
        cropLeft: 0,
        cropTop: 0,
        cropW: 0,
        cropH: 0,
        docW: 0,
        docH: 0,
      };
      tasks.set(task.id, task);
      renderTasks();
      setPreparing(true);

      try {
        await saveSettings(apiKey, model);
        await prepareTask(task);
        updateTask(task.id, { status: 'running', detail: '已提交到 bridge' });
        setStatus('任务已提交，可以切换文档继续处理', 'ok');
        await sendFillTask(task);
      } catch (e) {
        updateTask(task.id, { status: 'error', detail: e.message });
        setStatus('准备任务失败: ' + e.message, 'err');
      } finally {
        setPreparing(false);
      }
    });
  }

  if (refBtn) {
    refBtn.addEventListener('click', async () => {
      if (refImages.length >= MAX_REF_IMAGES) {
        setStatus(`最多添加 ${MAX_REF_IMAGES} 张参考图`, 'err');
        return;
      }
      try {
        const picked = await fs.getFileForOpening({
          allowMultiple: true,
          types: ['png', 'jpg', 'jpeg', 'webp'],
        });
        const files = normalizePickedFiles(picked);
        if (!files.length) {
          setStatus('没有选择参考图', 'err');
          return;
        }
        for (const file of files) {
          if (refImages.length >= MAX_REF_IMAGES) break;
          const ref = {
            id: makeTaskId(),
            name: file.name || String(file.nativePath || '').split(/[\\/]/).pop() || '参考图',
            nativePath: file.nativePath,
            previewSrcs: [],
            previewIndex: 0,
          };
          refImages.push(ref);
          renderRefs();

          try {
            ref.previewSrcs = await makePreviewSrcs(file);
            ref.previewIndex = 0;
          } catch (previewError) {
            console.log('[EB] preview failed', previewError.message);
          }
        }
        renderRefs();
        setStatus(`已添加 ${refImages.length} 张参考图`, 'ok');
      } catch (e) {
        setStatus('参考图选择失败: ' + e.message, 'err');
        console.log('[EB] reference pick cancelled or failed', e.message);
      }
    });
  }

  if (refClearBtn) {
    refClearBtn.addEventListener('click', () => {
      refImages.forEach(releaseRef);
      refImages.splice(0, refImages.length);
      renderRefs();
    });
  }

  if (refGrid) {
    refGrid.addEventListener('click', (e) => {
      const id = e.target?.dataset?.refRemove;
      if (!id) return;
      const idx = refImages.findIndex(r => r.id === id);
      if (idx >= 0) {
        releaseRef(refImages[idx]);
        refImages.splice(idx, 1);
      }
      renderRefs();
    });
  }

  if (taskListEl) {
    taskListEl.addEventListener('click', (e) => {
      const id = e.target?.dataset?.placeTask;
      if (id) placeTaskResult(id, false);
    });
  }

  await loadSavedSettings();
  setStatus('Ready');
  renderRefs();
  renderTasks();
  console.log('[EB] main.js loaded OK');
})();
