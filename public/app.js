const $ = (id) => document.getElementById(id);
const searchPanel = $('search-panel');
const resultsSection = $('results-section');
const statusEl = $('status');
let searchTimer = null;
let activeController = null;
let activeSearchRun = 0;
const originalPrefetchStarted = new Set();
let lastQuery = '';
let activeScope = 'hot';
let scannerStream = null;
let scannerFrame = 0;
let barcodeDetector = null;
const currentOrders = new Map();

function setStatus(text = '', kind = '') {
  statusEl.textContent = text;
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}
function fmtDate(value) {
  if (!value) return 'Không có thời gian';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('vi-VN', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }).format(date);
}
function renderOrders(data) {
  $('result-count').textContent = `${data.count} đơn`;
  $('result-subtitle').textContent = `Từ khóa “${data.query || ''}” · Đã kiểm tra ${data.scanned} đơn`;
  const results = $('results');
  currentOrders.clear();
  if (!data.orders.length) {
    results.innerHTML = data.hasMore
      ? `<div class="empty-state"><div class="empty-icon">⌕</div><strong>Đang tìm sâu hơn trong lịch sử…</strong><br>Đã quét ${Number(data.scanned) || 0} đơn. Hệ thống đang tiếp tục tìm các đơn cũ hơn.</div>`
      : `<div class="empty-state"><div class="empty-icon">⌕</div><strong>Chưa tìm thấy đơn phù hợp</strong><br>Đã kiểm tra ${Number(data.scanned) || 0} đơn. Thử mã đơn hoặc mã vận đơn khác.</div>`;
    return;
  }
  results.innerHTML = data.orders.map(order => {
    const key = String(order.id || order.code);
    currentOrders.set(key, order);
    const carrierUnknown = !order.carrier || order.carrier === 'Chưa xác định';
    const statusClass = order.statusKey === 'cancelled' ? 'cancelled' : order.statusKey === 'delivered' ? 'delivered' : order.statusKey === 'shipping' ? 'shipping' : 'other';
    const items = order.items && order.items.length
      ? order.items.map(item => `<div class="product-row"><div class="product-main"><div class="sku-line"><span class="product-sku">${item.sku ? escapeHtml(item.sku) : 'Chưa có SKU'}</span><span class="qty">× ${Number(item.quantity) || 0}</span></div><div class="product-name">${escapeHtml(item.name)}${item.variant ? ` · ${escapeHtml(item.variant)}` : ''}</div></div></div>`).join('')
      : `<div class="empty-products">API chưa trả về chi tiết sản phẩm cho đơn này.</div>`;
    return `<article class="order-card">
      <div class="order-top">
        <div class="order-heading">
          <div class="order-code-row">
            <div class="order-code">${escapeHtml(order.code)}</div>
            <span class="order-status ${statusClass}">${escapeHtml(order.statusLabel || order.status || 'Chưa rõ trạng thái')}</span>
          </div>
          <div class="order-date">${escapeHtml(fmtDate(order.createdAt))}</div>
        </div>
        <span class="carrier ${carrierUnknown ? 'unknown' : ''}">${escapeHtml(order.carrier || 'Chưa xác định')}</span>
      </div>
      ${order.trackingCode ? `<div class="tracking-code">Mã vận đơn: ${escapeHtml(order.trackingCode)}</div>` : ''}
      ${items}
      <div class="order-actions"><button type="button" class="print-button" data-print-qr="${escapeHtml(key)}">In QR</button><button type="button" class="print-original-button" data-print-original="${escapeHtml(key)}">In bill</button></div>
    </article>`;
  }).join('');
  // Warm the first visible Sapo PDF while the operator reviews the result.
  prewarmVisibleOriginal();
}

function prewarmVisibleOriginal() {
  // Warm the first two likely-to-be-printed orders while the operator reads the result.
  // The shared queue limits this to two concurrent Sapo print-generation requests.
  const cards = [...$('results').querySelectorAll('.order-card')].slice(0, 2);
  if (!cards.length) return;
  const startCard = card => {
    const button = card.querySelector('[data-print-original]');
    if (!button) return;
    const key = String(button.dataset.printOriginal || '');
    if (!key || originalPrefetchStarted.has(key) || originalPreparePromises.has(key)) return;
    originalPrefetchStarted.add(key);
    prepareOriginalOrder(key).finally(() => {
      if (!originalPreparePromises.has(key)) originalPrefetchStarted.delete(key);
    });
  };
  if ('IntersectionObserver' in window) {
    const waiting = new Set(cards);
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !waiting.has(entry.target)) continue;
        waiting.delete(entry.target);
        startCard(entry.target);
        observer.unobserve(entry.target);
      }
      if (!waiting.size) observer.disconnect();
    }, { rootMargin: '650px 0px', threshold: 0.01 });
    cards.forEach(card => observer.observe(card));
  } else {
    cards.forEach((card, index) => setTimeout(() => startCard(card), 150 * index));
  }
}

