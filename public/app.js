const $ = (id) => document.getElementById(id);
const searchPanel = $('search-panel');
const resultsSection = $('results-section');
const statusEl = $('status');
let searchTimer = null;
let activeController = null;
let lastQuery = '';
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
  $('partial-warning').classList.toggle('hidden', !data.partial);
  const results = $('results');
  currentOrders.clear();
  if (!data.orders.length) {
    results.innerHTML = `<div class="empty-state"><div class="empty-icon">⌕</div><strong>Chưa tìm thấy đơn phù hợp</strong><br>Thử mã đơn, mã vận đơn hoặc một đoạn địa chỉ có trong dữ liệu Sapo.</div>`;
    return;
  }
  results.innerHTML = data.orders.map(order => {
    const key = String(order.id || order.code);
    currentOrders.set(key, order);
    const carrierUnknown = !order.carrier || order.carrier === 'Chưa xác định';
    const items = order.items && order.items.length
      ? order.items.map(item => `<div class="product-row"><div class="product-main"><div class="sku-line"><span class="product-sku">${item.sku ? escapeHtml(item.sku) : 'Chưa có SKU'}</span><span class="qty">× ${Number(item.quantity) || 0}</span></div><div class="product-name">${escapeHtml(item.name)}${item.variant ? ` · ${escapeHtml(item.variant)}` : ''}</div></div></div>`).join('')
      : `<div class="empty-products">API chưa trả về chi tiết sản phẩm cho đơn này.</div>`;
    return `<article class="order-card">
      <div class="order-top"><div><div class="order-code">${escapeHtml(order.code)}</div><div class="order-date">${escapeHtml(fmtDate(order.createdAt))}</div></div><span class="carrier ${carrierUnknown ? 'unknown' : ''}">${escapeHtml(order.carrier || 'Chưa xác định')}</span></div>
      ${order.trackingCode ? `<div class="tracking-code">Mã vận đơn: ${escapeHtml(order.trackingCode)}</div>` : ''}
      ${order.address ? `<div class="order-address">${escapeHtml(order.address)}</div>` : ''}
      ${items}
      <div class="order-actions"><button type="button" class="print-button" data-print-qr="${escapeHtml(key)}">▦ In QR</button><button type="button" class="print-original-button" data-print-original="${escapeHtml(key)}">▤ In vận đơn Sapo</button></div>
    </article>`;
  }).join('');
  // Bắt đầu lấy trước PDF của toàn bộ đơn ngay khi kết quả vừa render.
  // Giới hạn 2 yêu cầu đồng thời để tránh dồn lệnh vào Sapo.
  for (const order of data.orders) prepareOriginalOrder(String(order.id || order.code));
}

async function updatePrinterStatus() {
  const indicator = $('printer-status');
  try {
    const response = await fetch('/api/print/status', { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    const connected = response.ok && Boolean(data.connected);
    const bridgeConnected = response.ok && Boolean(data.bridgeConnected);
    const version = String(data.agentVersion || '');
    indicator.className = `printer-status ${connected && bridgeConnected ? 'online' : 'offline'}`;
    indicator.innerHTML = `<span class="printer-dot"></span>${connected ? 'Máy in đã kết nối' : 'Máy in chưa kết nối'}${version ? ' · Agent v' + version : ''} · ${bridgeConnected ? 'Sapo Bridge đã kết nối' : 'Sapo Bridge chưa kết nối'}`;
  } catch (_) {
    indicator.className = 'printer-status offline';
    indicator.innerHTML = '<span class="printer-dot"></span>Không kiểm tra được kết nối máy in';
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
    if (preparing) await preparing;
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
  if (activeController) activeController.abort();
  activeController = new AbortController();
  $('search-button').disabled = true;
  $('search-button').textContent = 'Đang tìm…';
  resultsSection.classList.remove('hidden');
  $('results').innerHTML = `<div class="empty-state">Đang tìm các đơn mới nhất…</div>`;
  setStatus('Đang kết nối Sapo…');
  try {
    const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { credentials:'same-origin', signal:activeController.signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Không tìm được đơn hàng (${response.status}).`);
    renderOrders(data);
    setStatus(data.cached ? 'Kết quả vừa được lưu tạm trong thời gian ngắn.' : 'Đã cập nhật từ Sapo.');
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('results').innerHTML = `<div class="empty-state"><strong>Không tra cứu được</strong><br>${escapeHtml(error.message)}</div>`;
      setStatus(error.message, 'error');
    }
  } finally {
    $('search-button').disabled = false;
    $('search-button').textContent = 'Tra cứu';
  }
}
$('search-form').addEventListener('submit', event => { event.preventDefault(); search($('last4').value.trim(), { force:true }); });
$('last4').addEventListener('input', event => {
  clearTimeout(searchTimer);
  const value = event.target.value.trim();
  if (value.length >= 2) searchTimer = setTimeout(() => search(value), 550);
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
