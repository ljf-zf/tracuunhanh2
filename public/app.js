const $ = (id) => document.getElementById(id);
const searchPanel = $('search-panel');
const resultsSection = $('results-section');
const statusEl = $('status');
let searchTimer = null;
let activeController = null;
let activeSearchRun = 0;
const originalPrefetchStarted = new Set();
const preparedOrderKeys = new Set();
let lastQuery = '';
let activeScope = 'hot';
let scannerStream = null;
let scannerFrame = 0;
let scannerOpen = false;
let scannerOpening = false;
let scannerIdleTimer = null;
let lastScanAt = 0;
let scanArmAt = 0;
let barcodeDetector = null;
const SCANNER_KEEP_WARM_MS = 25000;
const SCAN_INTERVAL_MS = 90;
const currentOrders = new Map();
const qrImageCache = new Map();
const clientSearchCache = new Map();
const CLIENT_SEARCH_CACHE_MS = 10000;
const ascamStatusCache = new Map();
const ASCAM_CACHE_MS = 15000;
let ascamCheckRun = 0;
let lastPrinterState = { connected: null, agentVersion: '', checkedAt: 0 };

function createJobId(prefix, key) {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `${prefix}:${String(key || '').slice(0, 40)}:${Date.now()}:${rand}`;
}

function setStatus(text = '', kind = '') {
  statusEl.textContent = text;
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}
function parseClientDate(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return new Date(value < 1e11 ? Math.round(value * 1000) : value);
  }
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{9,13}(\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num) || num <= 0) return null;
    return new Date(num < 1e11 ? Math.round(num * 1000) : num);
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}
function fmtDate(value) {
  const date = parseClientDate(value);
  if (!date) return 'Không có thời gian';
  const parts = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour12: false
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value || '';
  return `${get('hour')}:${get('minute')} ${get('day')}/${get('month')}/${get('year')}`;
}
function buildOrderCardHtml(order, opts = {}) {
  const key = String(order.id || order.code);
  currentOrders.set(key, order);
  const carrierLabel = order.carrier && order.carrier !== 'Chưa xác định' ? order.carrier : 'Chờ ĐVVC';
  const carrierUnknown = carrierLabel === 'Chờ ĐVVC';
  const statusClass = order.statusKey === 'cancelled' ? 'cancelled' : order.statusKey === 'delivered' ? 'delivered' : order.statusKey === 'shipping' ? 'shipping' : 'other';
  const daysLateBadge = opts.showDaysLate && Number(order.daysLate) > 0 ? `<span class="late-badge">Trễ ${Number(order.daysLate)} ngày</span>` : '';
  const items = order.items && order.items.length
    ? order.items.map(item => `<div class="product-row"><div class="product-main"><div class="sku-line"><span class="sku-name-group"><span class="product-sku">${item.sku ? escapeHtml(item.sku) : 'Chưa có SKU'}</span>${item.sku ? `<button type="button" class="sku-nhap-btn" data-nhap-sku="${escapeHtml(item.sku)}" aria-label="Tìm ${escapeHtml(item.sku)} trong Nhập hàng" title="Tìm trong Nhập hàng"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg></button>` : ''}</span><span class="qty">× ${Number(item.quantity) || 0}</span></div><div class="product-name">${escapeHtml(item.name)}${item.variant ? ` · ${escapeHtml(item.variant)}` : ''}</div></div></div>`).join('')
    : `<div class="empty-products">API chưa trả về chi tiết sản phẩm cho đơn này.</div>`;
  const cachedPack = ascamStatusCache.get(`${order.trackingCode || ''}|${order.code || ''}`);
  const packState = cachedPack && cachedPack.info ? cachedPack.info.state : '';
  const packLabel = packState === 'packed' ? 'Đã đóng gói' : packState === 'packing' ? 'Đang gói' : packState === 'unpacked' ? 'Chưa đóng gói' : '';
  const packClass = packState ? `pack-status ${packState}` : 'pack-status hidden';
  return `<article class="order-card" data-order-key="${escapeHtml(key)}">
    <div class="order-top">
      <div class="order-heading">
        <div class="order-code-row">
          <div class="order-code">${escapeHtml(order.code)}</div>
          ${daysLateBadge}
          <span class="order-status ${statusClass}">${escapeHtml(order.statusLabel || order.status || 'Chưa rõ trạng thái')}</span>
          <span class="${packClass}" data-pack-key="${escapeHtml(key)}">${escapeHtml(packLabel)}</span>
        </div>
      </div>
      <span class="carrier ${carrierUnknown ? 'unknown' : (carrierLabel.toLowerCase() === 'ahamove' ? 'ahamove' : '')}">${escapeHtml(carrierLabel)}</span>
    </div>
    <div class="order-meta-row">
      <span class="order-date">${escapeHtml(fmtDate(order.createdAt))}</span>
      ${order.trackingCode ? `<span class="meta-sep">·</span><span class="tracking-code">Mã vận đơn: ${escapeHtml(order.trackingCode)}</span>` : ''}
    </div>
    ${items}
    <div class="order-actions"><button type="button" class="print-button" data-print-qr="${escapeHtml(key)}">In QR</button><button type="button" class="print-original-button${preparedOrderKeys.has(key) ? ' prepared' : ''}" data-print-original="${escapeHtml(key)}">${preparedOrderKeys.has(key) ? 'In bill ⚡' : 'In bill'}</button></div>
  </article>`;
}
function renderOrders(data) {
  $('result-count').textContent = `${data.count} đơn`;
  $('result-subtitle').textContent = `Từ khóa “${data.query || ''}” · Đã kiểm tra ${data.scanned} đơn`;
  const results = $('results');
  currentOrders.clear();
  if (!data.orders.length) {
    results.innerHTML = data.hasMore
      ? `<div class="empty-state"><div class="empty-icon">⌕</div><strong>Đang tìm sâu hơn trong lịch sử…</strong><br>Đã quét ${Number(data.scanned) || 0} đơn. Hệ thống đang tiếp tục tìm các đơn cũ hơn.</div>`
      : `<div class="empty-state"><div class="empty-icon">⌕</div><strong>Chưa tìm thấy đơn phù hợp</strong><br>Đã kiểm tra ${Number(data.scanned) || 0} đơn. Thử mã đơn, mã vận đơn hoặc nhập đúng SKU khác.</div>`;
    return;
  }
  results.innerHTML = data.orders.map(order => buildOrderCardHtml(order)).join('');
  // Warm the first visible Sapo PDF while the operator reviews the result.
  prewarmVisibleOriginal();
  checkAscamPackingStatus(data.orders);
}


function applyPackBadge(key, info) {
  if (!info || !info.state) return;
  const els = document.querySelectorAll(`[data-pack-key="${CSS.escape(String(key))}"]`);
  if (!els.length) return;
  const label = info.state === 'packed' ? 'Đã đóng gói' : info.state === 'packing' ? 'Đang gói' : 'Chưa đóng gói';
  const title = (info.station || info.endedAt)
    ? [label, info.station, info.endedAt ? fmtDate(info.endedAt) : ''].filter(Boolean).join(' · ')
    : '';
  for (const el of els) {
    el.textContent = label;
    el.className = `pack-status ${info.state}`;
    if (title) el.title = title;
  }
}

async function checkAscamPackingStatus(orders) {
  const list = Array.isArray(orders) ? orders.slice(0, 20) : [];
  if (!list.length) return;
  const runId = ++ascamCheckRun;
  const now = Date.now();
  const toFetch = [];
  for (const order of list) {
    const key = String(order.id || order.code);
    const cacheKey = `${order.trackingCode || ''}|${order.code || ''}`;
    const cached = ascamStatusCache.get(cacheKey);
    if (cached && cached.expires > now) {
      applyPackBadge(key, cached.info);
    } else if (order.code || order.trackingCode) {
      toFetch.push({ key, cacheKey, code: order.code || '', trackingCode: order.trackingCode || '' });
    }
  }
  if (!toFetch.length) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch('/api/ascam/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: toFetch.map(({ key, code, trackingCode }) => ({ key, code, trackingCode })) }),
      signal: controller.signal
    });
    if (!res.ok || runId !== ascamCheckRun) return;
    const data = await res.json().catch(() => ({}));
    if (!data.ok || !data.results || runId !== ascamCheckRun) return;
    const exp = Date.now() + ASCAM_CACHE_MS;
    for (const item of toFetch) {
      const info = data.results[item.key];
      if (!info) continue;
      ascamStatusCache.set(item.cacheKey, { info, expires: exp });
      applyPackBadge(item.key, info);
    }
  } catch (_) {
    // Silent fallback when ASCAM or Print Agent is offline
  } finally {
    clearTimeout(timer);
  }
}

let prewarmObserver = null;
const prewarmDwellTimers = new Map();
let prewarmBudgetRemaining = 0;

function clearPrewarmQueue() {
  for (const timer of prewarmDwellTimers.values()) clearTimeout(timer);
  prewarmDwellTimers.clear();
  while (originalPrepareQueue.length) {
    const dropped = originalPrepareQueue.shift();
    if (originalPreparePromises.get(dropped.key) === dropped.promise) originalPreparePromises.delete(dropped.key);
    originalPrefetchStarted.delete(dropped.key);
    dropped.resolve(false);
  }
}

function prewarmVisibleOriginal() {
  if (prewarmObserver) { prewarmObserver.disconnect(); prewarmObserver = null; }
  clearPrewarmQueue();
  const cards = [...$('results').querySelectorAll('.order-card')].slice(0, 12);
  if (!cards.length) return;
  // Cap background prewarms per search to 6 so Sapo's async PDF queue is never flooded while scrolling.
  prewarmBudgetRemaining = 6;
  const immediateMode = cards.length <= 2;
  const startCard = (card, prioritize = false) => {
    if (prewarmBudgetRemaining <= 0) return;
    const button = card.querySelector('[data-print-original]');
    if (!button) return;
    const key = String(button.dataset.printOriginal || '');
    if (!key || originalPrefetchStarted.has(key) || originalPreparePromises.has(key)) return;
    prewarmBudgetRemaining--;
    originalPrefetchStarted.add(key);
    prepareOriginalOrder(key, { prioritize }).finally(() => {
      if (!originalPreparePromises.has(key)) originalPrefetchStarted.delete(key);
    });
  };
  if (immediateMode) {
    cards.forEach(card => startCard(card, false));
    return;
  }
  if ('IntersectionObserver' in window) {
    // Smart viewport dwell: only prewarm a card after the operator pauses on it for 600ms.
    prewarmObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const card = entry.target;
        if (entry.isIntersecting) {
          if (prewarmBudgetRemaining <= 0 || prewarmDwellTimers.has(card)) continue;
          const timer = setTimeout(() => {
            prewarmDwellTimers.delete(card);
            startCard(card, true);
            prewarmObserver?.unobserve(card);
          }, 600);
          prewarmDwellTimers.set(card, timer);
        } else if (prewarmDwellTimers.has(card)) {
          clearTimeout(prewarmDwellTimers.get(card));
          prewarmDwellTimers.delete(card);
        }
      }
    }, { rootMargin: '60px 0px', threshold: 0.35 });
    cards.forEach(card => prewarmObserver.observe(card));
  } else {
    cards.slice(0, 2).forEach((card, index) => setTimeout(() => startCard(card), 200 * index));
  }
}