async function updatePrinterStatus() {
  const indicator = $('printer-status');
  try {
    const response = await fetch('/api/print/status', { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    const connected = response.ok && Boolean(data.connected);
    const bridgeConnected = response.ok && Boolean(data.bridgeConnected);
    const version = String(data.agentVersion || '');
    indicator.className = 'printer-status';
    const agentDot = indicator.querySelector('.printer-agent-dot');
    const bridgeDot = indicator.querySelector('.printer-bridge-dot');
    agentDot.classList.toggle('connected', connected);
    agentDot.classList.toggle('disconnected', !connected);
    bridgeDot.classList.toggle('connected', bridgeConnected);
    bridgeDot.classList.toggle('disconnected', !bridgeConnected);
    agentDot.title = connected ? `Máy in đã kết nối${version ? ' · Agent v' + version : ''}` : 'Máy in chưa kết nối';
    bridgeDot.title = bridgeConnected ? 'Sapo Bridge đã kết nối' : 'Sapo Bridge chưa kết nối';
    indicator.setAttribute('aria-label', `${agentDot.title}; ${bridgeDot.title}`);
  } catch (_) {
    indicator.className = 'printer-status';
    for (const dot of indicator.querySelectorAll('.printer-dot')) { dot.classList.remove('connected'); dot.classList.add('disconnected'); }
    indicator.setAttribute('aria-label', 'Không kiểm tra được trạng thái kết nối');
  }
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
    // Check that a fresh compatible Print Agent is connected before spending time rendering.
    const statusResponse = await fetch('/api/print/status', { credentials: 'same-origin', cache: 'no-store' });
    const printer = await statusResponse.json().catch(() => ({}));
    if (!statusResponse.ok || !printer.connected) {
      throw new Error('Máy tính in chưa kết nối. Hãy mở Print Agent trên máy tính cửa hàng rồi thử lại.');
    }
    const versionParts = String(printer.agentVersion || '').split('.').map(Number);
    if (!printer.agentVersion || versionParts[0] < 2 || (versionParts[0] === 2 && versionParts[1] < 3)) {
      throw new Error('Print Agent chưa hỗ trợ in QR. Cần cập nhật Agent lên phiên bản 2.3.0 trở lên rồi khởi động lại.');
    }
    setStatus(`Đang tạo QR đơn ${order.code}…`);

    // Generate at a smaller native size, then scale to print resolution.
    // This keeps QR rendering quick while preserving crisp module edges.
    const qrHost = document.createElement('div');
    qrHost.style.cssText = 'position:fixed;left:-10000px;top:0;width:720px;height:720px;overflow:hidden';
    document.body.appendChild(qrHost);
    try {
      new QRCode(qrHost, {
        text: String(order.code).trim(),
        width: 256,
        height: 256,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M
      });
      await new Promise(resolve => requestAnimationFrame(resolve));
      const renderedCanvas = qrHost.querySelector('canvas');
      const renderedImage = qrHost.querySelector('img');
      const qrCanvas = document.createElement('canvas');
      qrCanvas.width = 256;
      qrCanvas.height = 256;
      const qrContext = qrCanvas.getContext('2d');
      if (renderedCanvas) {
        qrContext.drawImage(renderedCanvas, 0, 0, 256, 256);
      } else if (renderedImage && renderedImage.src) {
        await new Promise((resolve, reject) => {
          renderedImage.onload = resolve;
          renderedImage.onerror = reject;
          if (renderedImage.complete) resolve();
        });
        qrContext.drawImage(renderedImage, 0, 0, 256, 256);
      } else {
        throw new Error('Không tạo được hình QR từ mã đơn hàng.');
      }
      // 75 x 100 mm portrait at 203 DPI.
      const page = document.createElement('canvas');

      page.width = 599;
    page.height = 800;
    const ctx = page.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, page.width, page.height);
    // QR square: 35 mm at 203 DPI = about 280 printer pixels.
    // Center the QR + order-code group on the 75 x 100 mm white label.
    const side = 280;
    const gap = 70;
    const codeFontSize = 26;
    const codeText = String(order.code).trim();
    ctx.imageSmoothingEnabled = false;
    const qrX = (page.width - side) / 2;
    const groupHeight = side + gap + codeFontSize;
    const qrY = (page.height - groupHeight) / 2;
    ctx.drawImage(qrCanvas, qrX, qrY, side, side);

    // Print only the order code beneath the QR, with generous separation.
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `bold ${codeFontSize}px Arial, sans-serif`;
    while (ctx.measureText(codeText).width > page.width - 48 && ctx.font.match(/(\\d+)px/)) {
      const currentSize = Number(ctx.font.match(/(\\d+)px/)[1]);
      if (currentSize <= 16) break;
      ctx.font = `bold ${currentSize - 1}px Arial, sans-serif`;
    }
    ctx.fillText(codeText, page.width / 2, qrY + side + gap + codeFontSize);
      const imageBase64 = page.toDataURL('image/png').split(',')[1];

      const response = await fetch('/api/qr-print', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageBase64, copies: 1, jobName: `QR-${order.code}` })
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        throw new Error(data.error || 'Không thể gửi lệnh in QR.');
      }
      if (!response.ok || !data.ok) throw new Error(data.error || data.message || 'Không gửi được lệnh in QR.');
      setStatus(`Đã gửi QR đơn ${order.code} đến ${data.printerName || 'máy in'}.`, 'success');
      button.textContent = 'Đã gửi QR';
    } finally {
      qrHost.remove();
    }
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
const MAX_PARALLEL_ORIGINAL_PREPARES = 2;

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

