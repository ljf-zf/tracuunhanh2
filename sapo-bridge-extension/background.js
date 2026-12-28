let bridgeSocket = null;
let reconnectTimer = null;
let pingTimer = null;
let connecting = false;
let pendingAuthSync = null;
let authSyncTimer = null;
let lastAuthSyncFingerprint = '';
let authSyncRunning = false;

async function getConfig() {
  return await chrome.storage.local.get(['workerUrl', 'bridgeToken', 'syncSecret']);
}
function queueSapoAuthSync(auth) {
  if (!auth || (!auth.authorization && !auth.xMarketToken)) return;
  pendingAuthSync = auth;
  if (authSyncTimer) return;
  authSyncTimer = setTimeout(flushSapoAuthSync, 500);
}
async function flushSapoAuthSync() {
  clearTimeout(authSyncTimer);
  authSyncTimer = null;
  if (authSyncRunning || !pendingAuthSync) return;
  authSyncRunning = true;
  const auth = pendingAuthSync;
  pendingAuthSync = null;
  try {
    const config = await getConfig();
    const workerUrl = String(config.workerUrl || '').trim().replace(/\/+$/, '');
    const syncSecret = String(config.syncSecret || '').trim();
    if (!workerUrl || !syncSecret) {
      console.info('[Sapo Print Bridge] Chưa cấu hình SAPO_SYNC_SECRET; bỏ qua tự đồng bộ phiên.');
      return;
    }
    const fingerprint = [
      String(auth.authorization || '').slice(-32),
      String(auth.xMarketToken || '').slice(-32),
      String(auth.xMarketAccountId || ''),
      String(auth.connectionIds || ''),
      String(auth.channelType || '')
    ].join('|');
    if (fingerprint === lastAuthSyncFingerprint) return;
    const response = await fetch(`${workerUrl}/api/sync-sapo-auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Sapo-Sync-Key': syncSecret },
      body: JSON.stringify({
        authorization: String(auth.authorization || ''),
        xMarketToken: String(auth.xMarketToken || ''),
        xMarketAccountId: String(auth.xMarketAccountId || ''),
        connectionIds: String(auth.connectionIds || ''),
        channelType: String(auth.channelType || ''),
        sortBy: String(auth.sortBy || ''),
        orderBy: String(auth.orderBy || ''),
        capturedAt: Date.now()
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      console.warn('[Sapo Print Bridge] Không đồng bộ được phiên Sapo:', result.error || response.status);
    } else {
      lastAuthSyncFingerprint = fingerprint;
      console.info('[Sapo Print Bridge] Đã tự đồng bộ phiên Sapo lên Worker.');
    }
  } catch (error) {
    console.warn('[Sapo Print Bridge] Lỗi tự đồng bộ phiên Sapo:', error.message);
  } finally {
    authSyncRunning = false;
    if (pendingAuthSync && !authSyncTimer) authSyncTimer = setTimeout(flushSapoAuthSync, 300);
  }
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectBridge(); }, 5000);
}
async function connectBridge() {
  if (connecting || bridgeSocket?.readyState === WebSocket.OPEN) return;
  connecting = true;
  const config = await getConfig();
  const workerUrl = String(config.workerUrl || '').trim().replace(/\/+$/, '');
  const token = String(config.bridgeToken || '').trim();
  if (!workerUrl || !token) { connecting = false; return; }
  try {
    const url = new URL('/api/sapo/bridge/connect', workerUrl);
    url.protocol = 'wss:';
    const socket = new WebSocket(url.href, [`sapo-bridge.${token}`]);
    bridgeSocket = socket;
    socket.onopen = () => {
      connecting = false;
      socket.send(JSON.stringify({ type: 'bridge-hello', version: '1.0.0' }));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
      }, 20000);
    };
    socket.onmessage = async event => {
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      if (message.type === 'trigger-sapo-print') {
        const ok = await sendTriggerToSapoTab(message);
        if (!ok.ok) {
          socket.send(JSON.stringify({ type: 'bridge-trigger-error', requestId: message.requestId, error: ok.error }));
        }
      }
    };
    socket.onclose = () => {
      connecting = false; clearInterval(pingTimer); pingTimer = null;
      if (bridgeSocket === socket) bridgeSocket = null;
      scheduleReconnect();
    };
    socket.onerror = () => { try { socket.close(); } catch (_) {} };
  } catch (_) { connecting = false; scheduleReconnect(); }
}

chrome.runtime.onInstalled.addListener(connectBridge);
chrome.runtime.onStartup.addListener(connectBridge);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.workerUrl || changes.bridgeToken)) {
    try { bridgeSocket?.close(); } catch (_) {}
    connectBridge();
  }
});
connectBridge();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'SAPO_CONTEXT') {
    if (/mysapogo\.com|market-place\.sapoapps\.vn/i.test(sender.url || sender.tab?.url || '')) {
      chrome.storage.local.set({
        sapoTabId: sender.tab?.id || 0, sapoFrameId: sender.frameId || 0,
        sapoClientId: String(message.context?.clientId || ''),
        sapoAccountId: String(message.context?.accountId || ''),
        sapoConnectionIds: String(message.context?.connectionIds || ''),
        sapoChannelType: String(message.context?.channelType || ''),
        sapoSortBy: String(message.context?.sortBy || ''),
        sapoOrderBy: String(message.context?.orderBy || '')
      });
    }
  }
  if (message?.type === 'GET_SAPO_CONTEXT') {
    chrome.storage.local.get(['sapoClientId', 'sapoAccountId', 'sapoConnectionIds', 'sapoChannelType', 'sapoSortBy', 'sapoOrderBy'], value => sendResponse({
      clientId: value.sapoClientId || '',
      accountId: value.sapoAccountId || '',
      connectionIds: value.sapoConnectionIds || '',
      channelType: value.sapoChannelType || '',
      sortBy: value.sapoSortBy || '',
      orderBy: value.sapoOrderBy || ''
    }));
    return true;
  }
  if (message?.type === 'SAPO_AUTH_CAPTURE') {
    if (!/mysapogo\.com|market-place\.sapoapps\.vn/i.test(sender.url || sender.tab?.url || '')) return;
    queueSapoAuthSync(message.auth);
  }
  if (message?.type === 'SAPO_PRINT_EVENT') {
    if (!/mysapogo\.com|market-place\.sapoapps\.vn/i.test(sender.url || sender.tab?.url || '')) return;
    const event = message.event;
    if (!event || event.type !== 'PRINT_ORDER' || event.status !== 'SUCCESS' || !Array.isArray(event.order_bills)) return;
    getConfig().then(async config => {
      const workerUrl = String(config.workerUrl || '').trim().replace(/\/+$/, '');
      const bridgeToken = String(config.bridgeToken || '').trim();
      if (!workerUrl || !bridgeToken) return;
      try {
        const response = await fetch(`${workerUrl}/api/sapo/print-event`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'X-Sapo-Bridge-Key': bridgeToken },
          body: JSON.stringify({ event })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) console.warn('[Sapo Print Bridge] Worker từ chối sự kiện:', result.error || response.status);
        else console.info('[Sapo Print Bridge] Đã đồng bộ PDF vận đơn:', result.saved);
      } catch (error) { console.warn('[Sapo Print Bridge] Không gửi được sự kiện:', error.message); }
      inspectBillsForAhamove(event.order_bills).catch(() => {});
    });
  }
  if (message?.type === 'SAPO_TRIGGER_ERROR' && bridgeSocket?.readyState === WebSocket.OPEN) {
    bridgeSocket.send(JSON.stringify({ type: 'bridge-trigger-error', requestId: message.requestId, error: message.error }));
  }
});

// ============================================================
// v17: Tự động soi bill PDF phát hiện Ahamove (1 đơn/lượt)
// ============================================================
let activeCarrierScan = null;
let carrierScanBusy = false;
let carrierScanTimer = null;

async function sendTriggerToSapoTab(command) {
  const saved = await chrome.storage.local.get(['sapoTabId', 'sapoFrameId']);
  let targetTabId = Number(saved.sapoTabId) || 0;
  let targetFrameId = Number(saved.sapoFrameId) || 0;
  if (!targetTabId) {
    const tabs = await chrome.tabs.query({ url: ['https://market-place.sapoapps.vn/*', 'https://*.mysapogo.com/*'] });
    const tab = tabs.find(item => item.active) || tabs[0];
    if (tab?.id) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => []);
      const frame = frames.find(item => /market-place\.sapoapps\.vn|mysapogo\.com/i.test(item.url)) || frames[0];
      targetTabId = tab.id;
      targetFrameId = frame?.frameId || 0;
    }
  }
  if (!targetTabId) return { ok: false, error: 'Không tìm thấy tab Sapo đang mở trên Edge.' };
  return await new Promise(resolve => {
    chrome.tabs.sendMessage(targetTabId, { type: 'TRIGGER_SAPO_PRINT', command }, { frameId: targetFrameId }, response => {
      if (chrome.runtime.lastError || response?.ok === false) {
        resolve({ ok: false, error: response?.error || 'Không gửi được lệnh tới tab Sapo.' });
      } else {
        resolve({ ok: true });
      }
    });
  });
}

async function inflateBytes(bytes) {
  if (typeof DecompressionStream !== 'function') return null;
  for (const format of ['deflate', 'deflate-raw']) {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 2 * 1024 * 1024) break;
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      return new TextDecoder('latin1').decode(out);
    } catch (_) {}
  }
  return null;
}

async function detectAhamoveInPdf(pdfUrl) {
  if (!pdfUrl || !/^https:\/\//i.test(pdfUrl)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(pdfUrl, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 64 || buf.byteLength > 4 * 1024 * 1024) return null;
    const bytes = new Uint8Array(buf);
    const latin = new TextDecoder('latin1').decode(bytes);
    if (/ahamove/i.test(latin)) return 'Ahamove';

    // Scan FlateDecode PDF streams natively using DecompressionStream
    let pos = 0;
    let streamsChecked = 0;
    while (pos < latin.length && streamsChecked < 40) {
      const sIdx = latin.indexOf('stream', pos);
      if (sIdx < 0) break;
      let dataStart = sIdx + 6;
      if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
      else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') dataStart += 1;
      else { pos = dataStart; continue; }
      const eIdx = latin.indexOf('endstream', dataStart);
      if (eIdx < 0) break;
      let dataEnd = eIdx;
      while (dataEnd > dataStart && (latin[dataEnd - 1] === '\n' || latin[dataEnd - 1] === '\r')) dataEnd--;
      const slice = bytes.subarray(dataStart, dataEnd);
      pos = eIdx + 9;
      if (slice.byteLength < 8 || slice.byteLength > 512 * 1024) continue;
      streamsChecked++;
      const text = await inflateBytes(slice);
      if (text && /ahamove/i.test(text)) return 'Ahamove';
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function reportCarrierResult({ trackingCode, orderId = '', orderCode = '', carrier = null, status = 'unknown' }) {
  const config = await getConfig();
  const workerUrl = String(config.workerUrl || '').trim().replace(/\/+$/, '');
  const bridgeToken = String(config.bridgeToken || '').trim();
  if (!workerUrl || !bridgeToken || !trackingCode) return;
  try {
    await fetch(`${workerUrl}/api/carrier/result`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Sapo-Bridge-Key': bridgeToken },
      body: JSON.stringify({ trackingCode, orderId, orderCode, carrier, status })
    });
  } catch (_) {}
}

async function inspectBillsForAhamove(orderBills) {
  if (!Array.isArray(orderBills) || !orderBills.length) return;
  for (const bill of orderBills) {
    const pdfUrl = String(bill.bill_url || bill.pdf_url || bill.url || '').trim();
    const orderId = String(bill.order_id || bill.id || '').trim();
    const orderCode = String(bill.order_code || bill.code || '').trim();
    const trackingCode = String(bill.tracking_code || bill.tracking_number || '').trim().toUpperCase();
    const matchedActive = activeCarrierScan && (
      (orderId && String(activeCarrierScan.orderId) === orderId) ||
      (orderCode && String(activeCarrierScan.orderCode) === orderCode) ||
      (trackingCode && String(activeCarrierScan.trackingCode).toUpperCase() === trackingCode)
    );
    const targetTracking = trackingCode || (matchedActive ? String(activeCarrierScan.trackingCode).toUpperCase() : '');
    if (!pdfUrl || !targetTracking) continue;
    const found = await detectAhamoveInPdf(pdfUrl);
    if (found === 'Ahamove') {
      console.info('[Sapo Print Bridge] Phát hiện Ahamove từ bill gốc:', targetTracking);
      await reportCarrierResult({ trackingCode: targetTracking, orderId, orderCode, carrier: 'Ahamove', status: 'done' });
      if (matchedActive && activeCarrierScan.resolve) {
        activeCarrierScan.resolve({ done: true, carrier: 'Ahamove' });
        activeCarrierScan = null;
      }
    } else if (matchedActive && activeCarrierScan.resolve) {
      await reportCarrierResult({ trackingCode: targetTracking, orderId, orderCode, carrier: null, status: 'unknown' });
      activeCarrierScan.resolve({ done: true, carrier: null });
      activeCarrierScan = null;
    }
  }
}

async function pollNextCarrierScan() {
  if (carrierScanBusy || activeCarrierScan) return;
  const config = await getConfig();
  const workerUrl = String(config.workerUrl || '').trim().replace(/\/+$/, '');
  const bridgeToken = String(config.bridgeToken || '').trim();
  if (!workerUrl || !bridgeToken) return;
  carrierScanBusy = true;
  try {
    const res = await fetch(`${workerUrl}/api/carrier/pending?limit=1`, {
      headers: { 'X-Sapo-Bridge-Key': bridgeToken },
      cache: 'no-store'
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    const job = Array.isArray(data.jobs) ? data.jobs[0] : null;
    if (!job || !job.trackingCode || !job.orderId) return;
    const scanDone = new Promise(resolve => {
      const timeout = setTimeout(() => {
        if (activeCarrierScan && activeCarrierScan.trackingCode === job.trackingCode) {
          activeCarrierScan = null;
        }
        resolve({ done: false, timeout: true });
      }, 18000);
      activeCarrierScan = {
        trackingCode: String(job.trackingCode).toUpperCase(),
        orderId: String(job.orderId),
        orderCode: String(job.orderCode || ''),
        resolve: payload => { clearTimeout(timeout); resolve(payload); }
      };
    });
    const reqId = `carrier-scan-${Date.now()}`;
    const trig = await sendTriggerToSapoTab({ requestId: reqId, orderId: String(job.orderId), orderCode: String(job.orderCode || '') });
    if (!trig.ok) {
      if (activeCarrierScan?.resolve) activeCarrierScan.resolve({ done: false, error: trig.error });
      activeCarrierScan = null;
      await reportCarrierResult({ trackingCode: job.trackingCode, orderId: job.orderId, orderCode: job.orderCode, carrier: null, status: 'unknown' });
      return;
    }
    const outcome = await scanDone;
    if (outcome?.timeout) {
      await reportCarrierResult({ trackingCode: job.trackingCode, orderId: job.orderId, orderCode: job.orderCode, carrier: null, status: 'unknown' });
    }
  } catch (_) {
  } finally {
    carrierScanBusy = false;
  }
}

function startCarrierScanLoop() {
  if (carrierScanTimer) return;
  carrierScanTimer = setInterval(() => { pollNextCarrierScan(); }, 25000);
  setTimeout(() => { pollNextCarrierScan(); }, 6000);
}
startCarrierScanLoop();