async function updatePrinterStatus() {
  const indicator = $('printer-status');
  try {
    const response = await fetch('/api/print/status', { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    const connected = response.ok && Boolean(data.connected);
    const bridgeConnected = response.ok && Boolean(data.bridgeConnected);
    const ascamConnected = response.ok && Boolean(data.ascamConnected);
    const zaloConnected = response.ok && Boolean(data.zaloConnected);
    const version = String(data.agentVersion || '');
    lastPrinterState = { connected, bridgeConnected, ascamConnected, zaloConnected, agentVersion: version, checkedAt: Date.now() };
    indicator.className = 'printer-status';
    const agentDot = indicator.querySelector('.printer-agent-dot');
    const bridgeDot = indicator.querySelector('.printer-bridge-dot');
    const ascamDot = indicator.querySelector('.printer-ascam-dot');
    const zaloDot = indicator.querySelector('.printer-zalo-dot');
    agentDot.classList.toggle('connected', connected);
    agentDot.classList.toggle('disconnected', !connected);
    bridgeDot.classList.toggle('connected', bridgeConnected);
    bridgeDot.classList.toggle('disconnected', !bridgeConnected);
    if (ascamDot) {
      ascamDot.classList.toggle('connected', ascamConnected);
      ascamDot.classList.toggle('disconnected', !ascamConnected);
      ascamDot.title = ascamConnected ? 'ASCAM đã kết nối (hình thoi)' : 'ASCAM chưa kết nối (hình thoi)';
    }
    if (zaloDot) {
      zaloDot.classList.toggle('connected', zaloConnected);
      zaloDot.classList.toggle('disconnected', !zaloConnected);
      zaloDot.title = zaloConnected ? 'Zalo Bot đã sẵn sàng (tam giác)' : 'Zalo Bot thiếu Token/Gemini Key (tam giác)';
    }
    agentDot.title = connected ? `Máy in đã kết nối (tròn)${version ? ' · Agent v' + version : ''}` : 'Máy in chưa kết nối (tròn)';
    bridgeDot.title = bridgeConnected ? 'Bot PC Sapo đã kết nối (vuông)' : 'Bot PC Sapo chưa kết nối (vuông)';
    indicator.setAttribute('aria-label', `${agentDot.title}; ${bridgeDot.title}${ascamDot ? '; ' + ascamDot.title : ''}${zaloDot ? '; ' + zaloDot.title : ''}`);
  } catch (_) {
    indicator.className = 'printer-status';
    for (const dot of indicator.querySelectorAll('.printer-dot')) { dot.classList.remove('connected'); dot.classList.add('disconnected'); }
    indicator.setAttribute('aria-label', 'Không kiểm tra được trạng thái kết nối');
  }
}

async function buildQrLabelBase64(orderCode) {
  const codeText = String(orderCode || '').trim();
  const cached = qrImageCache.get(codeText);
  if (cached) return { imageBase64: cached, genMs: 0, cached: true };

  const t0 = performance.now();
  const qrHost = document.createElement('div');
  new QRCode(qrHost, {
    text: codeText,
    width: 256,
    height: 256,
    colorDark: '#000000',
    colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.M
  });

  const renderedCanvas = qrHost.querySelector('canvas');
  const renderedImage = qrHost.querySelector('img');
  let sourceDrawable = renderedCanvas;
  if (!sourceDrawable && renderedImage && renderedImage.src) {
    if (!renderedImage.complete) {
      await new Promise((resolve, reject) => {
        renderedImage.onload = resolve;
        renderedImage.onerror = reject;
      });
    }
    sourceDrawable = renderedImage;
  }
  if (!sourceDrawable) throw new Error('Không tạo được hình QR từ mã đơn hàng.');

  // 75 x 100 mm portrait at 203 DPI (599 x 800 px), QR target 35 mm (280 x 280 px), order code underneath.
  const page = document.createElement('canvas');
  page.width = 599;
  page.height = 800;
  const ctx = page.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, page.width, page.height);

  const side = 280;
  const gap = 70;
  let codeFontSize = 26;
  ctx.imageSmoothingEnabled = false;
  const qrX = Math.round((page.width - side) / 2);
  const groupHeight = side + gap + codeFontSize;
  const qrY = Math.round((page.height - groupHeight) / 2);
  ctx.drawImage(sourceDrawable, qrX, qrY, side, side);

  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `bold ${codeFontSize}px Arial, sans-serif`;
  while (ctx.measureText(codeText).width > page.width - 48 && codeFontSize > 12) {
    codeFontSize--;
    ctx.font = `bold ${codeFontSize}px Arial, sans-serif`;
  }
  ctx.fillText(codeText, page.width / 2, qrY + side + gap + codeFontSize);

  const imageBase64 = page.toDataURL('image/png').split(',')[1];
  qrImageCache.set(codeText, imageBase64);
  if (qrImageCache.size > 40) qrImageCache.delete(qrImageCache.keys().next().value);
  return { imageBase64, genMs: Math.round(performance.now() - t0), cached: false };
}

async function printQrOrder(orderKey, button) {
  const order = currentOrders.get(String(orderKey));
  if (!order || !String(order.code || '').trim()) {
    setStatus('Không tìm thấy mã đơn hàng để tạo QR. Hãy tra cứu lại.', 'error');
    return;
  }
  if (!window.QRCode) {
    setStatus('Không tải được thư viện tạo QR. Hãy tải lại trang.', 'error');
    return;
  }

  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Đang in QR…';

  try {
    setStatus(`Đang tạo QR đơn ${order.code}…`);
    const { imageBase64, genMs } = await buildQrLabelBase64(order.code);
    const jobId = createJobId('qr', order.code);
    const sendStarted = performance.now();

    const response = await fetch('/api/qr-print', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageBase64, copies: 1, jobName: `QR-${order.code}`, jobId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || data.message || 'Không gửi được lệnh in QR.');
    const totalMs = Math.round(performance.now() - sendStarted) + genMs;
    setStatus(`Đã gửi QR đơn ${order.code} đến ${data.printerName || 'máy in'} (${totalMs} ms).`, 'success');
    button.textContent = 'Đã gửi QR';
  } catch (error) {
    setStatus(error.message || 'Không in được QR.', 'error');
    button.textContent = originalText;
    button.disabled = false;
    updatePrinterStatus();
  }
}

let activeCustomQrCode = '';

async function buildQrPreviewDataUrl(text) {
  const codeText = String(text || '').trim();
  const qrHost = document.createElement('div');
  new QRCode(qrHost, {
    text: codeText,
    width: 256,
    height: 256,
    colorDark: '#000000',
    colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.M
  });
  const renderedCanvas = qrHost.querySelector('canvas');
  const renderedImage = qrHost.querySelector('img');
  if (renderedCanvas) return renderedCanvas.toDataURL('image/png');
  if (renderedImage && renderedImage.src) {
    if (!renderedImage.complete) {
      await new Promise((resolve, reject) => {
        renderedImage.onload = resolve;
        renderedImage.onerror = reject;
      });
    }
    return renderedImage.src;
  }
  throw new Error('Không tạo được hình QR.');
}

function hideCustomQrPanel() {
  const panel = $('custom-qr-panel');
  if (panel) panel.classList.add('hidden');
  activeCustomQrCode = '';
}

async function openCustomQrFromInput() {
  const input = $('last4');
  const raw = String(input ? input.value : '').trim();
  if (!raw) {
    setStatus('Nhập mã hoặc nội dung bất kỳ vào ô tìm kiếm rồi bấm Tạo QR.', 'error');
    if (input) input.focus();
    return;
  }
  if (!window.QRCode) {
    setStatus('Không tải được thư viện tạo QR. Hãy tải lại trang.', 'error');
    return;
  }
  try {
    const dataUrl = await buildQrPreviewDataUrl(raw);
    activeCustomQrCode = raw;
    const panel = $('custom-qr-panel');
    const img = $('custom-qr-img');
    const textEl = $('custom-qr-text');
    const printBtn = $('custom-qr-print');
    if (img) img.src = dataUrl;
    if (textEl) textEl.textContent = raw;
    if (printBtn) {
      printBtn.disabled = false;
      printBtn.textContent = 'In QR';
    }
    if (panel) panel.classList.remove('hidden');
    setStatus(`Đã tạo mã QR cho “${raw}”. Bấm In QR nếu muốn in ra giấy.`, 'success');
  } catch (error) {
    setStatus(error.message || 'Không tạo được mã QR.', 'error');
  }
}

async function printCustomQr(button) {
  const codeText = String(activeCustomQrCode || ($('last4') ? $('last4').value : '')).trim();
  if (!codeText) {
    setStatus('Không có nội dung để in QR.', 'error');
    return;
  }
  if (!window.QRCode) {
    setStatus('Không tải được thư viện tạo QR. Hãy tải lại trang.', 'error');
    return;
  }
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Đang in QR…';
  try {
    setStatus(`Đang tạo QR cho ${codeText}…`);
    const { imageBase64, genMs } = await buildQrLabelBase64(codeText);
    const jobId = createJobId('qr-custom', codeText);
    const sendStarted = performance.now();
    const response = await fetch('/api/qr-print', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageBase64, copies: 1, jobName: `QR-${codeText.slice(0, 40)}`, jobId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || data.message || 'Không gửi được lệnh in QR.');
    const totalMs = Math.round(performance.now() - sendStarted) + genMs;
    setStatus(`Đã gửi QR “${codeText}” đến ${data.printerName || 'máy in'} (${totalMs} ms).`, 'success');
    button.textContent = 'Đã gửi QR';
    setTimeout(() => {
      button.disabled = false;
      button.textContent = 'In QR';
    }, 1200);
  } catch (error) {
    setStatus(error.message || 'Không in được QR.', 'error');
    button.textContent = originalText;
    button.disabled = false;
    updatePrinterStatus();
  }
}

const originalPreparePromises = new Map();
const originalPrepareQueue = [];
let activeOriginalPreparations = 0;
const MAX_PARALLEL_ORIGINAL_PREPARES = 1;

function markBillPrepared(orderKey) {
  const key = String(orderKey || '');
  if (!key) return;
  preparedOrderKeys.add(key);
  if (preparedOrderKeys.size > 120) preparedOrderKeys.delete(preparedOrderKeys.keys().next().value);
  const btn = document.querySelector(`[data-print-original="${CSS.escape(key)}"]`);
  if (btn && !btn.disabled) {
    btn.textContent = 'In bill ⚡';
    btn.classList.add('prepared');
  }
}

function pumpOriginalPrepareQueue() {
  while (activeOriginalPreparations < MAX_PARALLEL_ORIGINAL_PREPARES && originalPrepareQueue.length) {
    const task = originalPrepareQueue.shift();
    activeOriginalPreparations++;
    (async () => {
      try {
        const response = await fetch('/api/print-original/prepare', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ order: { id: task.order.id, code: task.order.code } })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok || !data.prepared) throw new Error(data.error || 'Chưa chuẩn bị được PDF.');
        markBillPrepared(task.key);
        task.resolve(true);
      } catch (_) {
        if (originalPreparePromises.get(task.key) === task.promise) originalPreparePromises.delete(task.key);
        task.resolve(false);
      } finally {
        activeOriginalPreparations--;
        pumpOriginalPrepareQueue();
      }
    })();
  }
}

function prepareOriginalOrder(orderKey, { prioritize = false } = {}) {
  const key = String(orderKey);
  if (originalPreparePromises.has(key)) return originalPreparePromises.get(key);
  const order = currentOrders.get(key);
  if (!order) return Promise.resolve(false);
  let resolveTask;
  const promise = new Promise(resolve => { resolveTask = resolve; });
  originalPreparePromises.set(key, promise);
  const task = { key, order, promise, resolve: resolveTask };
  if (prioritize) originalPrepareQueue.unshift(task);
  else originalPrepareQueue.push(task);
  pumpOriginalPrepareQueue();
  return promise;
}

async function printOriginalOrder(orderKey, button) {
  const order = currentOrders.get(String(orderKey));
  if (!order) { setStatus('Không tìm thấy đơn hàng. Hãy tra cứu lại.', 'error'); return; }
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Đang in bill…';
  setStatus(`Đang gửi vận đơn gốc của ${order.code}…`);
  try {
    // Yield Sapo's queue immediately to the operator's real print click.
    clearPrewarmQueue();
    const sendStarted = performance.now();
    const jobId = createJobId('orig', order.id || order.code);
    const response = await fetch('/api/print-original', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        order: {
          id: order.id,
          code: order.code,
          items: Array.isArray(order.items)
            ? order.items
                .filter(it => it && String(it.sku || '').trim())
                .map(it => ({ sku: String(it.sku).trim(), quantity: Math.max(1, Number(it.quantity) || 1) }))
            : []
        },
        jobId
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || `Không in được vận đơn (${response.status}).`);
    markBillPrepared(orderKey);
    const totalMs = Math.round(performance.now() - sendStarted);
    const t = data.timings || {};
    const agentMs = Number(t.totalAgentMs || t.brokerDispatchMs || 0);
    let timeSummary = `${totalMs} ms`;
    if (t.sapoWaitMs && t.sapoWaitMs >= 500) {
      const sapoSec = (t.sapoWaitMs / 1000).toFixed(1);
      const printSec = (agentMs / 1000).toFixed(1);
      timeSummary = `${(totalMs / 1000).toFixed(1)}s · Sapo ${sapoSec}s · In ${printSec}s`;
    } else if (t.pdfPrefetched) {
      timeSummary = `${totalMs} ms · PDF sẵn`;
    }
    setStatus(`Đã gửi vận đơn Sapo của ${order.code} đến ${data.printerName || 'máy in'} (${timeSummary}).`, 'success');
    button.textContent = 'Đã gửi vận đơn';
  } catch (error) {
    setStatus(error.message, 'error');
    button.textContent = originalText;
    button.disabled = false;
    updatePrinterStatus();
  }
}

const selectedCarriers = new Set();
function getSelectedCarriersParam() {
  return [...selectedCarriers].sort().join(',');
}
function updateCarrierFilterUi() {
  const btn = $('carrier-filter-btn');
  const countEl = $('carrier-filter-count');
  const n = selectedCarriers.size;
  if (btn) btn.classList.toggle('has-selection', n > 0);
  if (countEl) {
    countEl.textContent = String(n);
    countEl.classList.toggle('hidden', n === 0);
  }
}
function closeCarrierPanel() {
  const panel = $('carrier-panel');
  const btn = $('carrier-filter-btn');
  if (panel) panel.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}
function toggleCarrierPanel() {
  const panel = $('carrier-panel');
  const btn = $('carrier-filter-btn');
  if (!panel || !btn) return;
  const willOpen = panel.classList.contains('hidden');
  if (willOpen) {
    panel.classList.remove('hidden', 'panel-drop-in');
    void panel.offsetWidth;
    panel.classList.add('panel-drop-in');
    btn.setAttribute('aria-expanded', 'true');
  } else {
    closeCarrierPanel();
  }
}