function prepareOriginalOrder(orderKey) {
  const key = String(orderKey);
  if (originalPreparePromises.has(key)) return originalPreparePromises.get(key);
  const order = currentOrders.get(key);
  if (!order) return Promise.resolve(false);
  let resolveTask;
  const promise = new Promise(resolve => { resolveTask = resolve; });
  originalPreparePromises.set(key, promise);
  originalPrepareQueue.push({ key, order, promise, resolve: resolveTask });
  pumpOriginalPrepareQueue();
  return promise;
}

async function printOriginalOrder(orderKey, button) {
  const order = currentOrders.get(String(orderKey));
  if (!order) { setStatus('Không tìm thấy đơn hàng. Hãy tra cứu lại.', 'error'); return; }
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Đang lấy PDF Sapo…';
  setStatus(`Đang tìm PDF vận đơn gốc của ${order.code}…`);
  try {
    const preparing = originalPreparePromises.get(String(orderKey));
    if (preparing) {
      const prepared = await preparing;
      if (!prepared) {
        // Pre-warm can time out while the Sapo notification is still arriving.
        // Fall through to the direct route: Print Broker checks its PDF cache first
        // and can dispatch a late-arriving PDF without making the operator click twice.
        setStatus('Đang hoàn tất lấy vận đơn từ Sapo…');
      }
    }
    const response = await fetch('/api/print-original', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: { id: order.id, code: order.code } })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || `Không in được vận đơn (${response.status}).`);
    setStatus(`Đã gửi vận đơn Sapo của ${order.code} đến ${data.printerName || 'máy in'}.`, 'success');
    button.textContent = 'Đã gửi vận đơn';
  } catch (error) {
    setStatus(error.message, 'error');
    button.textContent = originalText;
    button.disabled = false;
    updatePrinterStatus();
  }
}

async function search(query, { force = false } = {}) {
  query = String(query || '').trim();
  if (query.length < 2) { setStatus('Nhập ít nhất 2 ký tự để tra cứu.', 'error'); return; }
  if (!force && query === lastQuery) return;
  lastQuery = query;
  const runId = ++activeSearchRun;
  if (activeController) activeController.abort();
  activeController = new AbortController();
  const signal = activeController.signal;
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
          throw new Error('Chưa có phiên Sapo hợp lệ trên Worker. Hãy mở Sapo trên Edge và tải lại trang; Sapo Print Bridge sẽ tự đồng bộ token khi đã bật đồng bộ xác thực.');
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
      renderOrders(view);
      nextPage = data.nextPage || null;
      if (nextPage) {
        const elapsed = ((performance.now() - requestStarted) / 1000).toFixed(1);
        setStatus(orders.length
          ? `Đã tìm thấy ${orders.length} đơn · đang quét sâu hơn (${scanned} đơn, ${elapsed}s lượt vừa rồi)…`
          : `Đang tìm trong lịch sử cũ hơn · đã quét ${scanned} đơn…`);
      }
    }
    if (runId !== activeSearchRun || signal.aborted) return;
    const finalOrders = [...merged.values()].sort((a, b) => (Number(b.createdTs) || 0) - (Number(a.createdTs) || 0));
    const partial = Boolean(finalData?.partial);
    renderOrders({
      ...(finalData || {}),
      query,
      orders: finalOrders,
      count: finalOrders.length,
      scanned,
      hasMore: false,
      partial
    });
    setStatus(`Đã tìm ${finalOrders.length} đơn · đã kiểm tra ${scanned} đơn.`);
  } catch (error) {
    if (error.name !== 'AbortError' && runId === activeSearchRun) {
      $('results').innerHTML = `<div class="empty-state"><strong>Không tra cứu được</strong><br>${escapeHtml(error.message)}</div>`;
      setStatus(error.message, 'error');
    }
  }
}