async function search(query, { force = false } = {}) {
  query = String(query || '').trim();
  const carriersParam = getSelectedCarriersParam();
  const hasCarriers = selectedCarriers.size > 0;
  if (!hasCarriers && query.length < 2) { setStatus('Nhập ít nhất 2 ký tự hoặc chọn ĐVVC để tra cứu.', 'error'); return; }
  const searchKey = `${query}|c:${carriersParam}`;
  if (!force && searchKey === lastQuery) return;
  lastQuery = searchKey;
  const runId = ++activeSearchRun;
  if (activeController) activeController.abort();
  activeController = new AbortController();
  const signal = activeController.signal;
  const searchStarted = performance.now();
  const cacheKey = `${activeScope}:${query.toLowerCase()}|c:${carriersParam.toLowerCase()}`;
  const cachedEntry = !force ? clientSearchCache.get(cacheKey) : null;
  if (cachedEntry && cachedEntry.expires > Date.now()) {
    resultsSection.classList.remove('hidden');
    renderOrders(cachedEntry.view);
    setStatus(`Đã tìm ${cachedEntry.view.count} đơn · đã kiểm tra ${cachedEntry.view.scanned} đơn (cache tức thì).`);
    return;
  }
  resultsSection.classList.remove('hidden');
  $('results').innerHTML = `<div class="empty-state">Đang tìm các đơn mới nhất…</div>`;
  setStatus('Đang kết nối Sapo…');

  const merged = new Map();
  let scanned = 0;
  let nextPage = 1;
  let finalData = null;
  try {
    while (nextPage && !signal.aborted && runId === activeSearchRun) {
      const params = new URLSearchParams({
        q: query,
        scope: activeScope,
        startPage: String(nextPage),
        batchSize: nextPage === 1 ? '1' : '3'
      });
      if (carriersParam) params.set('carriers', carriersParam);
      const requestStarted = performance.now();
      const response = await fetch(`/api/search?${params.toString()}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal
      });
      const raw = await response.text();
      let data = {};
      try { data = raw ? JSON.parse(raw) : {}; }
      catch (_) { throw new Error(`Worker trả phản hồi không phải JSON (HTTP ${response.status}).`); }
      if (!response.ok) {
        if (response.status === 503 && data.code === 'SAPO_AUTH_REQUIRED') {
          throw new Error('Chưa có phiên Sapo hợp lệ trên Worker. Hãy kiểm tra bot.mjs trên PC TV đã chạy và cấu hình đúng skuSyncSecret.');
        }
        throw new Error(data.error || `Không tìm được đơn hàng (HTTP ${response.status}).`);
      }
      if (runId !== activeSearchRun || signal.aborted) return;
      scanned += Number(data.scanned) || 0;
      for (const order of (data.orders || [])) {
        const key = String(order.id || order.code);
        merged.set(key, order);
      }
      finalData = data;
      const orders = [...merged.values()].sort((a, b) => (Number(b.createdTs) || 0) - (Number(a.createdTs) || 0));
      const view = {
        ...data,
        query,
        orders,
        count: orders.length,
        scanned,
        hasMore: Boolean(data.nextPage),
        partial: Boolean(data.partial && !data.nextPage)
      };
      nextPage = data.nextPage || null;
      if (nextPage) {
        renderOrders(view);
        const elapsed = ((performance.now() - requestStarted) / 1000).toFixed(1);
        setStatus(orders.length
          ? `Đã tìm thấy ${orders.length} đơn · đang quét sâu hơn (${scanned} đơn, ${elapsed}s lượt vừa rồi)…`
          : `Đang tìm trong lịch sử cũ hơn · đã quét ${scanned} đơn…`);
      }
    }
    if (runId !== activeSearchRun || signal.aborted) return;
    const finalOrders = [...merged.values()].sort((a, b) => (Number(b.createdTs) || 0) - (Number(a.createdTs) || 0));
    const partial = Boolean(finalData?.partial);
    const finalView = {
      ...(finalData || {}),
      query,
      orders: finalOrders,
      count: finalOrders.length,
      scanned,
      hasMore: false,
      partial
    };
    if (!partial) {
      clientSearchCache.set(cacheKey, { expires: Date.now() + CLIENT_SEARCH_CACHE_MS, view: finalView });
      if (clientSearchCache.size > 30) clientSearchCache.delete(clientSearchCache.keys().next().value);
    }
    renderOrders(finalView);
    const totalMs = Math.round(performance.now() - searchStarted);
    const modeNote = finalData?.searchMode === 'server-query' ? '' : (finalData?.cached || finalData?.searchMode === 'cache-sweep' ? ' · cache' : '');
    setStatus(`Đã tìm ${finalOrders.length} đơn · đã kiểm tra ${scanned} đơn (${totalMs} ms${modeNote}).`);
  } catch (error) {
    if (error.name !== 'AbortError' && runId === activeSearchRun) {
      $('results').innerHTML = `<div class="empty-state"><strong>Không tra cứu được</strong><br>${escapeHtml(error.message)}</div>`;
      setStatus(error.message, 'error');
    }
  }
}

function releaseCameraHardware() {
  if (scannerIdleTimer) { clearTimeout(scannerIdleTimer); scannerIdleTimer = null; }
  if (scannerStream) {
    scannerStream.getTracks().forEach(track => { try { track.stop(); } catch (_) {} });
    scannerStream = null;
  }
  const video = $('qr-video');
  if (video) {
    video.classList.remove('ready');
    try { video.pause(); } catch (_) {}
    video.srcObject = null;
  }
}
function hasWarmCameraStream() {
  return Boolean(scannerStream && scannerStream.getVideoTracks().some(track => track.readyState === 'live'));
}
async function stopScanner(releaseNow = false) {
  scannerOpen = false;
  if (scannerFrame) cancelAnimationFrame(scannerFrame);
  scannerFrame = 0;
  $('scanner-panel').classList.add('hidden');
  if (releaseNow) {
    releaseCameraHardware();
    return;
  }
  // Keep video stream live while hidden during short keep-warm window so resuming never flashes a stale frozen frame.
  if (scannerIdleTimer) clearTimeout(scannerIdleTimer);
  scannerIdleTimer = setTimeout(releaseCameraHardware, SCANNER_KEEP_WARM_MS);
}
async function scanFrame(now = 0) {
  if (!scannerOpen) return;
  const video = $('qr-video');
  const ts = now || performance.now();
  if (!barcodeDetector || !video || video.readyState < 2 || ts < scanArmAt || ts - lastScanAt < SCAN_INTERVAL_MS) {
    scannerFrame = requestAnimationFrame(scanFrame);
    return;
  }
  lastScanAt = now || performance.now();
  try {
    const codes = await barcodeDetector.detect(video);
    const found = codes.find(code => code.rawValue && String(code.rawValue).trim());
    if (found) {
      const value = String(found.rawValue).trim();
      $('last4').value = value;
      lastQuery = '';
      await stopScanner(false);
      search(value, { force:true });
      return;
    }
  } catch (_) {}
  if (scannerOpen) scannerFrame = requestAnimationFrame(scanFrame);
}
async function startScanner() {
  if (scannerOpening) return;
  if (scannerOpen) {
    await stopScanner(false);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('Trình duyệt không hỗ trợ camera. Hãy mở trang bằng HTTPS trên Edge/Chrome mới.', 'error');
    return;
  }
  if (!('BarcodeDetector' in window)) {
    setStatus('Trình duyệt này chưa hỗ trợ nhận diện QR trực tiếp. Hãy cập nhật Edge/Chrome mới nhất.', 'error');
    return;
  }
  scannerOpening = true;
  if (scannerIdleTimer) { clearTimeout(scannerIdleTimer); scannerIdleTimer = null; }
  try {
    if (!barcodeDetector) barcodeDetector = new BarcodeDetector({ formats:['qr_code'] });
    const video = $('qr-video');
    const warm = hasWarmCameraStream();
    $('scanner-panel').classList.remove('hidden');
    if (!warm) {
      video.classList.remove('ready');
      setStatus('Đang mở camera…');
      scannerStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      video.srcObject = scannerStream;
    } else if (video.srcObject !== scannerStream) {
      video.srcObject = scannerStream;
    }
    await video.play();
    const markReady = () => video.classList.add('ready');
    if (warm || video.readyState >= 2) {
      markReady();
    } else if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(markReady);
      setTimeout(markReady, 150);
    } else {
      video.addEventListener('loadeddata', markReady, { once: true });
      setTimeout(markReady, 150);
    }
    scannerOpen = true;
    lastScanAt = 0;
    scanArmAt = performance.now() + 260;
    setStatus('Đưa mã QR vào giữa khung hình để tự động tra cứu.');
    scannerFrame = requestAnimationFrame(scanFrame);
  } catch (error) {
    await stopScanner(true);
    setStatus(error.name === 'NotAllowedError' ? 'Chưa được cấp quyền camera. Hãy cho phép camera trong trình duyệt.' : 'Không mở được camera. Kiểm tra camera đang được ứng dụng khác sử dụng hay không.', 'error');
  } finally {
    scannerOpening = false;
  }
}
$('scan-button').addEventListener('click', startScanner);
$('scanner-close')?.addEventListener('click', () => stopScanner(false));
document.addEventListener('visibilitychange', () => { if (document.hidden) stopScanner(true); });
window.addEventListener('pagehide', () => stopScanner(true));
document.querySelectorAll('[data-scope]').forEach(button => button.addEventListener('click', () => {
  const scope = button.dataset.scope;
  if (scope === activeScope) return;
  activeScope = scope;
  document.querySelectorAll('[data-scope]').forEach(tab => {
    const selected = tab.dataset.scope === activeScope;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  });
  lastQuery = '';
  const query = $('last4').value.trim();
  if (query.length >= 2 || selectedCarriers.size > 0) search(query, { force:true });
  else {
    resultsSection.classList.add('hidden');
    setStatus(activeScope === 'all' ? 'Chế độ tất cả đơn hàng.' : 'Chế độ đơn hỏa tốc.');
  }
}));

$('carrier-filter-btn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleCarrierPanel();
});
$('carrier-panel')?.addEventListener('change', (e) => {
  const cb = e.target;
  if (!cb || cb.type !== 'checkbox') return;
  if (cb.checked) selectedCarriers.add(cb.value);
  else selectedCarriers.delete(cb.value);
  updateCarrierFilterUi();
});
$('carrier-clear-btn')?.addEventListener('click', () => {
  selectedCarriers.clear();
  document.querySelectorAll('#carrier-panel input[type="checkbox"]').forEach(cb => { cb.checked = false; });
  updateCarrierFilterUi();
  lastQuery = '';
});
$('carrier-apply-btn')?.addEventListener('click', () => {
  closeCarrierPanel();
  const query = $('last4').value.trim();
  if (query.length >= 2 || selectedCarriers.size > 0) {
    search(query, { force: true });
  } else {
    resultsSection.classList.add('hidden');
    setStatus('Chọn ít nhất 1 ĐVVC hoặc nhập từ khóa để tìm.');
  }
});
document.addEventListener('click', (e) => {
  const panel = $('carrier-panel');
  const btn = $('carrier-filter-btn');
  if (!panel || panel.classList.contains('hidden')) return;
  if (!panel.contains(e.target) && !btn?.contains(e.target)) {
    closeCarrierPanel();
  }
});

$('search-form').addEventListener('submit', event => { event.preventDefault(); search($('last4').value.trim(), { force:true }); });
$('last4').addEventListener('input', event => {
  clearTimeout(searchTimer);
  const value = event.target.value.trim();
  if (value.length >= 2) searchTimer = setTimeout(() => search(value), 250);
  else { lastQuery = ''; if (activeController) activeController.abort(); }
});
$('clear').addEventListener('click', () => {
  $('last4').value = '';
  lastQuery = '';
  if (activeController) activeController.abort();
  $('last4').focus();
  resultsSection.classList.add('hidden');
  hideCustomQrPanel();
  setStatus('');
});
if ($('custom-qr-button')) $('custom-qr-button').addEventListener('click', openCustomQrFromInput);
if ($('custom-qr-close')) $('custom-qr-close').addEventListener('click', hideCustomQrPanel);
if ($('custom-qr-print')) $('custom-qr-print').addEventListener('click', function () { printCustomQr(this); });
$('results').addEventListener('pointerover', event => {
  const button = event.target.closest('[data-print-original]');
  if (!button || button.contains(event.relatedTarget)) return;
  prepareOriginalOrder(button.dataset.printOriginal);
});
$('results').addEventListener('click', event => {
  const originalButton = event.target.closest('[data-print-original]');
  if (originalButton) { printOriginalOrder(originalButton.dataset.printOriginal, originalButton); return; }
  const qrButton = event.target.closest('[data-print-qr]');
  if (qrButton) printQrOrder(qrButton.dataset.printQr, qrButton);
});

let lateOrdersData = [];
let soonOrdersData = [];
let lateViewMode = 'late'; // 'late' | 'soon'

function getActiveLateList() {
  return lateViewMode === 'soon' ? soonOrdersData : lateOrdersData;
}

function getVnShortDate(ts) {
  const d = parseClientDate(ts);
  if (!d) return '';
  const parts = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).formatToParts(d);
  const g = t => parts.find(p => p.type === t)?.value || '';
  return { label: `${g('day')}/${g('month')}`, sortKey: Number(`${g('year')}${g('month')}${g('day')}`) };
}

function renderLateDateSummary(orders) {
  const el = $('late-date-summary');
  if (!el) return;
  const list = Array.isArray(orders) ? orders : [];
  if (!list.length) {
    el.innerHTML = `<span class="ld-empty">${lateViewMode === 'soon' ? 'Không có đơn sắp trễ' : 'Không có đơn trễ'}</span>`;
    return;
  }
  const byDay = new Map();
  for (const o of list) {
    const info = getVnShortDate(o.createdTs);
    if (!info || !info.label) continue;
    if (!byDay.has(info.sortKey)) byDay.set(info.sortKey, { label: info.label, count: 0 });
    byDay.get(info.sortKey).count++;
  }
  const sorted = [...byDay.entries()].sort((a, b) => b[0] - a[0]).map(e => e[1]);
  el.innerHTML = sorted.map(d =>
    `<span class="late-date-item"><span class="ld-day">${escapeHtml(d.label)}:</span><span class="ld-cnt">${d.count}</span></span>`
  ).join('<span class="ld-sep">|</span>');
}

function updateSoonTriggerUi(count) {
  const btn = $('soon-orders-trigger');
  const countEl = $('soon-trigger-count');
  if (!btn || !countEl) return;
  const n = Math.max(0, Number(count) || 0);
  countEl.textContent = String(n);
  countEl.classList.remove('hidden');
  btn.classList.toggle('calm', n === 0);
}

function updateLatePanelThemeAndSubtitle() {
  const panel = $('late-orders-panel');
  if (panel) panel.classList.toggle('soon-mode', lateViewMode === 'soon');
  const activeList = getActiveLateList();
  renderLateDateSummary(activeList);
  const label = lateViewMode === 'soon' ? 'đơn sắp trễ' : 'đơn trễ';
  if ($('late-subtitle')) $('late-subtitle').textContent = `${activeList.length} ${label} · ${lateMetaText}`;
}
let lateOrdersFilter = 'all';
let lateOrdersLoading = false;
let lateOrdersLoadedOnce = false;
let lateMetaText = '';

function getOrderPackState(order) {
  const cached = ascamStatusCache.get(`${order.trackingCode || ''}|${order.code || ''}`);
  return cached && cached.info && cached.info.state ? cached.info.state : 'unknown';
}

function updateLateTriggerUi(count) {
  const btn = $('late-orders-trigger');
  const countEl = $('late-trigger-count');
  if (!btn || !countEl) return;
  const n = Math.max(0, Number(count) || 0);
  countEl.textContent = String(n);
  countEl.classList.remove('hidden');
  btn.classList.toggle('calm', n === 0);
}

function updateLateFilterCounts() {
  const activeList = getActiveLateList();
  const total = activeList.length;
  let packed = 0;
  let unpacked = 0;
  for (const order of activeList) {
    const st = getOrderPackState(order);
    if (st === 'packed') packed++;
    else unpacked++;
  }
  if ($('late-count-all')) $('late-count-all').textContent = String(total);
  if ($('late-count-unpacked')) $('late-count-unpacked').textContent = String(unpacked);
  if ($('late-count-packed')) $('late-count-packed').textContent = String(packed);
}

function renderLateOrders() {
  const container = $('late-results');
  if (!container) return;
  const activeList = getActiveLateList();
  updateLateFilterCounts();
  const filtered = activeList.filter(order => {
    if (lateOrdersFilter === 'all') return true;
    const st = getOrderPackState(order);
    if (lateOrdersFilter === 'packed') return st === 'packed';
    return st !== 'packed';
  });
  const emptyTitle = lateViewMode === 'soon' ? 'Không có đơn sắp trễ' : 'Không có đơn trễ';
  const emptyDesc = lateViewMode === 'soon' ? 'Tuyệt vời! Không còn đơn chờ lấy nào ở mốc 2 ngày.' : 'Tuyệt vời! Không còn đơn chờ lấy nào trễ từ 3 ngày trở lên.';
  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">✓</div><strong>${activeList.length ? 'Không có đơn nào trong bộ lọc này' : emptyTitle}</strong><br>${activeList.length ? 'Chuyển sang bộ lọc khác để xem tất cả.' : emptyDesc}</div>`;
    return;
  }
  container.innerHTML = filtered.map(order => buildOrderCardHtml(order, { showDaysLate: true })).join('');
}

async function checkAscamForLateOrders(orders) {
  const list = Array.isArray(orders) ? orders : [];
  if (!list.length) return;
  const now = Date.now();
  const missing = [];
  for (const order of list) {
    const key = String(order.id || order.code);
    const cacheKey = `${order.trackingCode || ''}|${order.code || ''}`;
    const cached = ascamStatusCache.get(cacheKey);
    if (cached && cached.expires > now) {
      applyPackBadge(key, cached.info);
    } else if (order.code || order.trackingCode) {
      missing.push({ key, cacheKey, code: order.code || '', trackingCode: order.trackingCode || '' });
    }
  }
  updateLateFilterCounts();
  for (let i = 0; i < missing.length; i += 20) {
    const batch = missing.slice(i, i + 20);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch('/api/ascam/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: batch.map(({ key, code, trackingCode }) => ({ key, code, trackingCode })) }),
        signal: controller.signal
      });
      if (!res.ok) continue;
      const data = await res.json().catch(() => ({}));
      if (!data.ok || !data.results) continue;
      const exp = Date.now() + ASCAM_CACHE_MS;
      for (const item of batch) {
        const info = data.results[item.key];
        if (!info) continue;
        ascamStatusCache.set(item.cacheKey, { info, expires: exp });
        applyPackBadge(item.key, info);
      }
      updateLateFilterCounts();
      if (lateOrdersFilter !== 'all') renderLateOrders();
    } catch (_) {
    } finally {
      clearTimeout(timer);
    }
  }
}