async function stopScanner() {
  if (scannerFrame) cancelAnimationFrame(scannerFrame);
  scannerFrame = 0;
  if (scannerStream) scannerStream.getTracks().forEach(track => track.stop());
  scannerStream = null;
  const video = $('qr-video');
  if (video) video.srcObject = null;
  $('scanner-panel').classList.add('hidden');
}
async function scanFrame() {
  const video = $('qr-video');
  if (!barcodeDetector || !video || video.readyState < 2) {
    scannerFrame = requestAnimationFrame(scanFrame);
    return;
  }
  try {
    const codes = await barcodeDetector.detect(video);
    const found = codes.find(code => code.rawValue && String(code.rawValue).trim());
    if (found) {
      const value = String(found.rawValue).trim();
      $('last4').value = value;
      lastQuery = '';
      await stopScanner();
      search(value, { force:true });
      return;
    }
  } catch (_) {}
  scannerFrame = requestAnimationFrame(scanFrame);
}
async function startScanner() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('Trình duyệt không hỗ trợ camera. Hãy mở trang bằng HTTPS trên Edge/Chrome mới.', 'error');
    return;
  }
  if (!('BarcodeDetector' in window)) {
    setStatus('Trình duyệt này chưa hỗ trợ nhận diện QR trực tiếp. Hãy cập nhật Edge/Chrome mới nhất.', 'error');
    return;
  }
  try {
    barcodeDetector = new BarcodeDetector({ formats:['qr_code'] });
    $('scanner-panel').classList.remove('hidden');
    setStatus('Đang mở camera…');
    scannerStream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:{ ideal:'environment' }, width:{ ideal:1280 }, height:{ ideal:720 } }, audio:false });
    const video = $('qr-video');
    video.srcObject = scannerStream;
    await video.play();
    setStatus('Đưa mã QR vào giữa khung hình để tự động tra cứu.');
    scannerFrame = requestAnimationFrame(scanFrame);
  } catch (error) {
    await stopScanner();
    setStatus(error.name === 'NotAllowedError' ? 'Chưa được cấp quyền camera. Hãy cho phép camera trong trình duyệt.' : 'Không mở được camera. Kiểm tra camera đang được ứng dụng khác sử dụng hay không.', 'error');
  }
}
$('scan-button').addEventListener('click', startScanner);
$('scanner-close').addEventListener('click', stopScanner);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopScanner(); });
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
  if (query.length >= 2) search(query, { force:true });
  else {
    resultsSection.classList.add('hidden');
    setStatus(activeScope === 'all' ? 'Chế độ tất cả đơn hàng.' : 'Chế độ đơn hỏa tốc.');
  }
}));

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
  setStatus('');
});
$('results').addEventListener('pointerover', event => {
  const button = event.target.closest('[data-print-original]');
  if (!button || button.contains(event.relatedTarget)) return;
  prepareOriginalOrder(button.dataset.printOriginal);
});
$('results').addEventListener('pointerdown', event => {
  const button = event.target.closest('[data-print-original]');
  if (button) prepareOriginalOrder(button.dataset.printOriginal);
});
$('results').addEventListener('click', event => {
  const originalButton = event.target.closest('[data-print-original]');
  if (originalButton) { printOriginalOrder(originalButton.dataset.printOriginal, originalButton); return; }
  const qrButton = event.target.closest('[data-print-qr]');
  if (qrButton) printQrOrder(qrButton.dataset.printQr, qrButton);
});
(function init() { searchPanel.classList.remove('hidden'); setStatus('Sẵn sàng tra cứu đơn hàng.'); updatePrinterStatus(); setInterval(updatePrinterStatus, 30000); })();