async function loadLateOrders(options = {}) {
  const { force = false, silent = false } = options;
  if (lateOrdersLoading) return;
  lateOrdersLoading = true;
  const refreshBtn = $('late-refresh-button');
  if (refreshBtn && !silent) { refreshBtn.disabled = true; refreshBtn.classList.add('loading'); }
  if (!silent && $('late-subtitle')) $('late-subtitle').textContent = 'Đang quét đơn trễ trên Sapo…';
  try {
    const res = await fetch(`/api/late-orders?days=2${force ? '&refresh=1' : ''}`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Không tải được danh sách đơn trễ.');
    const allOrders = Array.isArray(data.orders) ? data.orders : [];
    lateOrdersData = allOrders.filter(o => Number(o.daysLate) >= 3);
    soonOrdersData = allOrders.filter(o => Number(o.daysLate) === 2);
    lateOrdersLoadedOnce = true;
    lateMetaText = `Đã quét ${Number(data.totalChecked) || 0} đơn`;
    updateLateTriggerUi(lateOrdersData.length);
    updateSoonTriggerUi(soonOrdersData.length);
    updateLatePanelThemeAndSubtitle();
    if (!silent) {
      renderLateOrders();
      checkAscamForLateOrders(getActiveLateList());
    }
  } catch (error) {
    if (!silent && $('late-subtitle')) $('late-subtitle').textContent = error.message || 'Lỗi tải đơn trễ.';
    if (!silent && $('late-results')) {
      $('late-results').innerHTML = `<div class="empty-state"><strong>Không tải được đơn trễ</strong><br>${escapeHtml(error.message || 'Hãy bấm Làm mới để thử lại.')}</div>`;
    }
  } finally {
    lateOrdersLoading = false;
    if (refreshBtn) { refreshBtn.disabled = false; refreshBtn.classList.remove('loading'); }
  }
}

function triggerPanelAnim(el, cls = 'panel-drop-in') {
  if (!el) return;
  el.classList.remove('panel-drop-in', 'panel-fade-in');
  void el.offsetWidth;
  el.classList.add(cls);
}

function openLateOrdersPanel(mode = 'late') {
  const latePanel = $('late-orders-panel');
  if (!latePanel) return;
  lateViewMode = mode === 'soon' ? 'soon' : 'late';
  searchPanel.classList.add('hidden');
  if ($('nhap-panel')) $('nhap-panel').classList.add('hidden');
  latePanel.classList.remove('hidden');
  triggerPanelAnim(latePanel, 'panel-drop-in');
  setStatus('');
  updateLatePanelThemeAndSubtitle();
  if (lateOrdersLoadedOnce) {
    renderLateOrders();
    checkAscamForLateOrders(getActiveLateList());
  } else {
    loadLateOrders({ force: false, silent: false });
  }
}

function closeLateOrdersPanel() {
  const latePanel = $('late-orders-panel');
  if (latePanel) latePanel.classList.add('hidden');
  searchPanel.classList.remove('hidden');
  triggerPanelAnim(searchPanel, 'panel-fade-in');
}

if ($('late-orders-trigger')) $('late-orders-trigger').addEventListener('click', () => {
  const latePanel = $('late-orders-panel');
  if (latePanel && !latePanel.classList.contains('hidden') && lateViewMode === 'late') closeLateOrdersPanel();
  else openLateOrdersPanel('late');
});
if ($('soon-orders-trigger')) $('soon-orders-trigger').addEventListener('click', () => {
  const latePanel = $('late-orders-panel');
  if (latePanel && !latePanel.classList.contains('hidden') && lateViewMode === 'soon') closeLateOrdersPanel();
  else openLateOrdersPanel('soon');
});
if ($('late-back-button')) $('late-back-button').addEventListener('click', closeLateOrdersPanel);
if ($('late-refresh-button')) $('late-refresh-button').addEventListener('click', () => loadLateOrders({ force: true, silent: false }));
if ($('late-filter-bar')) $('late-filter-bar').addEventListener('click', event => {
  const pill = event.target.closest('[data-late-filter]');
  if (!pill) return;
  lateOrdersFilter = pill.dataset.lateFilter || 'all';
  for (const el of $('late-filter-bar').querySelectorAll('[data-late-filter]')) {
    el.classList.toggle('active', el === pill);
  }
  renderLateOrders();
});
if ($('late-results')) {
  $('late-results').addEventListener('pointerover', event => {
    const button = event.target.closest('[data-print-original]');
    if (!button || button.contains(event.relatedTarget)) return;
    prepareOriginalOrder(button.dataset.printOriginal);
  });
  $('late-results').addEventListener('click', event => {
    const originalButton = event.target.closest('[data-print-original]');
    if (originalButton) { printOriginalOrder(originalButton.dataset.printOriginal, originalButton); return; }
    const qrButton = event.target.closest('[data-print-qr]');
    if (qrButton) printQrOrder(qrButton.dataset.printQr, qrButton);
  });
}


// ============================================================
// NHẬP HÀNG TAB (Golden Tech)
// ============================================================
let nhapMode = 'list'; // 'list' | 'total'
let nhapSortOrder = 'desc'; // 'desc' (mới -> cũ, mặc định trên web) | 'asc' (cũ -> mới)
let nhapLastReceipts = [];
let nhapLastSearchItems = [];
let nhapLastQuery = '';

function nhapParseDateKeyClient(ngay) {
  const m = String(ngay || '').match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (!m) return 0;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
  return y * 10000 + mo * 100 + d;
}

function syncNhapSortUi() {
  const btn = $('nhap-sort-btn');
  if (!btn) return;
  btn.classList.toggle('sort-desc', nhapSortOrder === 'desc');
  btn.classList.toggle('sort-asc', nhapSortOrder === 'asc');
  btn.title = nhapSortOrder === 'desc'
    ? 'Đang xếp: Mới → Cũ (bấm để đảo)'
    : 'Đang xếp: Cũ → Mới (bấm để đảo)';
}
let nhapSearchTimer = null;
let nhapLoading = false;
let nhapReturnPanel = 'search'; // 'search' | 'late'

function nhapMoveCaretToEnd() {
  const inp = $('nhap-search');
  if (!inp) return;
  const len = inp.value.length;
  try { inp.setSelectionRange(len, len); } catch (_) {}
}

async function nhapCopyText(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (_) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (_) {
    return false;
  }
}

function openNhapWithSku(sku) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) return;
  nhapCopyText(cleanSku).then(ok => {
    if (ok) setStatus(`Đã copy: ${cleanSku}`, 'success');
  });
  const latePanel = $('late-orders-panel');
  nhapReturnPanel = (latePanel && !latePanel.classList.contains('hidden')) ? 'late' : 'search';
  const searchInput = $('nhap-search');
  const dateInput = $('nhap-date');
  if (searchInput) searchInput.value = cleanSku;
  if (dateInput) dateInput.value = '';
  nhapMode = 'list';
  if ($('nhap-tab-list')) {
    $('nhap-tab-list').classList.add('active');
    $('nhap-tab-list').setAttribute('aria-selected', 'true');
  }
  if ($('nhap-tab-total')) {
    $('nhap-tab-total').classList.remove('active');
    $('nhap-tab-total').setAttribute('aria-selected', 'false');
  }
  clearTimeout(nhapSearchTimer);
  openNhapPanel({ fromSku: true });
}

function nhapDateInputToVN(val) {
  const m = String(val || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function nhapFormatQty(it) {
  const sl = Number(it.so_luong) || 0;
  const ct = Number(it.cai_thung) || 0;
  const st = Number(it.so_thung) || 0;
  const dvt = String(it.dvt || '').trim();
  if (ct > 0 && st > 0) return `×${sl} (${st}x${ct})`;
  return dvt ? `×${sl} ${escapeHtml(dvt)}` : `×${sl}`;
}

function updateNhapTriggerBadge(count) {
  const el = $('nhap-trigger-count');
  if (!el) return;
  const n = Number(count) || 0;
  el.textContent = String(n);
  el.classList.toggle('hidden', n <= 0);
}

async function fetchNhapBadgeSilent() {
  try {
    const res = await fetch('/api/nhaphang/list?limit=1', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) updateNhapTriggerBadge(data.receiptCount || 0);
  } catch (_) {}
}

function renderNhapReceipts(receipts) {
  nhapLastReceipts = Array.isArray(receipts) ? receipts : [];
  const box = $('nhap-results');
  if (!box) return;
  if (!nhapLastReceipts.length) {
    box.innerHTML = '<div class="empty-state"><strong>Chưa có phiếu nào</strong><br>Gửi ảnh cho Bot Zalo hoặc bấm <b>Import JSON</b> để nạp dữ liệu cũ.</div>';
    return;
  }
  const sortedReceipts = [...nhapLastReceipts].sort((a, b) => {
    const ka = nhapParseDateKeyClient(a.ngay);
    const kb = nhapParseDateKeyClient(b.ngay);
    if (ka !== kb) return nhapSortOrder === 'desc' ? (kb - ka) : (ka - kb);
    const ca = Number(a.created_at) || 0;
    const cb = Number(b.created_at) || 0;
    return nhapSortOrder === 'desc' ? (cb - ca) : (ca - cb);
  });
  box.innerHTML = sortedReceipts.map(r => {
    const items = Array.isArray(r.items) ? r.items : [];
    const sp = String(r.so_phieu || '');
    const ngay = escapeHtml(r.ngay || 'Không rõ ngày');
    const itemsHtml = items.map(it =>
      `<div class="nhap-item-row">
        <span class="nhap-item-name">${escapeHtml(it.ten_hang || '')}</span>
        <span class="nhap-item-qty">${nhapFormatQty(it)}</span>
      </div>`
    ).join('');
    return `<article class="nhap-card" data-so-phieu="${escapeHtml(sp)}">
      <div class="nhap-card-head">
        <div>
          <div class="nhap-card-title">Ngày ${ngay} · ${items.length} mục</div>
          <div class="nhap-card-sub">${sp && !sp.startsWith('AUTO_') ? `Số phiếu: ${escapeHtml(sp)}` : 'Phiếu không mã'}</div>
        </div>
        <button type="button" class="nhap-del-btn" data-nhap-del="${escapeHtml(sp)}" aria-label="Xoá phiếu" title="Xoá phiếu"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>
      </div>
      <div class="nhap-card-items">${itemsHtml}</div>
    </article>`;
  }).join('');
}

function renderNhapSearchItems(items, query) {
  nhapLastSearchItems = Array.isArray(items) ? items : [];
  nhapLastQuery = String(query || '');
  const box = $('nhap-results');
  if (!box) return;
  if (!nhapLastSearchItems.length) {
    box.innerHTML = `<div class="empty-state"><strong>Không tìm thấy</strong><br>Không có mặt hàng nào khớp "${escapeHtml(query)}".</div>`;
    return;
  }
  const byDate = new Map();
  for (const it of items) {
    const d = String(it.ngay || 'Không rõ ngày').replace(/-/g, '/');
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(it);
  }
  const orderedEntries = [...byDate.entries()].sort((a, b) => {
    const ka = nhapParseDateKeyClient(a[0]);
    const kb = nhapParseDateKeyClient(b[0]);
    return nhapSortOrder === 'desc' ? (kb - ka) : (ka - kb);
  });
  const html = [];
  for (const [d, list] of orderedEntries) {
    const rows = list.map(it =>
      `<div class="nhap-item-row">
        <span class="nhap-item-name">${escapeHtml(it.ten_hang || '')}</span>
        <span class="nhap-item-qty">${nhapFormatQty(it)}</span>
      </div>`
    ).join('');
    html.push(`<article class="nhap-card">
      <div class="nhap-card-head">
        <div>
          <div class="nhap-card-title">Ngày ${escapeHtml(d)} · ${list.length} mục</div>
        </div>
      </div>
      <div class="nhap-card-items">${rows}</div>
    </article>`);
  }
  box.innerHTML = html.join('');
}

function renderNhapTotal(items) {
  const box = $('nhap-results');
  if (!box) return;
  if (!items.length) {
    box.innerHTML = '<div class="empty-state"><strong>Chưa có dữ liệu</strong><br>Chưa có mặt hàng nào để cộng dồn.</div>';
    return;
  }
  const rows = items.map(it =>
    `<div class="nhap-item-row">
      <span class="nhap-item-name">${escapeHtml(it.ten_hang || '')}</span>
      <span class="nhap-item-qty">×${Number(it.so_luong) || 0}${it.dvt ? ' ' + escapeHtml(it.dvt) : ''}</span>
    </div>`
  ).join('');
  box.innerHTML = `<article class="nhap-card"><div class="nhap-card-items">${rows}</div></article>`;
}

async function loadNhapView(opts = {}) {
  if (nhapLoading) return;
  nhapLoading = true;
  const sub = $('nhap-subtitle');
  const q = ($('nhap-search')?.value || '').trim();
  const dateVN = nhapDateInputToVN($('nhap-date')?.value || '');
  const refreshBtn = $('nhap-refresh-button');
  if (refreshBtn) { refreshBtn.disabled = true; refreshBtn.classList.add('loading'); }
  try {
    if (q) {
      const params = new URLSearchParams({ q });
      if (dateVN) params.set('date', dateVN);
      const res = await fetch(`/api/nhaphang/search?${params.toString()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Lỗi tra cứu nhập hàng.');
      const items = Array.isArray(data.items) ? data.items : [];
      if (sub) sub.textContent = "Nhập mã SKU hoặc tên hàng";
      renderNhapSearchItems(items, q);
      if (!items.length && opts.autoFocusOnEmpty && $('nhap-search')) {
        $('nhap-search').focus();
        setTimeout(nhapMoveCaretToEnd, 0);
      }
      return;
    }

    if (nhapMode === 'total') {
      const res = await fetch('/api/nhaphang/total', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Lỗi tải tổng hợp.');
      const items = Array.isArray(data.items) ? data.items : [];
      updateNhapTriggerBadge(data.receiptCount || 0);
      if (sub) sub.textContent = "Nhập mã SKU hoặc tên hàng";
      renderNhapTotal(items);
      return;
    }

    const params = new URLSearchParams({ limit: '300' });
    if (dateVN) params.set('date', dateVN);
    const res = await fetch(`/api/nhaphang/list?${params.toString()}`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Lỗi tải danh sách phiếu.');
    const receipts = Array.isArray(data.receipts) ? data.receipts : [];
    updateNhapTriggerBadge(data.receiptCount || 0);
    if (sub) sub.textContent = "Nhập mã SKU hoặc tên hàng";
    renderNhapReceipts(receipts);
  } catch (err) {
    if (sub) sub.textContent = err.message || 'Lỗi tải dữ liệu nhập hàng.';
    if ($('nhap-results')) {
      $('nhap-results').innerHTML = `<div class="empty-state"><strong>Không tải được dữ liệu</strong><br>${escapeHtml(err.message || '')}</div>`;
    }
  } finally {
    nhapLoading = false;
    if (refreshBtn) { refreshBtn.disabled = false; refreshBtn.classList.remove('loading'); }
  }
}

function openNhapPanel(opts = {}) {
  const panel = $('nhap-panel');
  if (!panel) return;
  if (!opts.fromSku) nhapReturnPanel = 'search';
  searchPanel.classList.add('hidden');
  if ($('late-orders-panel')) $('late-orders-panel').classList.add('hidden');
  panel.classList.remove('hidden');
  triggerPanelAnim(panel, 'panel-drop-in');
  if (!opts.fromSku) setStatus('');
  syncNhapDateUi();
  syncNhapSortUi();
  loadNhapView({ autoFocusOnEmpty: Boolean(opts.fromSku) });
}

function closeNhapPanel() {
  const panel = $('nhap-panel');
  if (panel) panel.classList.add('hidden');
  const latePanel = $('late-orders-panel');
  if (nhapReturnPanel === 'late' && latePanel) {
    latePanel.classList.remove('hidden');
    searchPanel.classList.add('hidden');
    triggerPanelAnim(latePanel, 'panel-fade-in');
  } else {
    searchPanel.classList.remove('hidden');
    triggerPanelAnim(searchPanel, 'panel-fade-in');
  }
  nhapReturnPanel = 'search';
}

if ($('nhap-trigger')) $('nhap-trigger').addEventListener('click', () => {
  const panel = $('nhap-panel');
  if (panel && !panel.classList.contains('hidden')) closeNhapPanel();
  else openNhapPanel();
});
if ($('nhap-back-button')) $('nhap-back-button').addEventListener('click', closeNhapPanel);
if ($('nhap-refresh-button')) $('nhap-refresh-button').addEventListener('click', loadNhapView);
function syncNhapDateUi() {
  const wrap = $('nhap-date-wrap');
  const inp = $('nhap-date');
  const clr = $('nhap-date-clear');
  const hasVal = Boolean(inp && inp.value);
  if (wrap) wrap.classList.toggle('has-value', hasVal);
  if (clr) clr.classList.toggle('hidden', !hasVal);
}
if ($('nhap-tab-list')) $('nhap-tab-list').addEventListener('click', () => {
  nhapMode = 'list';
  $('nhap-tab-list').classList.add('active');
  $('nhap-tab-list').setAttribute('aria-selected', 'true');
  if ($('nhap-tab-total')) {
    $('nhap-tab-total').classList.remove('active');
    $('nhap-tab-total').setAttribute('aria-selected', 'false');
  }
  loadNhapView();
});
if ($('nhap-tab-total')) $('nhap-tab-total').addEventListener('click', () => {
  nhapMode = 'total';
  $('nhap-tab-total').classList.add('active');
  $('nhap-tab-total').setAttribute('aria-selected', 'true');
  if ($('nhap-tab-list')) {
    $('nhap-tab-list').classList.remove('active');
    $('nhap-tab-list').setAttribute('aria-selected', 'false');
  }
  loadNhapView();
});
if ($('nhap-search-form')) $('nhap-search-form').addEventListener('submit', event => {
  event.preventDefault();
  clearTimeout(nhapSearchTimer);
  loadNhapView();
});
if ($('nhap-date-clear')) $('nhap-date-clear').addEventListener('click', () => {
  if ($('nhap-date')) $('nhap-date').value = '';
  syncNhapDateUi();
  loadNhapView();
});
if ($('nhap-sort-btn')) $('nhap-sort-btn').addEventListener('click', () => {
  nhapSortOrder = nhapSortOrder === 'desc' ? 'asc' : 'desc';
  syncNhapSortUi();
  const q = ($('nhap-search')?.value || '').trim();
  if (q && nhapLastSearchItems.length) renderNhapSearchItems(nhapLastSearchItems, nhapLastQuery || q);
  else if (nhapMode === 'list' && nhapLastReceipts.length) renderNhapReceipts(nhapLastReceipts);
});
if ($('nhap-search')) {
  $('nhap-search').addEventListener('focus', () => {
    setTimeout(nhapMoveCaretToEnd, 0);
  });
  $('nhap-search').addEventListener('click', () => {
    setTimeout(nhapMoveCaretToEnd, 0);
  });
}
if ($('nhap-search')) $('nhap-search').addEventListener('input', () => {
  clearTimeout(nhapSearchTimer);
  nhapSearchTimer = setTimeout(loadNhapView, 220);
});
if ($('nhap-search-clear')) $('nhap-search-clear').addEventListener('click', () => {
  if ($('nhap-search')) $('nhap-search').value = '';
  loadNhapView();
});
if ($('nhap-date')) $('nhap-date').addEventListener('change', () => { syncNhapDateUi(); loadNhapView(); });
if ($('nhap-import-btn') && $('nhap-import-file')) {
  $('nhap-import-btn').addEventListener('click', () => $('nhap-import-file').click());
  $('nhap-import-file').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await fetch('/api/nhaphang/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Import thất bại.');
      setStatus(`Đã import ${data.imported || 0} phiếu (${data.itemsAdded || 0} mục), bỏ qua ${data.skipped || 0} phiếu trùng.`, 'ok');
      await loadNhapView();
    } catch (err) {
      setStatus(`Lỗi import JSON: ${err.message || err}`, 'error');
    } finally {
      event.target.value = '';
    }
  });
}
if ($('nhap-results')) {
  $('nhap-results').addEventListener('click', async event => {
    const btn = event.target.closest('[data-nhap-del]');
    if (!btn) return;
    const sp = btn.dataset.nhapDel;
    if (!sp) return;
    if (!confirm(`Xoá phiếu ${sp}?`)) return;
    try {
      const res = await fetch('/api/nhaphang/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'so_phieu', so_phieu: sp })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'Không xoá được phiếu.');
      await loadNhapView();
    } catch (err) {
      setStatus(`Lỗi xoá phiếu: ${err.message || err}`, 'error');
    }
  });
}

(function init() { searchPanel.classList.remove('hidden'); setStatus('Sẵn sàng tra cứu đơn hàng.'); updatePrinterStatus(); setInterval(updatePrinterStatus, 30000); loadLateOrders({ force: false, silent: true }); setInterval(() => loadLateOrders({ force: false, silent: true }), 180000); fetchNhapBadgeSilent(); })();


document.addEventListener('click', event => {
  const skuBtn = event.target.closest('[data-nhap-sku]');
  if (!skuBtn) return;
  event.preventDefault();
  event.stopPropagation();
  openNhapWithSku(skuBtn.dataset.nhapSku);
});


// === v20: Cancel-request button, dropdown list & Phản hồi (ACCEPT / REJECT) ===
(function initCancelRequestsUI() {
  const btn = $('cancel-filter-btn');
  const countEl = $('cancel-filter-count');
  const panel = $('cancel-panel');
  const listEl = $('cancel-list');
  const refreshBtn = $('cancel-refresh-btn');
  if (!btn || !panel || !listEl) return;

  let cancelOrders = [];
  let expandedOrderId = '';
  let loading = false;

  function updateCancelBadge(n) {
    const num = Math.max(0, Number(n || 0));
    if (countEl) {
      countEl.textContent = num > 99 ? '99+' : String(num);
      countEl.classList.remove('hidden');
    }
    btn.classList.toggle('has-cancel', num > 0);
    btn.setAttribute('aria-label', `Yêu cầu hủy: ${num}`);
    btn.title = `Yêu cầu hủy (${num})`;
  }

  function renderCancelList() {
    if (!cancelOrders.length) {
      listEl.innerHTML = '<p class="cancel-empty">Không có đơn yêu cầu hủy.</p>';
      return;
    }
    listEl.innerHTML = cancelOrders.map(order => {
      const oid = String(order.orderId || order.id || '');
      const code = String(order.orderCode || order.code || oid);
      const shop = String(order.shopName || '').trim();
      const printed = Boolean(order.printed);
      const items = Array.isArray(order.items) ? order.items : [];
      const itemsHtml = items.length
        ? `<div class="cancel-items">${items.slice(0, 6).map(it => {
            const sku = escapeHtml(String(it.sku || it.model || it.name || 'SKU'));
            const qty = escapeHtml(String(it.qty ?? it.quantity ?? 1));
            return `<div class="cancel-item-row"><span class="cancel-item-sku">${sku}</span><span class="cancel-item-qty">×${qty}</span></div>`;
          }).join('')}</div>`
        : '';
      const isExpanded = expandedOrderId && expandedOrderId === oid;
      const actionHtml = isExpanded
        ? `<div class="cancel-choice-row">
             <button type="button" class="cancel-back-btn" data-cancel-back="1">Hủy</button>
             <button type="button" class="cancel-reject-btn" data-cancel-op="REJECT" data-cancel-oid="${escapeHtml(oid)}" data-cancel-code="${escapeHtml(code)}">Từ chối hủy</button>
             <button type="button" class="cancel-accept-btn" data-cancel-op="ACCEPT" data-cancel-oid="${escapeHtml(oid)}" data-cancel-code="${escapeHtml(code)}">Đồng ý hủy</button>
           </div>`
        : `<button type="button" class="cancel-reply-btn" data-cancel-reply="${escapeHtml(oid)}">Phản hồi</button>`;
      return `
        <article class="cancel-card" data-cancel-card="${escapeHtml(oid)}">
          <div class="cancel-card-top">
            <span class="cancel-order-code">${escapeHtml(code)}</span>
            <span class="cancel-badges">
              ${printed ? '<span class="cancel-pill printed">Đã in</span>' : ''}
              <span class="cancel-pill">Yêu cầu huỷ đơn</span>
            </span>
          </div>
          ${shop ? `<div class="cancel-shop">${escapeHtml(shop)}</div>` : ''}
          ${itemsHtml}
          <div class="cancel-actions">${actionHtml}</div>
        </article>`;
    }).join('');
  }

  async function loadCancelOrders({ force = false, silent = false } = {}) {
    if (loading) return;
    loading = true;
    if (!silent) listEl.innerHTML = '<p class="cancel-empty">Đang tải đơn yêu cầu hủy...</p>';
    try {
      const res = await fetch(`/api/cancel-orders${force ? '?refresh=1' : ''}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (!silent) listEl.innerHTML = `<p class="cancel-empty">${escapeHtml(data.error || 'Không tải được danh sách.')}</p>`;
        return;
      }
      cancelOrders = Array.isArray(data.orders) ? data.orders : [];
      updateCancelBadge(data.total ?? cancelOrders.length);
      if (!panel.classList.contains('hidden')) renderCancelList();
    } catch (err) {
      if (!silent) listEl.innerHTML = `<p class="cancel-empty">Lỗi kết nối: ${escapeHtml(err?.message || err)}</p>`;
    } finally {
      loading = false;
    }
  }

  function closeCarrierPanelIfOpen() {
    const carrierPanel = $('carrier-panel');
    const carrierBtn = $('carrier-filter-btn');
    if (carrierPanel && !carrierPanel.classList.contains('hidden')) {
      carrierPanel.classList.add('hidden');
      if (carrierBtn) carrierBtn.setAttribute('aria-expanded', 'false');
    }
  }

  btn.addEventListener('click', () => {
    const opening = panel.classList.contains('hidden');
    if (opening) {
      closeCarrierPanelIfOpen();
      panel.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
      loadCancelOrders({ force: true });
    } else {
      panel.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
    }
  });

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => loadCancelOrders({ force: true }));
  }

  listEl.addEventListener('click', async event => {
    const replyBtn = event.target.closest('[data-cancel-reply]');
    if (replyBtn) {
      expandedOrderId = replyBtn.dataset.cancelReply || '';
      renderCancelList();
      return;
    }
    if (event.target.closest('[data-cancel-back]')) {
      expandedOrderId = '';
      renderCancelList();
      return;
    }
    const opBtn = event.target.closest('[data-cancel-op]');
    if (!opBtn) return;
    const oid = opBtn.dataset.cancelOid || '';
    const code = opBtn.dataset.cancelCode || oid;
    const op = opBtn.dataset.cancelOp || '';
    const label = op === 'ACCEPT' ? 'ĐỒNG Ý HỦY' : 'TỪ CHỐI HỦY';
    if (!confirm(`Xác nhận ${label} đơn ${code}?`)) return;
    opBtn.disabled = true;
    try {
      const res = await fetch('/api/cancel-orders/respond', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ orderId: oid, operation: op })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        const errMsg = typeof data.error === 'string'
          ? data.error
          : (data.error ? JSON.stringify(data.error) : `Không thể ${label.toLowerCase()} đơn.`);
        throw new Error(errMsg);
      }
      expandedOrderId = '';
      cancelOrders = cancelOrders.filter(o => String(o.orderId || o.id || '') !== oid);
      updateCancelBadge(cancelOrders.length);
      renderCancelList();
      const doneMsg = `Đã ${op === 'ACCEPT' ? 'đồng ý hủy' : 'từ chối hủy'} đơn ${code}.`;
      setStatus(doneMsg, 'ok');
      if (typeof window.__showCancelToast === 'function') {
        window.__showCancelToast(doneMsg, op === 'ACCEPT' ? 'accept' : 'reject');
      }
    } catch (err) {
      opBtn.disabled = false;
      setStatus(`Lỗi phản hồi hủy đơn ${code}: ${err?.message || err}`, 'error');
    }
  });

  // Also close cancel panel if user opens carrier panel
  const carrierBtn = $('carrier-filter-btn');
  if (carrierBtn) {
    carrierBtn.addEventListener('click', () => {
      if (!panel.classList.contains('hidden')) {
        panel.classList.add('hidden');
        btn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  loadCancelOrders({ force: false, silent: true });
  setInterval(() => loadCancelOrders({ force: false, silent: true }), 180000);
})();



// === v26: Toast helper for cancel-request responses ===
window.__showCancelToast = function showCancelToast(message, kind = 'reject') {
  const host = $('cancel-toast-host');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `cancel-toast ${kind === 'accept' ? 'accept' : 'reject'}`;
  const icon = kind === 'accept' ? '✓' : '🛡';
  el.innerHTML = `<span>${icon} ${escapeHtml(String(message || ''))}</span><span class="cancel-toast-close" aria-hidden="true">×</span>`;
  const dismiss = () => {
    if (el.dataset.closing) return;
    el.dataset.closing = '1';
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  };
  el.addEventListener('click', dismiss);
  host.appendChild(el);
  setTimeout(dismiss, 3400);
};

// === v33: Smoke-Vanish (3s Idle Fire Respawn), Guaranteed Exact-Height Climb (Zigzag/Arc/Straight/Rocket) & Complete 2D Stickman Arena ===
(function initStickmanArenaV31Final() {
  const canvas = $('duel-canvas');
  const input = $('last4');
  if (!canvas || !input) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const DPR = Math.min(window.devicePixelRatio || 1, 2);
  let W = window.innerWidth;
  let H = window.innerHeight;
  function resize() {
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  resize();
  window.addEventListener('resize', resize);

  const GRAVITY = 900;
  const IDLE_RESPAWN_MS = 3000;

  // --- Smoke-Vanish on Interaction, Fire+Smoke Respawn after 3s Idle ---
  let hiddenByUser = false;
  let lastInteractionAt = 0;

  function recallAllSignalDots() {
    for (const [, ds] of dotStates.entries()) {
      if (ds.phase === 'falling' || ds.phase === 'rest') ds.phase = 'returning';
    }
  }

  function isPanelOpen(id) {
    const el = document.getElementById(id);
    if (!el || el.classList.contains('hidden')) return false;
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.offsetHeight > 4;
  }

  function hasBlockingUI() {
    if (document.activeElement === input) return true;
    if (String(input.value || '').trim().length > 0) return true;
    if (!isPanelOpen('search-panel')) return true;
    const blocking = ['nhap-panel', 'late-panel', 'soon-panel', 'cancel-panel', 'carrier-panel', 'custom-qr-panel', 'scanner-panel'];
    for (const id of blocking) if (isPanelOpen(id)) return true;
    return false;
  }

  function spawnSmokeBurst(x, y, count = 14, color = '#cbd5e1') {
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 25 + Math.random() * 95;
      smokes.push({
        x: x + (Math.random() - 0.5) * 14,
        y: y - 14 + (Math.random() - 0.5) * 18,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 35,
        r: 5 + Math.random() * 7,
        grow: 16 + Math.random() * 14,
        life: 0.45 + Math.random() * 0.35,
        max: 0.8,
        color
      });
    }
  }

  function spawnFireBurst(x, y, accent = '#f97316', count = 16) {
    for (let i = 0; i < count; i++) {
      const ang = -Math.PI * 0.5 + (Math.random() - 0.5) * 1.9;
      const spd = 55 + Math.random() * 160;
      const c = i % 3 === 0 ? '#fef08a' : (i % 3 === 1 ? '#fb923c' : accent);
      particles.push({
        x: x + (Math.random() - 0.5) * 14,
        y: y - 8 + (Math.random() - 0.5) * 16,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 20,
        r: 2.5 + Math.random() * 3.5,
        life: 0.32 + Math.random() * 0.3,
        max: 0.62,
        color: c,
        kind: 'fire'
      });
    }
    spawnSmokeBurst(x, y, 10, '#e2e8f0');
  }

  function vanishFighters() {
    if (hiddenByUser) return;
    hiddenByUser = true;
    recallAllSignalDots();
    // Puff of smoke right where each fighter stood!
    spawnSmokeBurst(left.x, left.y, 16, '#cbd5e1');
    spawnSmokeBurst(right.x, right.y, 16, '#cbd5e1');
    projectiles.length = 0;
    slashes.length = 0;
    shells.length = 0;
  }

  function pickRandomArenaPlatform(excludeEl = null) {
    updatePlatforms();
    // 90% focus on search card / input / buttons / tabs; rarely touch topbar
    const mainPool = platforms.filter(p => p.el !== excludeEl && p.top > 115 && !p.el?.classList?.contains('order-card'));
    if (mainPool.length) return mainPool[Math.floor(Math.random() * mainPool.length)];
    const fallback = platforms.filter(p => p.el !== excludeEl);
    if (fallback.length) return fallback[Math.floor(Math.random() * fallback.length)];
    return { x: W * 0.25, w: W * 0.5, cx: W * 0.5, top: H * 0.36, el: null };
  }
  function pickRandomTopPlatform() { return pickRandomArenaPlatform(null); }

  function respawnFighters() {
    if (!hiddenByUser) return;
    hiddenByUser = false;
    updatePlatforms();
    const p1 = pickRandomTopPlatform();
    const p2 = pickRandomTopPlatform();
    left.x = Math.max(26, Math.min(W - 26, p1.cx + (Math.random() - 0.5) * Math.min(60, p1.w * 0.5)));
    left.y = p1.top;
    left.vx = 0; left.vy = 0; left.mode = 'chase'; left.modeTimer = 0; left.lowTime = 0;
    left.diveAlpha = 1; left.grounded = p1.el ? p1 : null;
    left.comboLeft = 2 + Math.floor(Math.random() * 2);

    right.x = Math.max(26, Math.min(W - 26, p2.cx + (Math.random() - 0.5) * Math.min(60, p2.w * 0.5)));
    right.y = p2.top;
    if (Math.hypot(left.x - right.x, left.y - right.y) < 55) {
      right.x = Math.min(W - 28, Math.max(28, left.x + (left.x < W / 2 ? 95 : -95)));
    }
    right.vx = 0; right.vy = 0; right.mode = 'chase'; right.modeTimer = 0; right.lowTime = 0;
    right.diveAlpha = 1; right.grounded = p2.el ? p2 : null;
    right.comboLeft = 2 + Math.floor(Math.random() * 2);

    // Dramatic fire + smoke spawn!
    spawnFireBurst(left.x, left.y, left.accent, 18);
    spawnFireBurst(right.x, right.y, right.accent, 18);
    if (p1.el) impulseEl(p1.el, 0, 36, 0);
    if (p2.el) impulseEl(p2.el, 0, 36, 0);
  }

  function onUserInteract() {
    lastInteractionAt = performance.now();
    recallAllSignalDots();
    vanishFighters();
  }

  document.addEventListener('pointerdown', onUserInteract, { passive: true });
  window.addEventListener('scroll', onUserInteract, { passive: true });
  window.addEventListener('keydown', onUserInteract, { passive: true });
  input.addEventListener('focus', onUserInteract);
  input.addEventListener('input', onUserInteract);

  // --- Tracked UI Platforms with Spring Physics ---
  const platformSelectors = [
    '#late-orders-trigger', '#soon-orders-trigger', '#nhap-trigger',
    '#cancel-filter-btn', '#carrier-filter-btn',
    '.input-wrap', '#custom-qr-button', '#scan-button',
    '.scope-btn', '.scope-switch button', '.order-card'
  ];
  const springs = new Map();
  let platforms = [];

  function getSpring(el) {
    let s = springs.get(el);
    if (!s) {
      s = { x: 0, vx: 0, y: 0, vy: 0, r: 0, vr: 0, dirty: false };
      springs.set(el, s);
    }
    return s;
  }

  function impulseEl(el, ix, iy, torque = 0) {
    if (!el || hiddenByUser) return;
    const s = getSpring(el);
    s.vx += ix; s.vy += iy; s.vr += torque; s.dirty = true;
  }

  function updatePlatforms() {
    platforms = [];
    if (!isPanelOpen('search-panel')) return;
    const seen = new Set();
    for (const sel of platformSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el) || el.closest('.hidden')) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.width < 18 || r.height < 16 || r.bottom < 0 || r.top > H - 20) continue;
        platforms.push({
          el, sel, x: r.left, y: r.top, w: r.width, h: r.height,
          cx: r.left + r.width / 2, top: r.top, bottom: r.bottom,
          isInput: sel === '.input-wrap'
        });
      }
    }
  }

  function stepSprings(dt) {
    const k = 210, d = 15;
    for (const [el, s] of springs.entries()) {
      if (!s.dirty) continue;
      s.vx += (-k * s.x - d * s.vx) * dt;
      s.vy += (-k * s.y - d * s.vy) * dt;
      s.vr += (-k * s.r - d * s.vr) * dt;
      s.x += s.vx * dt; s.y += s.vy * dt; s.r += s.vr * dt;
      const done = Math.abs(s.x) < 0.08 && Math.abs(s.y) < 0.08 && Math.abs(s.r) < 0.04 &&
                   Math.abs(s.vx) < 0.3 && Math.abs(s.vy) < 0.3 && Math.abs(s.vr) < 0.2;
      if (done) {
        s.x = s.y = s.r = s.vx = s.vy = s.vr = 0; s.dirty = false;
        el.style.transform = '';
      } else {
        el.style.transform = `translate3d(${Math.max(-5, Math.min(5, s.x)).toFixed(2)}px, ${Math.max(-6, Math.min(8, s.y)).toFixed(2)}px, 0) rotate(${Math.max(-4, Math.min(4, s.r)).toFixed(2)}deg)`;
      }
    }
  }

  // --- 4 Signal Dots: stay fallen until user interacts with screen ---
  const dotStates = new Map();
  function triggerDotFall(dotEl, ix = 0, iy = -120) {
    if (!dotEl) return;
    const existing = dotStates.get(dotEl);
    if (existing && existing.phase !== 'home') return;
    const r = dotEl.getBoundingClientRect();
    if (r.width < 4) return;
    dotStates.set(dotEl, {
      phase: 'falling',
      homeX: r.left + r.width / 2,
      homeY: r.top + r.height / 2,
      x: 0, y: 0,
      vx: ix + (Math.random() - 0.5) * 140,
      vy: iy - Math.random() * 80,
      rot: 0, vrot: (Math.random() - 0.5) * 10
    });
    spawnSparks(r.left + r.width / 2, r.top + r.height / 2, '#facc15', 7);
  }

  function stepSignalDots(dt) {
    for (const dotEl of document.querySelectorAll('#printer-status .printer-dot')) {
      const ds = dotStates.get(dotEl);
      if (!ds || ds.phase === 'home') continue;
      if (ds.phase === 'falling') {
        ds.vy += 880 * dt;
        ds.x += ds.vx * dt; ds.y += ds.vy * dt; ds.rot += ds.vrot * dt;
        const absX = ds.homeX + ds.x, absY = ds.homeY + ds.y;
        if (ds.vy > 0) {
          for (const p of platforms) {
            if (absX >= p.x && absX <= p.x + p.w && absY >= p.top - 5 && absY <= p.top + 12) {
              ds.y = p.top - 5 - ds.homeY;
              ds.vy = -Math.abs(ds.vy) * 0.48;
              ds.vx *= 0.78; ds.vrot *= 0.7;
              impulseEl(p.el, ds.vx * 0.05, 22, (absX - p.cx) * 0.025);
              if (Math.abs(ds.vy) < 42 && Math.abs(ds.vx) < 28) { ds.vy = ds.vx = ds.vrot = 0; ds.phase = 'rest'; }
              break;
            }
          }
        }
        if (absY > H - 22) {
          ds.y = H - 22 - ds.homeY;
          ds.vy = -Math.abs(ds.vy) * 0.42; ds.vx *= 0.74;
          if (Math.abs(ds.vy) < 42 && Math.abs(ds.vx) < 28) { ds.vy = ds.vx = ds.vrot = 0; ds.phase = 'rest'; }
        }
        if (absX < 10 || absX > W - 10) ds.vx *= -0.7;
      } else if (ds.phase === 'returning') {
        ds.x += (0 - ds.x) * Math.min(1, dt * 10);
        ds.y += (0 - ds.y) * Math.min(1, dt * 10);
        ds.rot += (0 - ds.rot) * Math.min(1, dt * 10);
        if (Math.hypot(ds.x, ds.y) < 0.8 && Math.abs(ds.rot) < 0.08) {
          ds.x = ds.y = ds.rot = 0; ds.phase = 'home'; dotEl.style.transform = ''; continue;
        }
      }
      dotEl.style.transform = `translate3d(${ds.x.toFixed(1)}px, ${ds.y.toFixed(1)}px, 0) rotate(${ds.rot.toFixed(2)}rad)`;
    }
  }

  function checkSignalDotHit(x, y, vx, vy) {
    if (hiddenByUser) return;
    for (const dotEl of document.querySelectorAll('#printer-status .printer-dot')) {
      const ds = dotStates.get(dotEl);
      if (ds && ds.phase !== 'home') continue;
      const r = dotEl.getBoundingClientRect();
      if (r.width < 4) continue;
      if (Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2)) < 18) {
        triggerDotFall(dotEl, vx * 0.45, Math.min(-90, vy * 0.3));
      }
    }
  }

  // --- VFX Pools ---
  const particles = [];
  const smokes = [];
  const projectiles = [];
  const shells = [];
  const slashes = [];
  let hitstop = 0;
  let t = 0;

  function spawnDust(x, y, count = 4) {
    for (let i = 0; i < count; i++) {
      particles.push({
        x: x + (Math.random() - 0.5) * 10, y: y - 2,
        vx: (Math.random() - 0.5) * 58, vy: -14 - Math.random() * 34,
        r: 2 + Math.random() * 2.2, life: 0.25 + Math.random() * 0.2, max: 0.45, color: '#cbd5e1', kind: 'dust'
      });
    }
  }
  function spawnSparks(x, y, color = '#facc15', count = 10) {
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 70 + Math.random() * 195;
      particles.push({
        x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd - 30,
        r: 1.5, life: 0.18 + Math.random() * 0.2, max: 0.38, color, kind: 'spark'
      });
    }
  }

  // --- Exact Kinematic Jump Velocity Calculator (Guaranteed to reach ANY height!) ---
  function jumpSpeedForHeight(deltaY, mult = 1.12) {
    const h = Math.max(20, deltaY);
    return -Math.sqrt(2 * GRAVITY * h) * mult;
  }

  // --- Fighters ---
  function makeFighter(side, color, accent) {
    return {
      side, color, accent,
      x: side < 0 ? W * 0.30 : W * 0.70,
      y: 190, vx: 0, vy: 0,
      facing: side < 0 ? 1 : -1,
      aimAngle: 0,
      weapon: side < 0 ? 'sword' : 'bow',
      mode: 'chase', // chase, flee, stand_shoot, squat_jump, zigzag_climb, rocket_climb, portal_dive
      modeTimer: 0,
      comboLeft: 2 + Math.floor(Math.random() * 2),
      shotsLeft: 0,
      attackTimer: 0,
      cooldown: 0.25 + Math.random() * 0.35,
      jumpCooldown: 0.25,
      pendingJump: null,
      landSquash: 0,
      grounded: null,
      crouch: 0,
      runPhase: Math.random() * 6,
      lowTime: 0,
      climbCooldown: 1.0,
      diveAlpha: 1,
      zigzagBounces: 0,
      targetPlat: null,
      portalCooldown: 4 + Math.random() * 4,
      anchorX: 0, anchorY: 0, spotTimer: 0
    };
  }

  const left = makeFighter(-1, '#14532d', '#22c55e');
  const right = makeFighter(1, '#9a3412', '#f59e0b');

  function startSquatJump(f, vx, vy) {
    if (f.mode === 'squat_jump') return;
    f.mode = 'squat_jump';
    f.modeTimer = 0.1;
    f.pendingJump = { vx, vy };
    f.vx *= 0.35;
  }

  function launchClimbToUpper(f) {
    const iwRef = platforms.find(p => p.isInput);
    const target = iwRef || pickRandomArenaPlatform(f.grounded?.el);
    const dy = Math.max(50, f.y - target.top);
    const style = Math.random() < 0.85 ? 'zigzag' : 'arc';
    f.climbCooldown = 3.0 + Math.random() * 1.4;
    f.lowTime = 0;
    f.grounded = null;

    if (style === 'zigzag') {
      f.mode = 'zigzag_climb';
      f.targetPlat = target;
      f.zigzagBounces = Math.max(2, Math.min(5, Math.ceil(dy / 115)));
      const dir = f.x < W * 0.5 ? -1 : 1;
      f.vx = dir * 320;
      // Controlled per-hop height so it cleanly zips left->right->left->right without shooting over the top!
      f.vy = Math.max(-460, jumpSpeedForHeight(Math.min(135, dy * 0.42), 1.04));
      f.facing = dir;
      spawnDust(f.x, f.y, 6);
    } else {
      const clampedDy = Math.min(260, dy);
      const vy = Math.max(-620, jumpSpeedForHeight(clampedDy, 1.02));
      const airT = Math.max(0.38, Math.abs(vy) / GRAVITY * 1.5);
      const vx = Math.max(-320, Math.min(320, (target.cx - f.x) / airT));
      startSquatJump(f, vx, vy);
    }
  }

  function fireArrow(f, foe) {
    const sx = f.x + f.facing * 8, sy = f.y - 19;
    const dx = (foe.x + foe.vx * 0.24) - sx;
    const dy = (foe.y - 18) - sy;
    const g = 560;
    const flightT = Math.max(0.28, Math.min(0.88, Math.hypot(dx, dy) / 420));
    const vx = dx / flightT;
    const vy = (dy - 0.5 * g * flightT * flightT) / flightT;
    f.aimAngle = Math.atan2(vy, vx);
    projectiles.push({ kind: 'arrow', x: sx, y: sy, vx, vy, g, owner: f, color: f.color, life: 1.5 });
  }

  function fireGun(f, foe) {
    const sx = f.x + f.facing * 12, sy = f.y - 19;
    const ang = Math.atan2((foe.y - 17) - sy, foe.x - sx) + (Math.random() - 0.5) * 0.06;
    const spd = 640;
    f.aimAngle = ang;
    projectiles.push({ kind: 'bullet', x: sx, y: sy, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, g: 0, owner: f, color: '#f59e0b', life: 1.1 });
    spawnSparks(sx + Math.cos(ang) * 8, sy + Math.sin(ang) * 8, '#fde047', 6);
    shells.push({ x: sx, y: sy, vx: -f.facing * (55 + Math.random() * 45), vy: -115 - Math.random() * 45, rot: 0, vrot: (Math.random() - 0.5) * 16, life: 0.9 });
    f.vx -= Math.cos(ang) * 40;
  }

  function stepFighter(f, foe, dt) {
    f.diveAlpha = Math.min(1, f.diveAlpha + dt * 6);
    f.climbCooldown = Math.max(0, f.climbCooldown - dt);
    f.portalCooldown = Math.max(0, f.portalCooldown - dt);

    const iwRef = platforms.find(p => p.isInput);
    const highThresholdY = iwRef ? iwRef.top + 38 : H * 0.42;
    if (f.y > highThresholdY) f.lowTime += dt;
    else f.lowTime = Math.max(0, f.lowTime - dt * 2.5);

    // Rocket boost straight up to target platform with fire & smoke!
    if (f.mode === 'rocket_climb') {
      const tgt = f.targetPlat || pickRandomTopPlatform();
      const tx = tgt.cx, ty = tgt.top;
      f.x += (tx - f.x) * Math.min(1, dt * 8);
      f.y += (ty - f.y) * Math.min(1, dt * 8);
      f.vy = -220;
      f.modeTimer -= dt;
      if (Math.random() < 0.85) {
        particles.push({ x: f.x + (Math.random() - 0.5) * 8, y: f.y - 2, vx: (Math.random() - 0.5) * 30, vy: 80 + Math.random() * 60, r: 3 + Math.random() * 2.5, life: 0.25, max: 0.25, color: Math.random() < 0.5 ? '#fde047' : '#fb923c', kind: 'fire' });
      }
      if (Math.hypot(tx - f.x, ty - f.y) < 16 || f.modeTimer <= 0) {
        f.x = tx; f.y = ty; f.vx = 0; f.vy = 0;
        f.mode = 'chase'; f.lowTime = 0;
        f.grounded = tgt.el ? tgt : null;
        if (tgt.el) impulseEl(tgt.el, 0, 38, 0);
        spawnDust(f.x, f.y, 6);
      }
      return;
    }

    // Zigzag wall-bounce climb (left -> right -> left -> right cleanly onto search bar!)
    if (f.mode === 'zigzag_climb') {
      f.vy += GRAVITY * dt;
      f.x += f.vx * dt;
      f.y += f.vy * dt;
      const tgtY = (f.targetPlat && f.targetPlat.top) || (iwRef ? iwRef.top : H * 0.32);
      if ((f.x <= 18 && f.vx < 0) || (f.x >= W - 18 && f.vx > 0)) {
        f.x = f.x <= 18 ? 18 : W - 18;
        f.zigzagBounces--;
        const remDy = Math.max(30, f.y - tgtY);
        const dirNext = f.x <= 18 ? 1 : -1;
        f.vx = dirNext * 310;
        // Each wall-kick hops at most ~130px vertically — crisp Z-shape, never blasts off top!
        f.vy = Math.max(-470, jumpSpeedForHeight(Math.min(130, remDy * 0.85), 1.04));
        f.facing = dirNext;
        spawnDust(f.x, f.y - 8, 6);
        spawnSparks(f.x, f.y - 8, f.accent, 5);
        if (f.zigzagBounces <= 0 || f.y <= tgtY + 24) {
          f.mode = 'chase'; f.lowTime = 0;
          f.vx = dirNext * 190;
          f.vy = Math.max(f.vy, -130);
        }
      }
      if (f.y <= tgtY - 12 && f.vy < 0) {
        f.mode = 'chase'; f.lowTime = 0;
        f.vy = Math.max(f.vy, -90);
      }
      return;
    }

    // Search-box portal dive!
    if (f.mode === 'portal_dive') {
      f.modeTimer -= dt;
      f.diveAlpha = Math.max(0, f.diveAlpha - dt * 5.2);
      f.y += f.vy * dt; f.vy *= 0.88;
      if (f.modeTimer <= 0 && iwRef) {
        const exitX = f.x < iwRef.cx
          ? Math.max(iwRef.x + 28, Math.min(iwRef.x + iwRef.w - 28, iwRef.x + iwRef.w - 36 - Math.random() * 40))
          : Math.max(iwRef.x + 28, Math.min(iwRef.x + iwRef.w - 28, iwRef.x + 36 + Math.random() * 40));
        f.x = exitX; f.y = iwRef.top; f.vy = -310; f.vx = (foe.x - exitX) * 1.1;
        f.diveAlpha = 1; f.mode = 'chase'; f.grounded = null;
        spawnDust(exitX, iwRef.top + 4, 8);
        spawnSparks(exitX, iwRef.top + 2, f.accent, 9);
        impulseEl(iwRef.el, 0, -32, (exitX - iwRef.cx) * -0.05);
      }
      return;
    }

    // Guaranteed climb-back-up if stuck below search bar!
    // Never camp on one spot for > 2s! Relocate smoothly across the screen
    if (Math.hypot(f.x - f.anchorX, f.y - f.anchorY) < 32) {
      f.spotTimer += dt;
    } else {
      f.anchorX = f.x; f.anchorY = f.y; f.spotTimer = 0;
    }
    if (f.grounded && f.spotTimer > 2.0 && f.jumpCooldown <= 0) {
      f.spotTimer = 0;
      const nextP = pickRandomArenaPlatform(f.grounded?.el);
      const dxMove = nextP.cx - f.x;
      const dyMove = f.y - nextP.top;
      if (dyMove > 110) {
        launchClimbToUpper(f);
        if (f.mode === 'zigzag_climb') return;
      } else {
        const dirM = dxMove >= 0 ? 1 : -1;
        // Horizontal burst/slide across the screen instead of sky-jumping!
        f.vx = dirM * (220 + Math.random() * 90);
        f.facing = dirM;
        spawnDust(f.x, f.y, 5);
      }
    }

    // Only climb from bottom after 1.8s (calm, v30 rhythm — never non-stop hopping!)
    if (f.grounded && f.lowTime > 1.8 && f.climbCooldown <= 0) {
      launchClimbToUpper(f);
      if (f.mode === 'zigzag_climb') return;
    }

    // Fun search-box dive
    if (f.grounded && iwRef && f.portalCooldown <= 0 && Math.abs(f.y - iwRef.top) < 12 &&
        f.x > iwRef.x + 22 && f.x < iwRef.x + iwRef.w - 22 && Math.random() < 0.022) {
      f.portalCooldown = 6 + Math.random() * 5;
      f.mode = 'portal_dive'; f.modeTimer = 0.4; f.vy = 180; f.vx = 0;
      spawnDust(f.x, iwRef.top + 4, 6);
      spawnSparks(f.x, iwRef.top + 4, f.accent, 7);
      impulseEl(iwRef.el, 0, 36, (f.x - iwRef.cx) * 0.04);
      return;
    }

    const dx = foe.x - f.x;
    const dy = (foe.y - 16) - (f.y - 16);
    const dist = Math.hypot(dx, dy);
    f.facing = f.mode === 'flee' ? (dx >= 0 ? -1 : 1) : (dx >= 0 ? 1 : -1);
    f.aimAngle = Math.atan2(dy, dx);
    f.cooldown = Math.max(0, f.cooldown - dt);
    f.jumpCooldown = Math.max(0, f.jumpCooldown - dt);
    f.attackTimer = Math.max(0, f.attackTimer - dt);
    f.landSquash = Math.max(0, f.landSquash - dt * 5.2);

    if (f.mode === 'squat_jump') {
      f.modeTimer -= dt;
      f.crouch = Math.min(1, f.crouch + dt * 12);
      if (f.modeTimer <= 0 && f.pendingJump) {
        f.vx = f.pendingJump.vx; f.vy = f.pendingJump.vy;
        f.pendingJump = null; f.grounded = null;
        f.mode = 'chase';
        f.jumpCooldown = 0.75 + Math.random() * 0.45;
        spawnDust(f.x, f.y, 5);
      }
    } else {
      if (f.modeTimer > 0) {
        f.modeTimer -= dt;
        if (f.modeTimer <= 0) {
          if (f.mode === 'flee') {
            f.mode = 'stand_shoot'; f.shotsLeft = 1 + Math.floor(Math.random() * 2); f.modeTimer = 1.2;
          } else {
            f.mode = 'chase'; f.comboLeft = 2 + Math.floor(Math.random() * 2);
          }
        }
      }

      if (f.mode === 'flee') {
        const fleeDir = dx >= 0 ? -1 : 1;
        f.vx += (fleeDir * 225 - f.vx) * Math.min(1, dt * 8);
        if (f.grounded && f.jumpCooldown <= 0 && Math.random() < 0.035) {
          startSquatJump(f, fleeDir * 210, -370 - Math.random() * 80);
        }
        if ((f.x < 34 && fleeDir < 0) || (f.x > W - 34 && fleeDir > 0)) {
          f.mode = 'stand_shoot'; f.shotsLeft = 1 + Math.floor(Math.random() * 2); f.modeTimer = 1.3;
        }
      } else if (f.mode === 'stand_shoot') {
        f.vx *= 0.84;
        if (f.weapon !== 'bow' && f.weapon !== 'gun') f.weapon = Math.random() < 0.55 ? 'bow' : 'gun';
        if (f.cooldown <= 0 && f.shotsLeft > 0) {
          f.shotsLeft--;
          if (f.weapon === 'bow') { f.attackTimer = 0.28; f.cooldown = 0.58; fireArrow(f, foe); }
          else { f.attackTimer = 0.14; f.cooldown = 0.36; fireGun(f, foe); }
          if (f.shotsLeft <= 0) { f.mode = 'chase'; f.comboLeft = 2 + Math.floor(Math.random() * 2); }
        }
      } else {
        if (dist < 92) {
          if (f.weapon !== 'sword' && f.weapon !== 'dagger') f.weapon = Math.random() < 0.55 ? 'sword' : 'dagger';
        } else {
          if (f.weapon !== 'bow' && f.weapon !== 'gun') f.weapon = Math.random() < 0.55 ? 'bow' : 'gun';
        }
        if (dist >= 46) {
          const spd = dist > 160 ? 185 : 145;
          f.vx += ((dx >= 0 ? 1 : -1) * spd - f.vx) * Math.min(1, dt * 7.5);
        } else {
          f.vx *= 0.82;
        }
        if (f.grounded && f.jumpCooldown <= 0) {
          const foeAbove = foe.y < f.y - 36;
          if ((foeAbove && f.y - foe.y > 72 && Math.random() < 0.08) || Math.random() < 0.0025) {
            const up = foeAbove ? Math.max(-470, jumpSpeedForHeight(Math.min(140, f.y - foe.y + 15), 1.03)) : -290;
            startSquatJump(f, (dx >= 0 ? 1 : -1) * (120 + Math.random() * 70), up);
          }
        }
        if (f.cooldown <= 0) {
          if ((f.weapon === 'sword' || f.weapon === 'dagger') && dist < 70) {
            f.attackTimer = f.weapon === 'dagger' ? 0.15 : 0.24;
            f.cooldown = f.weapon === 'dagger' ? 0.34 : 0.5;
            slashes.push({ x: f.x, y: f.y - 18, ang: f.aimAngle, r: f.weapon === 'dagger' ? 22 : 34, color: f.accent, life: 0.16, max: 0.16 });
            if (dist < 60) {
              spawnSparks((f.x + foe.x) / 2, (f.y + foe.y) / 2 - 18, '#facc15', 10);
              foe.vx += (dx >= 0 ? 1 : -1) * (f.weapon === 'dagger' ? 190 : 265);
              foe.vy = Math.min(foe.vy, -35);
              spawnDust(foe.x, foe.y, 5);
              hitstop = 0.03;
            }
            f.comboLeft--;
            if (f.comboLeft <= 0) {
              f.mode = 'flee'; f.modeTimer = 0.9 + Math.random() * 0.7;
              f.comboLeft = 2 + Math.floor(Math.random() * 2);
              if (f.grounded) startSquatJump(f, (dx >= 0 ? -1 : 1) * 230, -300 - Math.random() * 80);
              if (foe.mode === 'chase') {
                foe.mode = 'stand_shoot'; foe.shotsLeft = 1 + Math.floor(Math.random() * 3);
                foe.modeTimer = 1.45; foe.weapon = Math.random() < 0.55 ? 'bow' : 'gun'; foe.cooldown = 0.28;
              }
            }
          } else if (dist >= 92 && (f.weapon === 'bow' || f.weapon === 'gun')) {
            if (f.weapon === 'bow') { f.attackTimer = 0.28; f.cooldown = 0.95 + Math.random() * 0.4; fireArrow(f, foe); }
            else { f.attackTimer = 0.14; f.cooldown = 0.65 + Math.random() * 0.35; fireGun(f, foe); }
          }
        }
      }
    }

    let threat = false;
    for (const pr of projectiles) {
      if (pr.owner !== f && Math.abs(pr.x - f.x) < 95 && Math.abs(pr.y - (f.y - 20)) < 25) { threat = true; break; }
    }
    const targetCrouch = f.mode === 'squat_jump' ? 1 : (threat ? 0.9 : f.landSquash * 0.65);
    f.crouch += (targetCrouch - f.crouch) * Math.min(1, dt * 15);

    const prevY = f.y;
    f.vy += GRAVITY * dt;
    f.x += f.vx * dt; f.y += f.vy * dt;
    f.runPhase += Math.abs(f.vx) * dt * 0.12;
    if (f.x < 16) { f.x = 16; f.vx = Math.abs(f.vx) * 0.6; }
    if (f.x > W - 16) { f.x = W - 16; f.vx = -Math.abs(f.vx) * 0.6; }
    // Soft ceiling so battles focus around Tìm kiếm / ĐVVC / Yêu cầu hủy / Tabs instead of camping on Đơn trễ
    if (f.y < 108 && f.vy < 0) { f.vy = Math.abs(f.vy) * 0.25; }

    let landed = null;
    if (f.vy >= 0) {
      for (const p of platforms) {
        if (f.x >= p.x + 3 && f.x <= p.x + p.w - 3 && prevY <= p.top + 8 && f.y >= p.top) {
          f.y = p.top;
          if (!f.grounded && f.vy > 110) {
            f.landSquash = Math.min(1, f.vy / 380);
            impulseEl(p.el, f.vx * 0.05, Math.min(68, f.vy * 0.16), ((f.x - p.cx) / Math.max(20, p.w * 0.5)) * 18);
            spawnDust(f.x, f.y, 4);
          }
          f.vy = 0; landed = p; break;
        }
      }
    }
    f.grounded = landed;
    checkSignalDotHit(f.x, f.y - 18, f.vx, f.vy);

    const fallbackFloor = H - 36;
    if (f.y > fallbackFloor) {
      if (!f.grounded && f.vy > 110) f.landSquash = Math.min(1, f.vy / 380);
      f.y = fallbackFloor; f.vy = 0; f.grounded = { el: null, top: fallbackFloor };
    }
  }

  function drawStickman(f) {
    if (hiddenByUser || f.diveAlpha < 0.04) return;
    ctx.save();
    ctx.globalAlpha = f.diveAlpha;
    ctx.translate(f.x, f.y);
    ctx.strokeStyle = f.color; ctx.fillStyle = f.color;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';

    const dir = f.facing, c = f.crouch;
    const hipY = -12 + c * 4.8, shY = -23 + c * 7.2, headY = -29.5 + c * 8.2;
    const moving = Math.abs(f.vx) > 20 && f.grounded;
    const s1 = moving ? Math.sin(f.runPhase) : 0, s2 = moving ? Math.sin(f.runPhase + Math.PI) : 0;

    if (f.grounded) {
      ctx.save(); ctx.fillStyle = 'rgba(15,23,42,0.14)';
      ctx.beginPath(); ctx.ellipse(0, 1, 10 + c * 2, 2.5, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }

    ctx.lineWidth = 2.6;
    ctx.beginPath();
    if (!f.grounded) {
      const tuck = Math.max(-1, Math.min(1, f.vy / 280));
      ctx.moveTo(0, hipY); ctx.lineTo(dir * 6, hipY + 4 + tuck * 2); ctx.lineTo(dir * 1, hipY + 10);
      ctx.moveTo(0, hipY); ctx.lineTo(-dir * 6, hipY + 5); ctx.lineTo(-dir * 9, hipY + 11 - tuck * 2);
    } else {
      ctx.moveTo(0, hipY); ctx.lineTo(s1 * 6 + dir * c * 5, -6); ctx.lineTo(s1 * 8 + dir * c * 7, 0);
      ctx.moveTo(0, hipY); ctx.lineTo(s2 * 6 - dir * c * 4, -6); ctx.lineTo(s2 * 8 - dir * c * 6, 0);
    }
    ctx.stroke();

    const lean = dir * (moving ? 2.8 : 0.8 + c * 2);
    ctx.beginPath(); ctx.moveTo(0, hipY); ctx.lineTo(lean, shY); ctx.stroke();
    ctx.beginPath(); ctx.arc(lean, headY, 5.2, 0, Math.PI * 2); ctx.fill();

    ctx.strokeStyle = f.accent; ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.moveTo(lean - dir * 4.2, headY - 1);
    ctx.quadraticCurveTo(lean - dir * 9, headY - 1 + Math.sin(t * 9 + f.side) * 2.5, lean - dir * 13, headY + 1 + Math.cos(t * 8 + f.side) * 2.5);
    ctx.stroke();

    ctx.strokeStyle = f.color; ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(lean, shY + 1);
    if (f.weapon === 'bow') ctx.lineTo(lean + Math.cos(f.aimAngle) * 7, shY + 1 + Math.sin(f.aimAngle) * 7);
    else ctx.lineTo(lean - dir * 7, shY + 8);
    ctx.stroke();

    ctx.save(); ctx.translate(lean, shY + 1);
    const swing = f.attackTimer > 0 && (f.weapon === 'sword' || f.weapon === 'dagger') ? dir * (0.9 - (f.attackTimer / 0.24) * 1.8) : 0;
    ctx.rotate(f.aimAngle + swing);
    ctx.strokeStyle = f.color; ctx.lineWidth = 2.3;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(10, 0); ctx.stroke();

    if (f.weapon === 'sword') {
      ctx.strokeStyle = f.accent; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.moveTo(10, -4); ctx.lineTo(10, 4); ctx.stroke();
      ctx.strokeStyle = '#334155'; ctx.lineWidth = 2.2; ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(31, 0); ctx.stroke();
    } else if (f.weapon === 'dagger') {
      ctx.strokeStyle = '#475569'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(21, 0); ctx.stroke();
    } else if (f.weapon === 'bow') {
      ctx.strokeStyle = '#78350f'; ctx.lineWidth = 2.1; ctx.beginPath(); ctx.arc(7, 0, 10, -1.1, 1.1); ctx.stroke();
      ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(11.5, -8.8); ctx.lineTo(f.attackTimer > 0 ? 4 : 9, 0); ctx.lineTo(11.5, 8.8); ctx.stroke();
    } else if (f.weapon === 'gun') {
      ctx.fillStyle = '#1e293b'; ctx.fillRect(9, -2.6, 12, 3.8); ctx.fillRect(9, 1, 3.5, 4.5);
    }
    ctx.restore();
    ctx.restore();
  }

  let lastTs = performance.now();
  function loop(now) {
    requestAnimationFrame(loop);
    if (document.hidden) { lastTs = now; return; }
    let dt = Math.min(0.033, Math.max(0.001, (now - lastTs) / 1000));
    lastTs = now;

    // Check vanish / 3s idle respawn!
    if (hasBlockingUI()) {
      vanishFighters();
    } else if (hiddenByUser && (now - lastInteractionAt) >= IDLE_RESPAWN_MS) {
      respawnFighters();
    }

    if (hitstop > 0) { hitstop -= dt; dt *= 0.14; }
    t += dt;

    updatePlatforms();
    if (!hiddenByUser) {
      stepFighter(left, right, dt);
      stepFighter(right, left, dt);
    }
    stepSprings(dt);
    stepSignalDots(dt);

    ctx.clearRect(0, 0, W, H);

    // Smoke puffs (always draw so vanish/respawn smoke finishes smoothly!)
    for (let i = smokes.length - 1; i >= 0; i--) {
      const sm = smokes[i];
      sm.life -= dt; if (sm.life <= 0) { smokes.splice(i, 1); continue; }
      sm.x += sm.vx * dt; sm.y += sm.vy * dt; sm.r += sm.grow * dt; sm.vx *= 0.93;
      ctx.save(); ctx.globalAlpha = Math.max(0, (sm.life / sm.max) * 0.62);
      ctx.fillStyle = sm.color; ctx.beginPath(); ctx.arc(sm.x, sm.y, sm.r, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }

    if (!hiddenByUser) {
      for (let i = projectiles.length - 1; i >= 0; i--) {
        const pr = projectiles[i];
        pr.life -= dt;
        if (pr.g) pr.vy += pr.g * dt;
        pr.x += pr.vx * dt; pr.y += pr.vy * dt;
        checkSignalDotHit(pr.x, pr.y, pr.vx, pr.vy);

        for (const p of platforms) {
          if (pr.x >= p.x && pr.x <= p.x + p.w && pr.y >= p.top && pr.y <= p.bottom && pr.kind === 'bullet' && Math.random() < 0.12) {
            impulseEl(p.el, pr.vx * 0.015, 6, 0);
          }
        }

        const foe = pr.owner === left ? right : left;
        const hitFoe = Math.hypot(pr.x - foe.x, pr.y - (foe.y - 18)) < 17;
        if (hitFoe || pr.life <= 0 || pr.x < -30 || pr.x > W + 30 || pr.y < -30 || pr.y > H + 30) {
          if (hitFoe) {
            spawnSparks(pr.x, pr.y, pr.kind === 'bullet' ? '#fde047' : pr.owner.accent, 12);
            foe.vx += Math.sign(pr.vx) * (pr.kind === 'bullet' ? 140 : 110);
            foe.vy = Math.min(foe.vy, -65);
            hitstop = 0.028;
          }
          projectiles.splice(i, 1);
          continue;
        }

        ctx.save(); ctx.translate(pr.x, pr.y); ctx.rotate(Math.atan2(pr.vy, pr.vx));
        if (pr.kind === 'arrow') {
          ctx.strokeStyle = pr.color; ctx.lineWidth = 1.9; ctx.beginPath(); ctx.moveTo(-12, 0); ctx.lineTo(8, 0); ctx.stroke();
          ctx.fillStyle = '#475569'; ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(4, -2.8); ctx.lineTo(4, 2.8); ctx.closePath(); ctx.fill();
          ctx.strokeStyle = pr.owner.accent; ctx.lineWidth = 1.4;
          ctx.beginPath(); ctx.moveTo(-12, 0); ctx.lineTo(-16, -3); ctx.moveTo(-12, 0); ctx.lineTo(-16, 3); ctx.stroke();
        } else {
          ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 2.6; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(-10, 0); ctx.lineTo(4, 0); ctx.stroke();
          ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(-4, 0); ctx.lineTo(4, 0); ctx.stroke();
        }
        ctx.restore();
      }

      for (let i = shells.length - 1; i >= 0; i--) {
        const sh = shells[i];
        sh.life -= dt; if (sh.life <= 0) { shells.splice(i, 1); continue; }
        sh.vy += 620 * dt; sh.x += sh.vx * dt; sh.y += sh.vy * dt; sh.rot += sh.vrot * dt;
        ctx.save(); ctx.translate(sh.x, sh.y); ctx.rotate(sh.rot); ctx.globalAlpha = Math.max(0, sh.life);
        ctx.fillStyle = '#d97706'; ctx.fillRect(-2, -1, 4, 2); ctx.restore();
      }

      for (let i = slashes.length - 1; i >= 0; i--) {
        const sl = slashes[i];
        sl.life -= dt; if (sl.life <= 0) { slashes.splice(i, 1); continue; }
        const p = sl.life / sl.max;
        ctx.save(); ctx.translate(sl.x, sl.y); ctx.rotate(sl.ang); ctx.globalAlpha = p;
        ctx.strokeStyle = sl.color; ctx.lineWidth = 3.6 * p; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.arc(0, 0, sl.r, -0.7, 0.7); ctx.stroke(); ctx.restore();
      }

      drawStickman(left);
      drawStickman(right);
    }

    // Sparks & Fire particles (always draw smoothly!)
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.life -= dt; if (pt.life <= 0) { particles.splice(i, 1); continue; }
      pt.x += pt.vx * dt; pt.y += pt.vy * dt;
      if (pt.kind === 'spark') pt.vy += 420 * dt;
      else if (pt.kind === 'fire') pt.r *= 0.96;
      ctx.save(); ctx.globalAlpha = Math.max(0, pt.life / pt.max); ctx.fillStyle = pt.color;
      ctx.beginPath(); ctx.arc(pt.x, pt.y, Math.max(0.6, pt.r), 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
  }

  setTimeout(() => {
    updatePlatforms();
    const iw = platforms.find(p => p.isInput) || platforms[0];
    const cx = iw ? iw.cx : W * 0.5, ty = iw ? iw.top : H * 0.35;
    left.x = cx - 80; left.y = ty;
    right.x = cx + 80; right.y = ty;
    spawnFireBurst(left.x, left.y, left.accent, 14);
    spawnFireBurst(right.x, right.y, right.accent, 14);
    requestAnimationFrame(loop);
  }, 120);
})();
