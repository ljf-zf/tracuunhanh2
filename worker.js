const cache = new Map();
const orderPageCache = new Map();
const ORDER_PAGE_CACHE_MS = 60000;
const SEARCH_PAGE_CONCURRENCY = 3;
const SAPO_RETRY_ATTEMPTS = 3;
const MAX_PAGES_DEFAULT = 45;
const MAX_PAGES_HARD_LIMIT = 45;
const CACHE_SECONDS_DEFAULT = 10;
const WORKER_VERSION = '2.6.5';
const AGENT_FRESH_MS = 90000;
const AGENT_ACK_TIMEOUT_MS = 4500;
const COMPLETED_JOB_TTL_MS = 5 * 60 * 1000;
let serverQueryUnsupportedUntil = 0;
const AUTH_KV_KEY = 'sapo-auth-current';
const AUTH_KV_TTL_SECONDS = 60 * 60 * 24 * 60;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    }
  });
}

function jwtExpiryMs(token) {
  const value = String(token || '').replace(/^Bearer\s+/i, '').trim();
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  try {
    const payloadText = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(payloadText.padEnd(Math.ceil(payloadText.length / 4) * 4, '=')));
    const exp = Number(payload.exp);
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch (_) {
    return null;
  }
}

function usableToken(token) {
  const value = String(token || '').trim();
  if (!value) return false;
  const expiry = jwtExpiryMs(value);
  return expiry === null || expiry > Date.now() + 30000;
}

async function readSyncedAuth(env) {
  if (!env.SAPO_AUTH_KV) return null;
  try {
    return await env.SAPO_AUTH_KV.get(AUTH_KV_KEY, 'json');
  } catch (_) {
    return null;
  }
}

async function getSapoConfig(env) {
  const origin = String(env.SAPO_ORIGIN || 'https://market-place.sapoapps.vn').trim();
  let parsed;
  try { parsed = new URL(origin); } catch { throw new Error('SAPO_ORIGIN không hợp lệ.'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'market-place.sapoapps.vn') {
    throw new Error('SAPO_ORIGIN phải dùng HTTPS và trỏ tới market-place.sapoapps.vn.');
  }

  const synced = await readSyncedAuth(env);
  const syncedAuthorization = usableToken(synced?.authorization) ? String(synced.authorization).trim() : '';
  const syncedMarketToken = usableToken(synced?.xMarketToken) ? String(synced.xMarketToken).trim() : '';
  const hasUsableSynced = Boolean(syncedAuthorization || syncedMarketToken);

  const envAuthorization = usableToken(env.SAPO_AUTHORIZATION) ? String(env.SAPO_AUTHORIZATION).trim() : '';
  const envMarketToken = usableToken(env.SAPO_MARKET_TOKEN) ? String(env.SAPO_MARKET_TOKEN).trim() : '';
  // Merge từng header độc lập: KV có thể cập nhật X-Market-Token trước,
  // trong khi Authorization vẫn đang hợp lệ từ cấu hình Secret (hoặc ngược lại).
  const authorization = syncedAuthorization || envAuthorization;
  const marketToken = syncedMarketToken || envMarketToken;
  const accountId = String(synced?.xMarketAccountId || env.SAPO_MARKET_ACCOUNT_ID || '').trim();

  const headers = { Accept: 'application/json' };
  if (authorization) headers.Authorization = authorization;
  if (marketToken) headers['X-Market-Token'] = marketToken;
  if (accountId) headers['X-Market-Account-Id'] = accountId;

  if (!authorization && !marketToken) {
    const hasAnySaved = Boolean(
      String(synced?.authorization || '').trim() ||
      String(synced?.xMarketToken || '').trim() ||
      String(env.SAPO_AUTHORIZATION || '').trim() ||
      String(env.SAPO_MARKET_TOKEN || '').trim()
    );
    if (hasAnySaved) {
      throw new Error('Token Sapo đã hết hạn hoặc sắp hết hạn. Hãy kiểm tra bot.mjs trên PC TV đang chạy và có skuSyncSecret đúng.');
    }
    throw new Error('Chưa có token Sapo. Hãy chạy bot.mjs trên PC TV (đã điền skuSyncSecret) để tự đồng bộ token.');
  }
  return {
    origin: parsed.origin,
    headers,
    source: hasUsableSynced ? 'bot-kv' : 'cloudflare-secret',
    syncedAt: hasUsableSynced ? Number(synced?.capturedAt || 0) : 0,
    query: {
      channelType: String(synced?.channelType || env.SAPO_CHANNEL_TYPE || ''),
      connectionIds: String(synced?.connectionIds || env.SAPO_CONNECTION_IDS || ''),
      sortBy: String(synced?.sortBy || env.SAPO_SORT_BY || 'ISSUED_AT'),
      orderBy: String(synced?.orderBy || env.SAPO_ORDER_BY || 'desc'),
      channelOrderStatus: String(env.SAPO_CHANNEL_ORDER_STATUS || 'READY_TO_SHIP,RETRY_SHIP')
    }
  };
}

function normalizeSearch(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'd')
    .toLocaleLowerCase('vi-VN')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim().replace(/\s+/g, ' ');
}

function orderCodeCandidates(o) {
  return [o.channel_order_number, o.sapo_order_code, o.order_code, o.code, o.order_number, o.orderNumber, o.name, o.tracking_code, o.tracking_number]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(String);
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const text = String(raw).trim();
  if (!text) return 0;
  if (/^\d{9,13}(\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function getOrderDate(o) {
  const candidates = [o.created_at, o.createdAt, o.order_created_at, o.issued_at, o.create_time, o.created_on, o.updated_at, o.updatedAt];
  for (const raw of candidates) {
    const ts = parseTimestampMs(raw);
    if (ts > 0) return ts;
  }
  return 0;
}

function normalizeCarrierName(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const norm = normalizeSearch(text);
  if (!norm || /^(chua xac dinh|unknown|none|null|n a|khong ro|chua co)$/.test(norm)) return '';
  if (/spx instant|shopee.*instant|hoa toc/.test(norm)) return /spx/.test(norm) ? 'SPX Instant' : (text.length <= 20 ? text : 'Hỏa tốc');
  if (/spx|shopee express|shopee xpress/.test(norm) && /cong kenh|bulky/.test(norm)) return 'SPX cồng kềnh';
  if (/spx|shopee express|shopee xpress/.test(norm)) return 'SPX';
  if (/green sm|greensm|xanh sm/.test(norm)) return 'Green SM';
  if (/grabexpress|grab express/.test(norm)) return 'GrabExpress';
  if (/giao hang nhanh|\bghn\b/.test(norm)) return 'GHN';
  if (/giao hang tiet kiem|\bghtk\b/.test(norm)) return 'GHTK';
  if (/viettel post|viettelpost|\bvtp\b/.test(norm)) return 'Viettel Post';
  if (/j t|jt express|jandtexpress/.test(norm)) return 'J&T';
  if (/ninja van|ninjavan/.test(norm)) return 'Ninja Van';
  if (/best express/.test(norm)) return 'BEST';
  if (/lazada express|\blex\b/.test(norm)) return 'LEX';
  if (/vnpost|vietnam post|buu dien/.test(norm)) return 'VNPost';
  return text;
}

function carrierFromTracking(tracking) {
  const code = String(tracking || '').trim().toUpperCase();
  if (!code) return '';
  if (/^SPX/.test(code)) return 'SPX';
  if (/^GHN/.test(code)) return 'GHN';
  if (/^GHTK/.test(code)) return 'GHTK';
  if (/^(VTP|VT)/.test(code)) return 'Viettel Post';
  if (/^JT/.test(code)) return 'J&T';
  if (/^LEX/.test(code)) return 'LEX';
  if (/^(NVN|NINJA)/.test(code)) return 'Ninja Van';
  if (/^BEST/.test(code)) return 'BEST';
  if (/^(EMS|VN\d)/.test(code)) return 'VNPost';
  return '';
}

function getCarrier(o) {
  const listContainers = [
    ...(Array.isArray(o.fulfillments) ? o.fulfillments : []),
    ...(Array.isArray(o.packages) ? o.packages : []),
    ...(Array.isArray(o.shipping_packages) ? o.shipping_packages : []),
    ...(Array.isArray(o.shipments) ? o.shipments : [])
  ].filter(Boolean);
  const candidates = [
    o.shipping_provider_name, o.shipping_provider, o.shipping_carrier, o.shipping_carrier_name,
    o.channel_shipping_carrier, o.carrier_name, o.carrier, o.delivery_service_provider_name,
    o.delivery_partner, o.shipping_company, o.transport_name, o.shipper_name, o.fulfillment_provider,
    o.logistic_name, o.logistics_name, o.shipping_method_name, o.shipping_service_name,
    o.shipping && (o.shipping.provider_name || o.shipping.carrier_name || o.shipping.carrier || o.shipping.name),
    o.shipping_info && (o.shipping_info.provider_name || o.shipping_info.carrier_name || o.shipping_info.carrier || o.shipping_info.name),
    o.shipping_method && (o.shipping_method.name || o.shipping_method.title),
    o.shipping_package && (o.shipping_package.shipping_provider_name || o.shipping_package.carrier_name || o.shipping_package.shipping_carrier),
    o.shipment && (o.shipment.shipping_provider_name || o.shipment.carrier_name || o.shipment.provider_name),
    o.delivery_info && (o.delivery_info.shipping_provider_name || o.delivery_info.carrier_name || o.delivery_info.provider_name),
    ...listContainers.flatMap(item => [
      item.shipping_provider_name, item.shipping_provider, item.shipping_carrier,
      item.carrier_name, item.delivery_service_provider_name, item.shipping_method_name,
      item.logistic_name, item.provider_name
    ])
  ];
  for (const value of candidates) {
    if (typeof value === 'string') {
      const normalized = normalizeCarrierName(value);
      if (normalized) return normalized;
    } else if (value && typeof value === 'object') {
      const name = value.name || value.title || value.provider_name || value.carrier_name || value.code;
      const normalized = normalizeCarrierName(name);
      if (normalized) return normalized;
    }
  }
  const trackingValues = [
    o.tracking_code, o.tracking_number,
    ...listContainers.flatMap(item => [item.tracking_code, item.tracking_number])
  ];
  for (const tracking of trackingValues) {
    const byTracking = carrierFromTracking(tracking);
    if (byTracking) return byTracking;
  }
  const raw = JSON.stringify(o).toLowerCase();
  const known = [
    ['green sm', 'Green SM'], ['greensm', 'Green SM'], ['xanh sm', 'Green SM'],
    ['grabexpress', 'GrabExpress'], ['grab', 'Grab'],
    ['be delivery', 'be'], ['bedelivery', 'be'], ['befood', 'be'],
    ['spx instant', 'SPX Instant'], ['spx express hang cong kenh', 'SPX cồng kềnh'], ['spx cong kenh', 'SPX cồng kềnh'], ['spx bulky', 'SPX cồng kềnh'], ['spx express', 'SPX'], ['shopee express', 'SPX'], ['shopee xpress', 'SPX'], ['spx', 'SPX'],
    ['ahamove', 'Ahamove'], ['lalamove', 'Lalamove'],
    ['giao hang nhanh', 'GHN'], ['ghn', 'GHN'],
    ['giao hang tiet kiem', 'GHTK'], ['ghtk', 'GHTK'],
    ['viettel post', 'Viettel Post'], ['viettelpost', 'Viettel Post'],
    ['j&t', 'J&T'], ['jt express', 'J&T'],
    ['best express', 'BEST'], ['ninja van', 'Ninja Van'], ['ninjavan', 'Ninja Van'],
    ['lazada express', 'LEX'], ['vnpost', 'VNPost'], ['vietnam post', 'VNPost'],
    ['nhat tin', 'Nhất Tín'], ['kerry', 'Kerry']
  ];
  for (const [needle, label] of known) if (raw.includes(needle)) return label;

  const methodText = normalizeSearch([
    o.shipping_type, o.delivery_type, o.shipment_type, o.service_type,
    o.channel_shipping_method, o.logistic_type, o.shipping_method
  ].filter(v => typeof v === 'string').join(' '));
  if (methodText) {
    if (/hoa toc|instant|express/.test(methodText)) return 'Hỏa tốc';
    if (/cong kenh|bulky/.test(methodText)) return 'Hàng cồng kềnh';
    if (/tiet kiem|economy/.test(methodText)) return 'Tiết kiệm';
    if (/nhanh|standard/.test(methodText)) return 'Nhanh';
  }

  const channelText = normalizeSearch([
    o.channel_type, o.channel_name, o.source, o.platform, o.marketplace, o.channel
  ].filter(v => typeof v === 'string').join(' '));
  if (/shopee/.test(channelText)) return 'Shopee';
  if (/tiktok/.test(channelText)) return 'TikTok';
  if (/lazada/.test(channelText)) return 'Lazada';
  if (/tiki/.test(channelText)) return 'Tiki';
  if (/sendo/.test(channelText)) return 'Sendo';
  return 'Chờ ĐVVC';
}

function getItems(o) {
  const arr = o.items || o.line_items || o.order_items || o.products || o.details || (o.order && (o.order.items || o.order.line_items)) || [];
  if (!Array.isArray(arr)) return [];
  return arr.map(item => {
    const product = item.product || item.variant || {};
    const name = item.item_name || item.product_name || item.name || item.title || item.variation_name || product.name || product.title || product.item_name || 'Sản phẩm chưa có tên';
    const variant = item.variation_name || item.variant_name || item.variant_title || '';
    const qty = Number(item.quantity ?? item.qty ?? item.amount ?? item.ordered_quantity ?? 0);
    const sku = firstText(item.sku, item.item_sku, item.model_sku, item.variation_sku, product.sku);
    return { name: String(name), variant: variant && String(variant) !== String(name) ? String(variant) : '', quantity: Number.isFinite(qty) ? qty : 0, sku, unitPrice: firstNumber(item.unit_price, item.price, item.sale_price, item.price_after_discount), lineTotal: firstNumber(item.line_total, item.total_price, item.final_amount, item.amount) };
  });
}

function getAddressCandidates(order) {
  const found = [];
  const seen = new Set();
  const directKeys = /^(address|full_address|address_line|address1|address2|street|street_address|shipping_address|delivery_address|receiver_address|recipient_address|customer_address|province_name|district_name|ward_name|commune_name|city_name|province|district|ward|commune|city|town|location_name)$/i;
  const add = value => {
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).trim();
      if (text.length >= 2 && !seen.has(text)) { seen.add(text); found.push(text); }
    }
  };
  const walk = (value, depth = 0) => {
    if (!value || depth > 7 || found.length >= 80) return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 40)) walk(item, depth + 1); return; }
    if (typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (directKeys.test(key)) {
        if (typeof child === 'string' || typeof child === 'number') add(child);
        else if (child && typeof child === 'object') walk(child, depth + 1);
      }
      if (child && typeof child === 'object' && depth < 7) walk(child, depth + 1);
    }
  };
  walk(order);
  return found;
}

function getAddress(order) {
  const parts = getAddressCandidates(order);
  // Keep the presentation readable and avoid showing many repeated nested fields.
  return parts.slice(0, 12).join(', ');
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).trim();
      if (text) return text;
    }
  }
  return '';
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function getPrintFields(o) {
  const customer = o.customer || o.buyer || {};
  const shipping = o.shipping_address || o.delivery_address || o.receiver_address || o.shippingAddress || {};
  const payment = o.payment_info || o.payment || o.payment_summary || {};
  const totals = o.price_summary || o.amounts || o.financial || {};
  const customerName = firstText(
    o.receiver_name, o.customer_name, o.recipient_name, o.ship_to_name,
    shipping.receiver_name, shipping.full_name, shipping.name,
    customer.full_name, customer.name, customer.customer_name
  );
  const phone = firstText(
    o.receiver_phone, o.customer_phone, o.phone_number, o.phone, o.recipient_phone,
    shipping.phone_number, shipping.phone, shipping.receiver_phone,
    customer.phone_number, customer.phone, customer.mobile
  );
  const totalAmount = firstNumber(o.total_amount, o.total_price, o.grand_total, o.order_total, o.total,
    totals.total_amount, totals.total_price, totals.grand_total, payment.total_amount);
  const shippingFee = firstNumber(o.shipping_fee, o.shipping_fee_amount, o.delivery_fee, o.shipping_price,
    o.total_shipping_fee, totals.shipping_fee, totals.delivery_fee);
  const discountAmount = firstNumber(o.discount_amount, o.total_discount, o.discount, totals.discount_amount, totals.discount);
  const codAmount = firstNumber(o.cod_amount, o.amount_to_collect, o.collect_amount, o.cash_on_delivery, payment.cod_amount);
  const paymentMethod = firstText(o.payment_method_name, o.payment_method, payment.method_name, payment.method, payment.name);
  return { customerName, phone, totalAmount, shippingFee, discountAmount, codAmount, paymentMethod };
}

function mapOrder(o) {
  const codes = orderCodeCandidates(o);
  const fullCode = String(o.channel_order_number || o.sapo_order_code || o.order_code || o.code || o.order_number || codes[0] || 'Không rõ mã');
  const createdTs = getOrderDate(o);
  const rawCreated = o.created_at || o.createdAt || o.order_created_at || o.issued_at || o.create_time || '';
  return {
    id: String(o.id || o.order_id || fullCode),
    code: fullCode,
    trackingCode: String(o.tracking_code || o.tracking_number || ''),
    createdAt: createdTs ? new Date(createdTs).toISOString() : rawCreated,
    createdTs,
    carrier: (function(c){ if (c === 'SPX') { const m = normalizeSearch([o.shipping_method_name, o.shipping_service_name, o.shipping_provider_name, o.shipping_type, o.delivery_type, o.service_type, o.channel_shipping_method, o.logistic_type, typeof o.shipping_method === 'string' ? o.shipping_method : (o.shipping_method?.name || '')].filter(Boolean).join(' ')); if (/cong kenh|bulky/.test(m)) return 'SPX cồng kềnh'; } return c; })(getCarrier(o)),
    address: getAddress(o),
    ...getPrintFields(o),
    items: getItems(o),
    status: firstText(o.channel_order_status, o.channel_order_status_name, o.channelOrderStatus, o.status_name, o.statusName, o.status, o.fulfillment_status, o.fulfillmentStatus, o.shipping_status_name, o.shipping_status),
    statusLabel: statusLabel(firstText(o.channel_order_status, o.channel_order_status_name, o.channelOrderStatus, o.status_name, o.statusName, o.status, o.fulfillment_status, o.fulfillmentStatus, o.shipping_status_name, o.shipping_status)),
    statusKey: statusKey(firstText(o.channel_order_status, o.channel_order_status_name, o.channelOrderStatus, o.status_name, o.statusName, o.status, o.fulfillment_status, o.fulfillmentStatus, o.shipping_status_name, o.shipping_status))
  };
}


function statusKey(value) {
  const s = normalizeSearch(value);
  if (/in cancel|cancel request|cho huy|dang cho huy/.test(s)) return 'cancelling';
  if (/cancel|cancelled|canceled|huy|void/.test(s)) return 'cancelled';
  if (/to confirm receive|confirm receive|cho xac nhan da nhan|awaiting receipt/.test(s)) return 'awaiting_receipt';
  if (/delivered|completed|done|giao thanh cong|da giao|received/.test(s)) return 'delivered';
  if (/shipping|in transit|transit|delivering|dang giao|dang van chuyen|picked up|out for delivery|shipped/.test(s)) return 'shipping';
  if (/ready to ship|retry ship|processed|processing|confirmed|packed|cho lay hang|da xu ly|dang xu ly|xac nhan|cho xac nhan/.test(s)) return 'processing';
  if (/pending|waiting|new|unconfirmed|cho xac nhan|moi tao/.test(s)) return 'pending';
  if (/to return|return|returned|hoan hang|tra hang/.test(s)) return 'returned';
  if (/failed|delivery fail|giao that bai|khong giao duoc/.test(s)) return 'failed';
  if (/refund|refunded|hoan tien/.test(s)) return 'refunded';
  if (/unpaid|chua thanh toan/.test(s)) return 'unpaid';
  return 'other';
}
function statusLabel(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'Chưa rõ trạng thái';
  const token = raw.toLowerCase().replace(/[ -]+/g, '_');
  const exact = {
    ready_to_ship: 'Chờ lấy hàng',
    retry_ship: 'Chờ giao lại',
    processed: 'Đã xử lý',
    processing: 'Đang xử lý',
    waiting_for_confirmation: 'Chờ xác nhận',
    pending: 'Chờ xác nhận',
    confirmed: 'Đã xác nhận',
    packed: 'Đã đóng gói',
    packing: 'Đang đóng gói',
    shipped: 'Đã bàn giao vận chuyển',
    shipping: 'Đang vận chuyển',
    in_transit: 'Đang vận chuyển',
    out_for_delivery: 'Đang giao hàng',
    delivered: 'Đã giao',
    completed: 'Đã hoàn thành',
    to_confirm_receive: 'Chờ xác nhận đã nhận hàng',
    to_confirm_received: 'Chờ xác nhận đã nhận hàng',
    to_receive: 'Chờ nhận hàng',
    in_cancel: 'Đang chờ hủy',
    cancel_requested: 'Đang chờ hủy',
    cancelled_by_buyer: 'Người mua đã hủy',
    cancelled_by_seller: 'Người bán đã hủy',
    cancelled_by_system: 'Hệ thống đã hủy',
    to_return: 'Yêu cầu trả hàng',
    return: 'Đang hoàn hàng',
    returned: 'Đã hoàn hàng',
    cancelled: 'Đã hủy',
    canceled: 'Đã hủy',
    void: 'Đã hủy',
    unpaid: 'Chưa thanh toán',
    paid: 'Đã thanh toán',
    pending_payment: 'Chờ thanh toán',
    delivery_failed: 'Giao hàng thất bại',
    failed_delivery: 'Giao hàng thất bại',
    refunded: 'Đã hoàn tiền',
    refund: 'Đang hoàn tiền'
  };
  if (exact[token]) return exact[token];
  const key = statusKey(raw);
  const labels = {
    cancelling: 'Đang chờ hủy',
    cancelled: 'Đã hủy',
    awaiting_receipt: 'Chờ xác nhận đã nhận hàng',
    delivered: 'Đã giao',
    shipping: 'Đang giao',
    processing: 'Đang xử lý',
    pending: 'Chờ xác nhận',
    returned: 'Đã hoàn hàng',
    failed: 'Giao hàng thất bại',
    refunded: 'Đã hoàn tiền',
    unpaid: 'Chưa thanh toán'
  };
  if (labels[key]) return labels[key];
  return raw.replace(/_/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase());
}

async function waitUnlessAborted(ms, signal) {
  if (signal?.aborted) throw new DOMException('Search request aborted', 'AbortError');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() { cleanup(); resolve(); }
    function aborted() { clearTimeout(timer); cleanup(); reject(new DOMException('Search request aborted', 'AbortError')); }
    function cleanup() { signal?.removeEventListener('abort', aborted); }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}
function indexRawOrder(raw) {
  const normCodes = orderCodeCandidates(raw).map(normalizeSearch).filter(Boolean);
  const normSkus = [];
  const compactSkus = [];
  const seenSku = new Set();
  for (const item of getItems(raw)) {
    const normSku = normalizeSearch(item.sku);
    if (!normSku || seenSku.has(normSku)) continue;
    seenSku.add(normSku);
    normSkus.push(normSku);
    const compact = normSku.replace(/\s+/g, '');
    if (compact) compactSkus.push(compact);
  }
  const normAddress = normalizeSearch(getAddress(raw));
  return { raw, normCodes, normSkus, compactSkus, normAddress };
}

function matchIndexedOrder(entry, normalizedQuery) {
  const codeMatch = entry.normCodes.some(value => value.includes(normalizedQuery));
  if (codeMatch) return { matched: true, matchedBy: 'code', exact: entry.normCodes.some(value => value === normalizedQuery) };
  const compactQuery = normalizedQuery.replace(/\s+/g, '');
  const skuMatch = Boolean(
    entry.normSkus && entry.normSkus.length &&
    (entry.normSkus.includes(normalizedQuery) || (compactQuery.length >= 2 && entry.compactSkus.includes(compactQuery)))
  );
  if (skuMatch) return { matched: true, matchedBy: 'sku', exact: false };
  const addressMatch = Boolean(entry.normAddress && entry.normAddress.includes(normalizedQuery));
  return { matched: addressMatch, matchedBy: 'address', exact: false };
}

function looksLikeServerQueryableCode(normalizedQuery) {
  const compact = normalizedQuery.replace(/\s+/g, '');
  return compact.length >= 6 && /^[a-z0-9]+$/.test(compact) && /\d/.test(compact) && !normalizedQuery.includes(' ');
}

function parseSemver(version) {
  const parts = String(version || '').trim().split('.').map(n => Number(n));
  if (parts.length < 2 || parts.some(n => !Number.isFinite(n))) return null;
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function semverAtLeast(version, major, minor, patch = 0) {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  if (parsed[0] !== major) return parsed[0] > major;
  if (parsed[1] !== minor) return parsed[1] > minor;
  return parsed[2] >= patch;
}


const LATE_ORDERS_CACHE_TTL_MS = 30 * 1000;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
let lateOrdersCache = { key: '', expires: 0, payload: null };

function getVnDayIndex(tsMs) {
  return Math.floor((tsMs + VN_OFFSET_MS) / DAY_MS);
}

function formatVnDateFromDayIndex(dayIdx) {
  const d = new Date(dayIdx * DAY_MS);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}


// ---------- Yêu cầu huỷ đơn (IN_CANCEL) ----------
let cancelOrdersCache = { expires: 0, payload: null };
const CANCEL_CACHE_TTL_MS = 20000;

function decodeAccountIdFromHeaders(headers = {}) {
  const b64 = String(headers['X-Market-Account-Id'] || headers['x-market-account-id'] || '').trim();
  if (!b64) return '';
  try {
    const decoded = atob(b64).trim();
    return /^\d+$/.test(decoded) ? decoded : '';
  } catch {
    return '';
  }
}

async function handleCancelOrders(request, env) {
  const url = new URL(request.url);
  const forceRefresh = url.searchParams.get('refresh') === '1';
  const now = Date.now();
  if (!forceRefresh && cancelOrdersCache.payload && cancelOrdersCache.expires > now) {
    return json({ ...cancelOrdersCache.payload, cached: true });
  }
  try {
    const config = await getSapoConfig(env);
    const pageData = await fetchOrdersPage(config, env, 1, 'cancel', request.signal);
    const rawList = Array.isArray(pageData?.indexed) ? pageData.indexed : [];
    const orders = rawList.map(entry => {
      const raw = entry?.raw || {};
      const mapped = mapOrder(raw);
      return {
        ...mapped,
        shopName: firstText(raw.connection_name, raw.shop_name, raw.shopName, raw.channel_name, raw.store_name, mapped.shopName),
        printed: Boolean(raw.printed || raw.is_printed || String(raw.print_status || '').toLowerCase() === 'printed' || mapped.printed),
      };
    });
    const total = Number(pageData?.total ?? orders.length);
    const payload = { ok: true, total: Number.isFinite(total) ? total : orders.length, orders, updatedAt: now, cached: false };
    cancelOrdersCache = { expires: now + CANCEL_CACHE_TTL_MS, payload };
    return json(payload);
  } catch (err) {
    return json({ ok: false, error: String(err?.message || err || 'Không lấy được danh sách yêu cầu hủy.') }, 502);
  }
}

async function handleRespondCancelOrder(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu yêu cầu không hợp lệ.' }, 400); }
  const orderId = String(body?.orderId || '').trim();
  const operation = String(body?.operation || '').trim().toUpperCase();
  if (!orderId || !/^\d+$/.test(orderId)) return json({ ok: false, error: 'Thiếu hoặc sai orderId.' }, 400);
  if (operation !== 'ACCEPT' && operation !== 'REJECT') return json({ ok: false, error: 'operation phải là ACCEPT hoặc REJECT.' }, 400);

  try {
    const config = await getSapoConfig(env);
    const accountId = String(env.SAPO_ACCOUNT_ID || decodeAccountIdFromHeaders(config.headers) || '').trim();
    const accountName = String(env.SAPO_ACCOUNT_NAME || '').trim();
    const url = new URL('/v2/orders/handle_buyer_cancellation', config.origin);
    if (accountId) url.searchParams.set('accountId', accountId);
    if (accountName) url.searchParams.set('accountName', accountName);
    url.searchParams.set('ids', orderId);
    url.searchParams.set('operation', operation);

    const putHeaders = {
      ...config.headers,
      accept: 'application/json',
      origin: config.origin,
      referer: `${config.origin}/home/orders`,
    };
    const response = await fetch(url, {
      method: 'PUT',
      headers: putHeaders,
    });
    const text = await response.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text.slice(0, 400); }
    if (!response.ok) {
      let msg = '';
      if (data && typeof data === 'object') {
        const cand = data.message ?? data.error ?? data.detail ?? data.errors ?? data;
        msg = typeof cand === 'string' ? cand : JSON.stringify(cand);
      } else if (typeof data === 'string' && data.trim()) {
        msg = data.trim();
      }
      if (!msg) msg = `Sapo trả lỗi HTTP ${response.status}.`;
      else msg = `HTTP ${response.status}: ${msg.slice(0, 260)}`;
      return json({ ok: false, status: response.status, error: msg, data }, response.status >= 400 && response.status < 600 ? response.status : 502);
    }
    // 200 nhưng không phải JSON (trang đăng nhập...) thì không được báo thành công
    if (typeof data === 'string' && data.trim().startsWith('<')) {
      return json({ ok: false, error: 'Sapo trả trang HTML thay vì kết quả; kiểm tra lại token trên PC TV.' }, 502);
    }
    cancelOrdersCache = { expires: 0, payload: null };
    return json({ ok: true, orderId, operation, data });
  } catch (err) {
    return json({ ok: false, error: String(err?.message || err || 'Không gửi được phản hồi lên Sapo.') }, 502);
  }
}

async function fetchLateOrders(request, env) {
  const url = new URL(request.url);
  const rawDays = Number.parseInt(url.searchParams.get('days') || '3', 10);
  const minDays = Number.isFinite(rawDays) ? Math.max(1, Math.min(30, rawDays)) : 3;
  const forceRefresh = url.searchParams.get('refresh') === '1';
  const cacheKey = `hot:${minDays}`;
  const now = Date.now();
  if (!forceRefresh && lateOrdersCache.key === cacheKey && lateOrdersCache.expires > now && lateOrdersCache.payload) {
    return json({ ...lateOrdersCache.payload, cached: true });
  }

  let auth;
  try {
    auth = await getSapoConfig(env);
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Chưa cấu hình xác thực Sapo.' }, 503);
  }

  const todayVnIdx = getVnDayIndex(now);
  const cutoffVnIdx = todayVnIdx - minDays;
  const cutoffDate = formatVnDateFromDayIndex(cutoffVnIdx);
  const lateMap = new Map();
  let totalChecked = 0;
  let pagesChecked = 0;
  const MAX_PAGES = 10;

  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const payload = await fetchOrdersPage(auth, env, page, 'hot', request.signal);
      const rawOrders = Array.isArray(payload?.orders) ? payload.orders : [];
      pagesChecked++;
      totalChecked += rawOrders.length;
      for (const raw of rawOrders) {
        const order = mapOrder(raw);
        if (!order || !order.createdTs) continue;
        const orderVnIdx = getVnDayIndex(order.createdTs);
        if (orderVnIdx <= cutoffVnIdx) {
          const key = String(order.id || order.code || '');
          if (!key || lateMap.has(key)) continue;
          const daysLate = todayVnIdx - orderVnIdx;
          lateMap.set(key, { ...order, daysLate });
        }
      }
      if (rawOrders.length < 100 || (payload?.total > 0 && totalChecked >= payload.total)) break;
    }
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Không tải được danh sách đơn trễ từ Sapo.' }, 502);
  }

  const orders = Array.from(lateMap.values()).sort((a, b) => (a.createdTs || 0) - (b.createdTs || 0));
  const result = {
    ok: true,
    orders,
    lateCount: orders.length,
    totalChecked,
    pagesChecked,
    minDays,
    cutoffDate,
    checkedAt: new Date(now).toISOString(),
    cached: false
  };
  lateOrdersCache = { key: cacheKey, expires: now + LATE_ORDERS_CACHE_TTL_MS, payload: result };
  return json(result);
}

async function fetchOrdersPage(config, env, page, scope = 'hot', requestSignal = null, serverQuery = '') {
  const url = new URL('/v2/orders', config.origin);
  const params = {
    channelType: config.query?.channelType || env.SAPO_CHANNEL_TYPE,
    connectionIds: config.query?.connectionIds || env.SAPO_CONNECTION_IDS,
    sortBy: config.query?.sortBy || env.SAPO_SORT_BY || 'ISSUED_AT',
    orderBy: config.query?.orderBy || env.SAPO_ORDER_BY || 'desc',
    channelOrderStatus: scope === 'all' ? '' : (scope === 'cancel' ? 'IN_CANCEL' : (config.query?.channelOrderStatus || env.SAPO_CHANNEL_ORDER_STATUS || 'READY_TO_SHIP,RETRY_SHIP'))
  };
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && String(value).trim() !== '') url.searchParams.set(key, String(value));
  if (serverQuery) url.searchParams.set('query', String(serverQuery).trim());
  url.searchParams.set('page', String(page));
  url.searchParams.set('limit', '100');

  let response;
  let lastStatus = 0;
  for (let attempt = 0; attempt < SAPO_RETRY_ATTEMPTS; attempt++) {
    if (requestSignal?.aborted) throw new DOMException('Search request aborted', 'AbortError');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 18000);
    const forwardAbort = () => controller.abort();
    requestSignal?.addEventListener('abort', forwardAbort, { once: true });
    try {
      response = await fetch(url, { headers: config.headers, signal: controller.signal });
    } catch (error) {
      if (requestSignal?.aborted) throw new DOMException('Search request aborted', 'AbortError');
      const timedOut = controller.signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
      if (timedOut && attempt + 1 < SAPO_RETRY_ATTEMPTS) {
        await waitUnlessAborted(200 * (attempt + 1), requestSignal);
        continue;
      }
      if (timedOut) throw new Error('Sapo phản hồi quá chậm sau 3 lần thử. Hãy thử lại.');
      throw new Error('Không kết nối được Sapo API. Kiểm tra mạng hoặc cấu hình xác thực.');
    } finally {
      clearTimeout(timeout);
      requestSignal?.removeEventListener('abort', forwardAbort);
    }
    lastStatus = response.status;
    if (response.ok) break;
    if (response.status === 401 || response.status === 403) {
      throw new Error('Phiên Sapo hết hạn hoặc bị từ chối (401/403). Hãy kiểm tra bot.mjs trên PC TV để tự đồng bộ token mới.');
    }
    const retryable = response.status === 429 || [500, 502, 503, 504].includes(response.status);
    if (!retryable || attempt + 1 >= SAPO_RETRY_ATTEMPTS) {
      const detail = response.status === 429 ? 'Sapo đang giới hạn yêu cầu (429). Hãy chờ một chút rồi thử lại.' :
        response.status === 503 ? 'Sapo đang tạm quá tải (503). Hệ thống đã thử lại 3 lần nhưng chưa thành công.' :
        `Sapo API tạm thời gặp lỗi HTTP ${response.status}.`;
      throw new Error(detail);
    }
    try { await response.body?.cancel(); } catch (_) {}
    const retryAfter = Number(response.headers.get('retry-after'));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(2500, retryAfter * 1000)
      : 250 * (2 ** attempt);
    await waitUnlessAborted(delay, requestSignal);
  }
  if (!response || !response.ok) throw new Error(`Sapo API tạm thời không khả dụng (${lastStatus || 'network'}).`);
  const body = await response.text();
  if (!body.trim()) throw new Error('Sapo trả về nội dung rỗng. Kiểm tra token và phản hồi API.');
  let data;
  try { data = JSON.parse(body); } catch { throw new Error('Sapo trả dữ liệu không phải JSON hợp lệ. Kiểm tra token hoặc phản hồi API.'); }
  const orders = Array.isArray(data.orders) ? data.orders : Array.isArray(data.data?.orders) ? data.data.orders : Array.isArray(data.results) ? data.results : [];
  const rawTotal = data.metadata?.total ?? data.meta?.total ?? data.total;
  const total = Number(rawTotal) || 0;
  return { orders, indexed: orders.map(indexRawOrder), total };
}

function pageCacheKey(config, env, page, scope) {
  const connectionKey = String(config.query?.connectionIds || env.SAPO_CONNECTION_IDS || '');
  return `${scope}:${connectionKey}:${config.query?.channelType || env.SAPO_CHANNEL_TYPE || ''}:${config.query?.sortBy || env.SAPO_SORT_BY || 'ISSUED_AT'}:${config.query?.orderBy || env.SAPO_ORDER_BY || 'desc'}:${config.headers?.['X-Market-Account-Id'] || env.SAPO_MARKET_ACCOUNT_ID || ''}:${page}`;
}

function getCachedOrdersPage(config, env, page, scope) {
  const cached = orderPageCache.get(pageCacheKey(config, env, page, scope));
  if (cached && cached.expires > Date.now()) return cached.value;
  return null;
}

async function fetchCachedOrdersPage(config, env, page, scope, requestSignal = null) {
  const key = pageCacheKey(config, env, page, scope);
  const now = Date.now();
  const cached = orderPageCache.get(key);
  if (cached && cached.expires > now) return { ...cached.value, fromCache: true };
  const value = await fetchOrdersPage(config, env, page, scope, requestSignal);
  orderPageCache.set(key, { expires: Date.now() + ORDER_PAGE_CACHE_MS, value });
  if (orderPageCache.size > 120) {
    for (const [cacheKey, entry] of orderPageCache) {
      if (entry.expires <= Date.now()) orderPageCache.delete(cacheKey);
    }
    while (orderPageCache.size > 120) orderPageCache.delete(orderPageCache.keys().next().value);
  }
  return { ...value, fromCache: false };
}

async function configHealth(env) {
  const synced = await readSyncedAuth(env);
  const config = await getSapoConfig(env).catch(() => null);
  const hasStaticAuthorization = Boolean(String(env.SAPO_AUTHORIZATION || '').trim());
  const hasStaticMarketToken = Boolean(String(env.SAPO_MARKET_TOKEN || '').trim());
  const hasSyncedAuthorization = Boolean(String(synced?.authorization || '').trim());
  const hasSyncedMarketToken = Boolean(String(synced?.xMarketToken || '').trim());
  const capturedAt = Number(synced?.capturedAt || 0);
  return {
    ok: true,
    workerVersion: WORKER_VERSION,
    auth: {
      authorizationConfigured: Boolean(config?.headers?.Authorization),
      marketTokenConfigured: Boolean(config?.headers?.['X-Market-Token']),
      hasAnyCredential: Boolean(config),
      accountIdConfigured: Boolean(config?.headers?.['X-Market-Account-Id'] || env.SAPO_MARKET_ACCOUNT_ID),
      source: config?.source || (hasSyncedAuthorization || hasSyncedMarketToken ? 'expired-or-invalid' : 'missing'),
      syncedCredentialAvailable: hasSyncedAuthorization || hasSyncedMarketToken,
      capturedAt: capturedAt ? new Date(capturedAt).toISOString() : null,
      staticSecretConfigured: hasStaticAuthorization || hasStaticMarketToken
    },
    sync: {
      endpointReady: Boolean(String(env.SAPO_SYNC_SECRET || '').trim()),
      kvBindingReady: Boolean(env.SAPO_AUTH_KV)
    },
    printing: {
      brokerConfigured: Boolean(env.PRINT_BROKER),
      agentTokenConfigured: Boolean(String(env.PRINT_AGENT_TOKEN || '').trim()),
      webPinConfigured: Boolean(String(env.PRINT_WEB_PIN || '').trim()),
      sapoBridgeConfigured: Boolean(String(env.SAPO_BRIDGE_TOKEN || '').trim())
    },
    query: {
      originConfigured: Boolean(String(env.SAPO_ORIGIN || '').trim()),
      connectionIdsConfigured: Boolean(String(env.SAPO_CONNECTION_IDS || '').trim()),
      statusFilterConfigured: Boolean(String(env.SAPO_CHANNEL_ORDER_STATUS || '').trim()),
      maxPages: Math.max(1, Math.min(MAX_PAGES_HARD_LIMIT, Number(env.MAX_PAGES || MAX_PAGES_DEFAULT)))
    },
    note: 'Chỉ hiển thị trạng thái, không trả về giá trị token hoặc khóa đồng bộ.'
  };
}

function constantTimeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || !right || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

async function syncSapoAuth(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  if (!env.SAPO_AUTH_KV) {
    return json({ ok: false, error: 'Worker chưa được gắn KV namespace SAPO_AUTH_KV. Hãy thêm KV binding rồi deploy lại.' }, 503);
  }
  const expectedKey = String(env.SAPO_SYNC_SECRET || '');
  const suppliedKey = String(request.headers.get('X-Sapo-Sync-Key') || '');
  if (!expectedKey) return json({ ok: false, error: 'Worker chưa cấu hình Secret SAPO_SYNC_SECRET.' }, 503);
  if (!constantTimeEqual(suppliedKey, expectedKey)) return json({ ok: false, error: 'Khóa đồng bộ không đúng.' }, 401);

  const length = Number(request.headers.get('content-length') || 0);
  if (length > 20000) return json({ ok: false, error: 'Payload quá lớn.' }, 413);
  let payload;
  try { payload = await request.json(); }
  catch (_) { return json({ ok: false, error: 'JSON không hợp lệ.' }, 400); }

  const authorization = String(payload?.authorization || '').trim();
  const xMarketToken = String(payload?.xMarketToken || '').trim();
  const xMarketAccountId = String(payload?.xMarketAccountId || '').trim();
  if (!authorization && !xMarketToken) return json({ ok: false, error: 'Payload không có thông tin xác thực Sapo.' }, 400);
  if (authorization.length > 8192 || xMarketToken.length > 8192 || xMarketAccountId.length > 512) {
    return json({ ok: false, error: 'Trường xác thực vượt quá giới hạn cho phép.' }, 400);
  }
  const usableAuthorization = usableToken(authorization) ? authorization : '';
  const usableMarketToken = usableToken(xMarketToken) ? xMarketToken : '';
  if (!usableAuthorization && !usableMarketToken) {
    return json({ ok: false, error: 'Token đã hết hạn hoặc sắp hết hạn; hãy tải lại danh sách đơn Sapo để bắt token mới.' }, 400);
  }

  const record = {
    authorization: usableAuthorization,
    xMarketToken: usableMarketToken,
    xMarketAccountId,
    origin: 'https://market-place.sapoapps.vn',
    capturedAt: Number(payload?.capturedAt) > 0 ? Number(payload.capturedAt) : Date.now(),
    savedAt: Date.now(),
    source: 'bot-pc',
    connectionIds: String(payload?.connectionIds || '').slice(0, 4000),
    channelType: String(payload?.channelType || '').slice(0, 200),
    sortBy: String(payload?.sortBy || '').slice(0, 100),
    orderBy: String(payload?.orderBy || '').slice(0, 100)
  };
  try {
    await env.SAPO_AUTH_KV.put(AUTH_KV_KEY, JSON.stringify(record), { expirationTtl: AUTH_KV_TTL_SECONDS });
    cache.clear();
    orderPageCache.clear();
  } catch (_) {
    return json({ ok: false, error: 'Không thể lưu token vào Cloudflare KV. Kiểm tra quyền ghi của binding SAPO_AUTH_KV.' }, 500);
  }
  return json({
    ok: true,
    message: 'Đã đồng bộ thông tin xác thực và tham số kết nối Sapo.',
    capturedAt: new Date(record.capturedAt).toISOString(),
    storedAt: new Date(record.savedAt).toISOString(),
    recordTtlDays: 60
  });
}

function orderMatchesQuery(order, normalizedQuery) {
  const codes = [order.code, order.trackingCode].filter(Boolean);
  const codeMatch = codes.some(value => normalizeSearch(value).includes(normalizedQuery));
  if (codeMatch) return { matched: true, matchedBy: 'code' };
  const compactQuery = normalizedQuery.replace(/\s+/g, '');
  const skuMatch = Array.isArray(order.items) && order.items.some(item => {
    const normSku = normalizeSearch(item?.sku);
    return Boolean(normSku && (normSku === normalizedQuery || (compactQuery.length >= 2 && normSku.replace(/\s+/g, '') === compactQuery)));
  });
  if (skuMatch) return { matched: true, matchedBy: 'sku' };
  const addressMatch = Boolean(order.address && normalizeSearch(order.address).includes(normalizedQuery));
  return { matched: addressMatch, matchedBy: 'address' };
}
function orderHasExactCode(rawOrder, normalizedQuery) {
  return orderCodeCandidates(rawOrder).some(value => normalizeSearch(value) === normalizedQuery);
}
const HOT_CHANNEL_CARRIERS = new Set([
  'spx instant', 'green sm', 'grabexpress', 'grab', 'ahamove', 'lalamove', 'be', 'hỏa tốc', 'hoa toc'
]);

function carrierMatchesSelection(rawCarrier, selectedSet, orderMeta = null) {
  if (!selectedSet || selectedSet.size === 0) return true;
  const text = String(rawCarrier || '').trim();
  const lower = text.toLowerCase();

  // Exact direct match
  if (selectedSet.has(lower)) return true;

  // Grab matches both Grab and GrabExpress
  if (selectedSet.has('grab') && (lower === 'grab' || lower === 'grabexpress')) return true;

  // SPX cồng kềnh matches SPX cồng kềnh or Hàng cồng kềnh
  if (selectedSet.has('spx cồng kềnh') && (lower === 'spx cồng kềnh' || lower === 'hàng cồng kềnh')) return true;

  // Hỏa tốc aggregates all express channels
  if (selectedSet.has('hỏa tốc')) {
    if (HOT_CHANNEL_CARRIERS.has(lower)) return true;
    if (orderMeta && orderMeta.carrierSource && orderMeta.carrier === 'Ahamove') return true;
  }

  // Option B: Ahamove filter only returns orders confirmed as Ahamove

  if (!text || lower === 'chưa xác định' || lower === 'chờ đvvc') {
    return selectedSet.has('chờ đvvc');
  }
  return false;
}

function normalizeTrackingKey(code) {
  return String(code || '').trim().toUpperCase();
}

async function lookupCarrierOverrides(env, orders) {
  if (!env.NHAP_STORE || !Array.isArray(orders) || !orders.length) return orders;
  const candidates = orders.filter(o => String(o.carrier || '').trim().toUpperCase() === 'GHN' && o.trackingCode);
  if (!candidates.length) return orders;
  try {
    const store = nhapGetStore(env);
    const items = candidates.map(o => ({
      trackingCode: normalizeTrackingKey(o.trackingCode),
      orderId: String(o.id || ''),
      orderCode: String(o.code || '')
    }));
    const res = await store.fetch('https://nhaphang-store/carrier-lookup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items })
    });
    if (!res.ok) return orders;
    const data = await res.json().catch(() => ({}));
    const map = data && data.results && typeof data.results === 'object' ? data.results : {};
    for (const o of orders) {
      if (String(o.carrier || '').trim().toUpperCase() !== 'GHN' || !o.trackingCode) continue;
      const tk = normalizeTrackingKey(o.trackingCode);
      const rec = map[tk];
      if (!rec) continue;
      if (rec.carrier && (rec.source === 'manual' || rec.status === 'done')) {
        o.carrier = rec.carrier;
        o.carrierSource = rec.source || 'pdf';
        o.carrierScanStatus = 'done';
      } else {
        o.carrierScanStatus = rec.status || 'pending';
      }
    }
  } catch (_) {}
  return orders;
}

async function searchOrders(request, env) {
  const startedAt = Date.now();
  const url = new URL(request.url);
  const query = String(url.searchParams.get('q') || url.searchParams.get('last4') || '').normalize('NFC').trim();
  const normalizedQuery = normalizeSearch(query);
  const carriersRaw = String(url.searchParams.get('carriers') || '').trim();
  const selectedCarriers = [...new Set(carriersRaw.split(',').map(s => s.trim()).filter(Boolean))];
  const selectedCarrierSet = new Set(selectedCarriers.map(s => s.toLowerCase()));
  const hasCarriers = selectedCarrierSet.size > 0;
  const carriersKey = hasCarriers ? [...selectedCarrierSet].sort().join(',') : '';
  if (!hasCarriers && normalizedQuery.length < 2) return json({ error: 'Nhập ít nhất 2 ký tự của mã đơn, mã vận đơn, SKU hoặc địa chỉ giao hàng.', code: 'QUERY_TOO_SHORT' }, 400);
  if (query.length > 100) return json({ error: 'Từ khóa quá dài.', code: 'QUERY_TOO_LONG' }, 400);
  const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'hot';
  const maxPages = Math.max(1, Math.min(MAX_PAGES_HARD_LIMIT, Number(env.MAX_PAGES || MAX_PAGES_DEFAULT)));
  const startPage = Math.max(1, Math.min(maxPages, Number(url.searchParams.get('startPage') || 1)));
  const batchSize = Math.max(1, Math.min(SEARCH_PAGE_CONCURRENCY, Number(url.searchParams.get('batchSize') || SEARCH_PAGE_CONCURRENCY)));
  const exactIdentifier = normalizedQuery.length >= 2 && /^[a-z0-9]{8,}$/.test(normalizedQuery.replace(/\s/g, ''));
  const cacheKey = hasCarriers ? `${scope}:${normalizedQuery}|c:${carriersKey}` : `${scope}:${normalizedQuery}`;
  const now = Date.now();
  if (startPage === 1) {
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now) {
      return json({
        ...cached.data,
        cached: true,
        searchMode: 'result-cache',
        upstreamCalls: 0,
        elapsedMs: Date.now() - startedAt,
        hasMore: false,
        nextPage: null,
        complete: true
      });
    }
  }

  try {
    let config;
    try { config = await getSapoConfig(env); }
    catch (authError) {
      return json({
        error: authError?.message || 'Chưa có token Sapo hợp lệ.',
        code: 'SAPO_AUTH_REQUIRED',
        hint: '/api/health/config'
      }, 503);
    }

    const connectionIdsStr = String(config.query?.connectionIds || env.SAPO_CONNECTION_IDS || '');
    const shopsCount = connectionIdsStr.split(',').map(s => s.trim()).filter(Boolean).length;
    let upstreamCalls = 0;
    let cacheHits = 0;

    // Fast path 1: Try server-side Sapo query for code-like queries on startPage=1
    // Only returns early if Sapo actually filtered results (verified client-side); otherwise falls back seamlessly.
    if (startPage === 1 && normalizedQuery.length >= 2 && looksLikeServerQueryableCode(normalizedQuery) && Date.now() >= serverQueryUnsupportedUntil) {
      try {
        upstreamCalls++;
        const serverRes = await fetchOrdersPage(config, env, 1, scope, request.signal, query);
        const serverMatches = [];
        let serverExactFound = false;
        for (const entry of serverRes.indexed) {
          const m = matchIndexedOrder(entry, normalizedQuery);
          if (m.matched) {
            const mapped = mapOrder(entry.raw);
            if (m.exact) serverExactFound = true;
            serverMatches.push({ ...mapped, matchedBy: m.matchedBy });
          }
        }
        const verifiedFiltered =
          serverExactFound ||
          (serverMatches.length > 0 && (serverRes.orders.length < 100 || (serverRes.total > 0 && serverRes.total <= serverRes.orders.length)));
        if (verifiedFiltered) {
          await lookupCarrierOverrides(env, serverMatches);
          const finalServer = hasCarriers
            ? serverMatches.filter(o => carrierMatchesSelection(o.carrier, selectedCarrierSet, o))
            : serverMatches;
          finalServer.sort((a, b) => b.createdTs - a.createdTs);
          const data = {
            query,
            scope,
            carriers: selectedCarriers,
            count: finalServer.length,
            orders: finalServer,
            scanned: serverRes.orders.length,
            scannedPages: 1,
            shopsCount,
            upstreamCalls,
            cacheHits: 0,
            searchMode: 'server-query',
            partial: false,
            partialReason: '',
            failedPage: null,
            complete: true,
            hasMore: false,
            nextPage: null,
            totalOrders: serverRes.total || serverMatches.length,
            checkedAt: new Date().toISOString(),
            elapsedMs: Date.now() - startedAt
          };
          const cacheSeconds = Math.max(0, Number(env.CACHE_SECONDS ?? CACHE_SECONDS_DEFAULT));
          if (cacheSeconds > 0) cache.set(cacheKey, { expires: now + cacheSeconds * 1000, data });
          return json(data);
        }
      } catch (err) {
        if (request.signal?.aborted || err?.name === 'AbortError') throw err;
        if (/HTTP 400|HTTP 422/i.test(String(err?.message || ''))) {
          serverQueryUnsupportedUntil = Date.now() + 5 * 60 * 1000;
        }
      }
    }

    const matchedOrders = [];
    let scanned = 0;
    let scannedPages = 0;
    let lastScannedPage = startPage - 1;
    let firstTotal = 0;
    let reachedEnd = false;
    let exactFound = false;
    let failedPage = null;

    const processPageResult = (page, result) => {
      scannedPages++;
      lastScannedPage = page;
      scanned += result.orders.length;
      if (!firstTotal && result.total > 0) firstTotal = result.total;
      for (const entry of result.indexed) {
        if (normalizedQuery.length >= 2) {
          const m = matchIndexedOrder(entry, normalizedQuery);
          if (!m.matched) continue;
          const mapped = mapOrder(entry.raw);
          if (exactIdentifier && m.exact) exactFound = true;
          matchedOrders.push({ ...mapped, matchedBy: m.matchedBy });
        } else if (hasCarriers) {
          const mapped = mapOrder(entry.raw);
          matchedOrders.push({ ...mapped, matchedBy: ['carrier'] });
        }
      }
      if (result.orders.length === 0 || result.orders.length < 100 || (firstTotal > 0 && page * 100 >= firstTotal)) {
        reachedEnd = true;
      }
    };

    // Fast path 2: Sweep ALL consecutively cached pages from startPage in memory (< 2ms for 4,500 orders)
    let cursorPage = startPage;
    while (cursorPage <= maxPages && !reachedEnd && !exactFound) {
      const cachedPage = getCachedOrdersPage(config, env, cursorPage, scope);
      if (!cachedPage) break;
      cacheHits++;
      processPageResult(cursorPage, cachedPage);
      cursorPage++;
    }

    // Fetch uncached pages if needed (bounded concurrency = batchSize <= 3)
    if (!reachedEnd && !exactFound && cursorPage <= maxPages) {
      const targetPages = firstTotal > 0 ? Math.min(maxPages, Math.ceil(firstTotal / 100)) : maxPages;
      if (cursorPage <= targetPages) {
        if (scannedPages === 0) {
          // First page not cached: fetch cursorPage first so we learn total before fanning out
          const first = await fetchCachedOrdersPage(config, env, cursorPage, scope, request.signal);
          if (first.fromCache) cacheHits++; else upstreamCalls++;
          processPageResult(cursorPage, first);
          cursorPage++;
        }
        const remainingBudget = Math.max(0, batchSize - (scannedPages === 1 && cacheHits === 0 ? 1 : 0));
        const newTargetPages = firstTotal > 0 ? Math.min(maxPages, Math.ceil(firstTotal / 100)) : maxPages;
        if (!reachedEnd && !exactFound && remainingBudget > 0 && cursorPage <= newTargetPages) {
          const toPage = Math.min(newTargetPages, cursorPage + remainingBudget - 1);
          const pageNumbers = Array.from({ length: toPage - cursorPage + 1 }, (_, i) => cursorPage + i);
          const batch = await Promise.allSettled(pageNumbers.map(page => fetchCachedOrdersPage(config, env, page, scope, request.signal)));
          for (let i = 0; i < batch.length; i++) {
            const page = pageNumbers[i];
            const settled = batch[i];
            if (settled.status === 'rejected') {
              if (request.signal?.aborted || settled.reason?.name === 'AbortError') throw settled.reason;
              failedPage = page;
              break;
            }
            const result = settled.value;
            if (result.fromCache) cacheHits++; else upstreamCalls++;
            processPageResult(page, result);
            if (reachedEnd || exactFound) break;
          }
        }
      }
    }

    await lookupCarrierOverrides(env, matchedOrders);
    const filteredOrders = hasCarriers
      ? matchedOrders.filter(o => carrierMatchesSelection(o.carrier, selectedCarrierSet, o))
      : matchedOrders;
    filteredOrders.sort((a, b) => b.createdTs - a.createdTs);
    const definitiveExact = exactIdentifier && exactFound;
    const hitLimit = !reachedEnd && !definitiveExact && lastScannedPage >= maxPages;
    const nextPage = !failedPage && !reachedEnd && !definitiveExact && lastScannedPage < maxPages ? lastScannedPage + 1 : null;
    const searchMode = upstreamCalls === 0 ? 'cache-sweep' : (cacheHits > 0 ? 'hybrid-cache' : 'paginated');
    const data = {
      query,
      scope,
      carriers: selectedCarriers,
      count: filteredOrders.length,
      orders: filteredOrders,
      scanned,
      scannedPages,
      shopsCount,
      upstreamCalls,
      cacheHits,
      searchMode,
      partial: hitLimit || Boolean(failedPage),
      partialReason: failedPage ? 'Sapo tạm thời lỗi khi tải trang lịch sử. Kết quả bên trên vẫn giữ các đơn đã tìm thấy; hãy tìm lại sau ít phút để bổ sung.' : (hitLimit ? 'Đã chạm giới hạn lịch sử có thể quét.' : ''),
      failedPage,
      complete: !nextPage,
      hasMore: Boolean(nextPage),
      nextPage,
      totalOrders: firstTotal || null,
      checkedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt
    };
    const cacheSeconds = Math.max(0, Number(env.CACHE_SECONDS ?? CACHE_SECONDS_DEFAULT));
    if (startPage === 1 && !nextPage && !failedPage && cacheSeconds > 0) {
      cache.set(cacheKey, { expires: now + cacheSeconds * 1000, data });
    }
    if (cache.size > 150) {
      for (const [key, value] of cache) if (value.expires <= now) cache.delete(key);
      while (cache.size > 150) cache.delete(cache.keys().next().value);
    }
    return json(data);
  } catch (error) {
    if (request.signal?.aborted || error?.name === 'AbortError') return new Response(null, { status: 499 });
    return json({
      error: error && error.message ? error.message : 'Không thể kết nối Sapo.',
      code: 'SAPO_SEARCH_FAILED',
      hint: '/api/health/config'
    }, 502);
  }
}

function validSapoPdfUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' &&
      url.hostname === 'social.dktcdn.net' &&
      url.pathname.startsWith('/shopee/') &&
      url.pathname.includes('/prints_orders/') &&
      url.pathname.toLowerCase().endsWith('.pdf') &&
      !url.username && !url.password;
  } catch (_) { return false; }
}

async function handleSapoPrintEvent(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  const expected = String(env.SAPO_BRIDGE_TOKEN || '');
  const supplied = String(request.headers.get('X-Sapo-Bridge-Key') || '');
  if (!expected) return json({ ok: false, error: 'Chưa cấu hình Secret SAPO_BRIDGE_TOKEN trên Cloudflare.' }, 503);
  if (!constantTimeEqual(supplied, expected)) return json({ ok: false, error: 'Bridge token không đúng.' }, 401);
  const text = await request.text();
  if (text.length > 50000) return json({ ok: false, error: 'Thông báo Sapo quá lớn.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ ok: false, error: 'Dữ liệu sự kiện không hợp lệ.' }, 400); }
  const event = body?.event || body;
  if (event?.type !== 'PRINT_ORDER' || event?.status !== 'SUCCESS' || !Array.isArray(event?.order_bills)) {
    return json({ ok: false, error: 'Không phải sự kiện PRINT_ORDER thành công.' }, 400);
  }
  const records = [];
  for (const bill of event.order_bills.slice(0, 100)) {
    const pdfUrl = String(bill?.data_to_print || '');
    const orderId = String(bill?.order_id || '').trim();
    const orderCode = String(bill?.sapo_order_code || bill?.channel_order_number || '').trim();
    if (!bill?.success || !orderId || !validSapoPdfUrl(pdfUrl)) continue;
    records.push({ orderId, orderCode, pdfUrl, tenantId: String(event.tenant_id || ''), channelType: Number(event.channel_type || 0), createdAt: Date.now() });
  }
  if (!records.length) return json({ ok: false, error: 'Sự kiện không có PDF Sapo hợp lệ.' }, 422);
  if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình.' }, 503);
  const id = env.PRINT_BROKER.idFromName('store-printer');
  const result = await env.PRINT_BROKER.get(id).fetch('https://print-broker/event', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records })
  });
  return result;
}

async function handleOriginalPrepareRequest(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu yêu cầu không hợp lệ.' }, 400); }
  const orderId = String(body?.order?.id || body?.orderId || '').trim();
  const orderCode = String(body?.order?.code || body?.orderCode || '').trim();
  if (!orderId && !orderCode) return json({ ok: false, error: 'Thiếu mã đơn hoặc ID đơn hàng.' }, 400);
  if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình.' }, 503);
  const id = env.PRINT_BROKER.idFromName('store-printer');
  return env.PRINT_BROKER.get(id).fetch('https://print-broker/prepare-original', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(String(body?.jobId || '').trim() ? { orderId, orderCode, jobId: String(body.jobId).trim() } : { orderId, orderCode })
  });
}

function formatSkuLinesFromItems(items) {
  if (!Array.isArray(items)) return [];
  const lines = [];
  for (const item of items.slice(0, 30)) {
    const sku = String(item?.sku || '').replace(/\s+/g, ' ').trim();
    if (!sku) continue;
    const qty = Math.max(1, Number(item?.quantity) || 1);
    lines.push(`${sku} x${qty}`);
  }
  return lines;
}

async function handleOriginalPrintRequest(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu yêu cầu không hợp lệ.' }, 400); }
  const orderId = String(body?.order?.id || body?.orderId || '').trim();
  const orderCode = String(body?.order?.code || body?.orderCode || '').trim();
  if (!orderId && !orderCode) return json({ ok: false, error: 'Thiếu mã đơn hoặc ID đơn hàng.' }, 400);
  if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình.' }, 503);
  const skuLines = Array.isArray(body?.skuLines)
    ? body.skuLines.map(s => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 30)
    : formatSkuLinesFromItems(body?.order?.items || body?.items);
  const payload = { orderId, orderCode };
  if (String(body?.jobId || '').trim()) payload.jobId = String(body.jobId).trim();
  if (skuLines.length) payload.skuLines = skuLines;
  const id = env.PRINT_BROKER.idFromName('store-printer');
  return env.PRINT_BROKER.get(id).fetch('https://print-broker/request-original', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

async function handleQrPrintRequest(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  const bodyText = await request.text();
  if (bodyText.length > 10 * 1024 * 1024) return json({ ok: false, error: 'Ảnh QR vượt giới hạn 7 MB.' }, 413);
  let payload;
  try { payload = JSON.parse(bodyText); } catch { return json({ ok: false, error: 'Dữ liệu in QR không hợp lệ.' }, 400); }
  const imageBase64 = String(payload?.imageBase64 || '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(imageBase64) || imageBase64.length < 100 || imageBase64.length > 9 * 1024 * 1024) {
    return json({ ok: false, error: 'Ảnh QR không hợp lệ hoặc quá lớn.' }, 400);
  }
  try {
    const pngHeader = atob(imageBase64.slice(0, 16));
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (signature.some((byte, index) => pngHeader.charCodeAt(index) !== byte)) {
      return json({ ok: false, error: 'Dữ liệu gửi đến không phải ảnh PNG.' }, 400);
    }
  } catch {
    return json({ ok: false, error: 'Ảnh QR không hợp lệ.' }, 400);
  }
  const copies = Math.max(1, Math.min(20, Number(payload.copies) || 1));
  if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình.' }, 503);
  const id = env.PRINT_BROKER.idFromName('store-printer');
  return env.PRINT_BROKER.get(id).fetch('https://print-broker/dispatch-qr', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(String(payload?.jobId || '').trim() ? { imageBase64, copies, jobName: String(payload?.jobName || 'QR đơn hàng A6').slice(0, 80), jobId: String(payload.jobId).trim() } : { imageBase64, copies, jobName: String(payload?.jobName || 'QR đơn hàng A6').slice(0, 80) })
  });
}

async function handlePrintRequest(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  const bodyText = await request.text();
  if (bodyText.length > 30000) return json({ ok: false, error: 'Dữ liệu bill quá lớn.' }, 413);
  let payload;
  try { payload = JSON.parse(bodyText); } catch { return json({ ok: false, error: 'Dữ liệu bill không hợp lệ.' }, 400); }
  const order = payload?.order;
  if (!order || typeof order !== 'object' || !String(order.code || '').trim()) {
    return json({ ok: false, error: 'Thiếu thông tin đơn hàng để in.' }, 400);
  }
  if (!Array.isArray(order.items) || order.items.length > 200) return json({ ok: false, error: 'Danh sách sản phẩm không hợp lệ.' }, 400);
  if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình trên Cloudflare.' }, 503);
  const id = env.PRINT_BROKER.idFromName('store-printer');
  const stub = env.PRINT_BROKER.get(id);
  return stub.fetch('https://print-broker/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(String(payload?.jobId || '').trim() ? { order, jobId: String(payload.jobId).trim() } : { order })
  });
}

async function printAgentStatus(env) {
  const zaloConnected = Boolean(
    String(env.ZALO_BOT_TOKEN || '').trim() &&
    String(env.GEMINI_API_KEY || '').trim()
  );
  if (!env.PRINT_BROKER) return json({ ok: true, connected: false, zaloConnected, error: 'Print Broker chưa được cấu hình.' });
  const id = env.PRINT_BROKER.idFromName('store-printer');
  const res = await env.PRINT_BROKER.get(id).fetch('https://print-broker/status');
  const data = await res.json().catch(() => ({ ok: true, connected: false }));
  return json({ ...data, zaloConnected }, res.status);
}

async function handleAscamCheckRequest(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  if (!env.PRINT_BROKER) return json({ ok: false, offline: true }, 200);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'JSON không hợp lệ.' }, 400); }
  const rawItems = Array.isArray(body?.items) ? body.items.slice(0, 25) : [];
  const items = rawItems
    .map(item => ({
      key: String(item?.key || '').slice(0, 80),
      code: String(item?.code || '').trim().slice(0, 80),
      trackingCode: String(item?.trackingCode || '').trim().slice(0, 80)
    }))
    .filter(item => item.key && (item.code || item.trackingCode));
  if (!items.length) return json({ ok: true, results: {} });
  const id = env.PRINT_BROKER.idFromName('store-printer');
  const broker = env.PRINT_BROKER.get(id);
  const response = await broker.fetch('https://print-broker/ascam-check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items })
  });
  return new Response(response.body, { status: response.status, headers: response.headers });
}

export class PrintBroker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.pending = new Map();
    this.inFlightTriggers = new Map();
    this.pendingAscam = new Map();
    this.prefetchedPdfBytes = new Map();
    this.completedJobs = new Map();
    this.inFlightJobs = new Set();
    this.idleWaiters = [];
    this.busy = false;
  }

  setBusy(value) {
    this.busy = Boolean(value);
    if (!this.busy && this.idleWaiters.length) {
      const next = this.idleWaiters.shift();
      next();
    }
  }

  waitForPrinterIdle(maxWaitMs = 4000) {
    if (!this.busy) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const onIdle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.idleWaiters.indexOf(onIdle);
        if (idx >= 0) this.idleWaiters.splice(idx, 1);
        resolve(false);
      }, maxWaitMs);
      this.idleWaiters.push(onIdle);
    });
  }

  pruneCompletedJobs() {
    const now = Date.now();
    for (const [k, v] of this.completedJobs) {
      if (v.expires <= now) this.completedJobs.delete(k);
    }
    while (this.completedJobs.size > 100) {
      this.completedJobs.delete(this.completedJobs.keys().next().value);
    }
  }

  getCachedPdf(orderId, orderCode) {
    const now = Date.now();
    const byId = orderId ? this.prefetchedPdfBytes.get(`id:${orderId}`) : null;
    if (byId && byId.expires > now && byId.bytes?.byteLength) return byId;
    const byCode = orderCode ? this.prefetchedPdfBytes.get(`code:${orderCode}`) : null;
    if (byCode && byCode.expires > now && byCode.bytes?.byteLength) return byCode;
    return null;
  }

  setCachedPdf(record, bytes) {
    const entry = { record, bytes, expires: Date.now() + 5 * 60 * 1000 };
    if (record.orderId) this.prefetchedPdfBytes.set(`id:${record.orderId}`, entry);
    if (record.orderCode) this.prefetchedPdfBytes.set(`code:${record.orderCode}`, entry);
    const now = Date.now();
    if (this.prefetchedPdfBytes.size > 40) {
      for (const [k, v] of this.prefetchedPdfBytes) {
        if (v.expires <= now) this.prefetchedPdfBytes.delete(k);
      }
      while (this.prefetchedPdfBytes.size > 40) {
        this.prefetchedPdfBytes.delete(this.prefetchedPdfBytes.keys().next().value);
      }
    }
  }

  deleteCachedPdf(orderId, orderCode) {
    if (orderId) this.prefetchedPdfBytes.delete(`id:${orderId}`);
    if (orderCode) this.prefetchedPdfBytes.delete(`code:${orderCode}`);
  }

  findInFlightTrigger(orderId, orderCode) {
    for (const trigger of this.inFlightTriggers.values()) {
      if ((orderId && trigger.orderId === orderId) || (orderCode && trigger.orderCode && trigger.orderCode === orderCode)) {
        return trigger;
      }
    }
    return null;
  }

  cleanupTriggerIfOrphan(trigger) {
    if (!trigger) return;
    if (trigger.prepareWaiters.size === 0 && trigger.printWaiters.size === 0) {
      if (trigger.safetyTimer) clearTimeout(trigger.safetyTimer);
      this.inFlightTriggers.delete(trigger.triggerId);
    }
  }

  failTrigger(trigger, errorMessage) {
    if (!trigger) return;
    if (trigger.safetyTimer) clearTimeout(trigger.safetyTimer);
    this.inFlightTriggers.delete(trigger.triggerId);
    for (const waiter of [...trigger.prepareWaiters]) {
      clearTimeout(waiter.timer);
      trigger.prepareWaiters.delete(waiter);
      waiter.resolve({ ok: false, prepared: false, error: errorMessage });
    }
    for (const waiter of [...trigger.printWaiters]) {
      clearTimeout(waiter.timer);
      trigger.printWaiters.delete(waiter);
      waiter.resolve({ ok: false, stage: 'sapo-bridge', error: errorMessage });
    }
  }

  ensureSapoTrigger(orderId, orderCode, bridge) {
    const existing = this.findInFlightTrigger(orderId, orderCode);
    if (existing) {
      if (orderId && !existing.orderId) existing.orderId = orderId;
      if (orderCode && !existing.orderCode) existing.orderCode = orderCode;
      return { ok: true, trigger: existing, coalesced: true };
    }
    const triggerId = crypto.randomUUID();
    const trigger = {
      triggerId,
      orderId,
      orderCode,
      bridge,
      startedAt: Date.now(),
      prepareWaiters: new Set(),
      printWaiters: new Set(),
      safetyTimer: null
    };
    trigger.safetyTimer = setTimeout(() => {
      this.failTrigger(trigger, 'Sapo không trả PDF trong thời gian chờ. Kiểm tra bot.mjs trên PC TV và phiên đăng nhập Sapo.');
    }, 46000);
    this.inFlightTriggers.set(triggerId, trigger);
    try {
      bridge.send(JSON.stringify({ type: 'trigger-sapo-print', requestId: triggerId, orderId, orderCode }));
      return { ok: true, trigger, coalesced: false };
    } catch (_) {
      clearTimeout(trigger.safetyTimer);
      this.inFlightTriggers.delete(triggerId);
      return { ok: false, error: 'Không gửi được yêu cầu tới bot.mjs trên PC TV.' };
    }
  }

  getFreshAgent() {
    const sockets = this.state.getWebSockets().filter(s => (s.deserializeAttachment() || {}).role !== 'bridge');
    if (!sockets.length) return { socket: null, reason: 'missing', version: '' };
    const now = Date.now();
    let best = null;
    let bestLastSeen = -1;
    let staleCount = 0;
    for (const s of sockets) {
      const att = s.deserializeAttachment() || {};
      const lastSeen = Number(att.lastSeen || 0);
      const fresh = lastSeen > 0 && (now - lastSeen) < AGENT_FRESH_MS;
      if (fresh) {
        if (lastSeen >= bestLastSeen) {
          best = s;
          bestLastSeen = lastSeen;
        }
      } else {
        staleCount++;
        try { s.close(4002, 'Stale Print Agent connection'); } catch (_) {}
      }
    }
    if (!best) return { socket: null, reason: staleCount > 0 ? 'stale' : 'missing', version: '' };
    const att = best.deserializeAttachment() || {};
    return { socket: best, reason: 'ok', version: String(att.agentVersion || ''), lastSeen: bestLastSeen };
  }

  getFreshBridge() {
    const sockets = this.state.getWebSockets().filter(s => (s.deserializeAttachment() || {}).role === 'bridge');
    if (!sockets.length) return null;
    const now = Date.now();
    for (const s of sockets) {
      const att = s.deserializeAttachment() || {};
      const lastSeen = Number(att.lastSeen || 0);
      if (!lastSeen || (now - lastSeen) < AGENT_FRESH_MS) return s;
      try { s.close(4002, 'Stale Sapo Bridge connection'); } catch (_) {}
    }
    return null;
  }

  failPendingForSocket(socket) {
    for (const [reqId, entry] of [...this.pending.entries()]) {
      if (entry.socket !== socket) continue;
      const stage = entry.stage || 'dispatch';
      const afterSpool = stage === 'spooling';
      const payload = {
        ok: false,
        code: afterSpool ? 'AGENT_DISCONNECTED_AFTER_SPOOL' : 'AGENT_DISCONNECTED_BEFORE_SPOOL',
        stage,
        error: afterSpool
          ? 'Print Agent mất kết nối sau khi đã chuyển lệnh sang máy in. Không tự động gửi lại để tránh in trùng.'
          : 'Print Agent bị ngắt kết nối khi đang xử lý dữ liệu (chưa gửi tới máy in). Bạn có thể thử in lại.'
      };
      if (entry.complete) entry.complete(payload);
      else {
        clearTimeout(entry.timer);
        if (entry.ackTimer) clearTimeout(entry.ackTimer);
        this.pending.delete(reqId);
        entry.resolve(payload);
      }
    }
    for (const trigger of [...this.inFlightTriggers.values()]) {
      if (trigger.bridge === socket) {
        this.failTrigger(trigger, 'Kết nối tới bot.mjs bị ngắt trong lúc chờ PDF. Hãy thử lại.');
      }
    }
    for (const [reqId, entry] of [...this.pendingAscam.entries()]) {
      if (entry.socket !== socket) continue;
      clearTimeout(entry.timer);
      this.pendingAscam.delete(reqId);
      entry.resolve({ ok: false, offline: true });
    }
  }

  awaitAgentResponse(socket, requestId, { ackTimeoutMs, totalTimeoutMs, supportsAck, totalTimeoutError, sendFn }) {
    const dispatchStarted = Date.now();
    return new Promise(resolve => {
      const entry = {
        socket,
        resolve,
        acked: false,
        stage: 'dispatch',
        dispatchStarted,
        ackMs: null,
        ackTimer: null,
        timer: null
      };
      const cleanup = () => {
        if (entry.ackTimer) clearTimeout(entry.ackTimer);
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(requestId);
      };
      entry.complete = (result) => {
        cleanup();
        resolve({
          ...result,
          timings: {
            ...(result.timings || {}),
            brokerDispatchMs: Date.now() - dispatchStarted,
            agentAckMs: entry.ackMs
          }
        });
      };
      if (supportsAck && ackTimeoutMs > 0) {
        entry.ackTimer = setTimeout(() => {
          if (entry.acked) return;
          cleanup();
          try { socket.close(4003, 'Print Agent ACK timeout'); } catch (_) {}
          resolve({
            ok: false,
            code: 'AGENT_ACK_TIMEOUT',
            stage: 'dispatch',
            error: 'Print Agent không nhận được lệnh (kết nối WebSocket bị treo). Đã ngắt kết nối cũ để Agent tự nối lại; hãy thử lại sau vài giây.'
          });
        }, ackTimeoutMs);
      }
      entry.timer = setTimeout(() => {
        cleanup();
        resolve({
          ok: false,
          code: 'AGENT_RESULT_TIMEOUT',
          stage: entry.acked ? 'spooler' : 'dispatch',
          error: totalTimeoutError
        });
      }, totalTimeoutMs);
      this.pending.set(requestId, entry);
      try {
        sendFn();
      } catch (_) {
        cleanup();
        resolve({ ok: false, code: 'AGENT_SEND_FAILED', stage: 'dispatch', error: 'Kết nối với Print Agent bị gián đoạn.' });
      }
    });
  }

  async waitViaTrigger(orderId, orderCode, bridge, jobId, skuLines = []) {
    const started = this.ensureSapoTrigger(orderId, orderCode, bridge);
    if (!started.ok) {
      return { ok: false, stage: 'sapo-bridge', error: started.error };
    }
    const { trigger, coalesced } = started;
    const waitStarted = Date.now();
    const res = await new Promise(resolve => {
      const waiter = {
        requestId: crypto.randomUUID(),
        orderId,
        orderCode,
        jobId,
        skuLines,
        resolve,
        timer: null
      };
      waiter.timer = setTimeout(() => {
        trigger.printWaiters.delete(waiter);
        this.cleanupTriggerIfOrphan(trigger);
        resolve({ ok: false, stage: 'sapo-bridge', error: 'Sapo không trả PDF trong thời gian chờ. Kiểm tra bot.mjs trên PC TV và phiên đăng nhập Sapo.' });
      }, 45000);
      trigger.printWaiters.add(waiter);
    });
    if (res && typeof res === 'object') {
      res.timings = {
        ...(res.timings || {}),
        sapoWaitMs: Date.now() - waitStarted,
        coalescedTrigger: coalesced
      };
    }
    return res;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/connect')) {
      const expected = String(this.env.PRINT_AGENT_TOKEN || '');
      const supplied = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      if (!expected || !constantTimeEqual(supplied, expected)) return json({ ok: false, error: 'Agent token không đúng.' }, 401);
      if (request.headers.get('Upgrade') !== 'websocket') return json({ ok: false, error: 'Cần kết nối WebSocket.' }, 426);
      for (const existing of this.state.getWebSockets()) {
        const attachment = existing.deserializeAttachment() || {};
        if (attachment.role !== 'bridge') { try { existing.close(4001, 'Replaced by a new Print Agent connection.'); } catch (_) {} }
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ role: 'agent', connectedAt: Date.now(), lastSeen: Date.now() });
      server.send(JSON.stringify({ type: 'connected', message: 'Print Agent đã kết nối.' }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname.endsWith('/bridge-connect')) {
      const expected = String(this.env.SAPO_BRIDGE_TOKEN || '');
      const protocolHeader = String(request.headers.get('Sec-WebSocket-Protocol') || '');
      const suppliedProtocol = protocolHeader.split(',').map(v => v.trim()).find(v => v.startsWith('sapo-bridge.'));
      const supplied = suppliedProtocol ? suppliedProtocol.slice('sapo-bridge.'.length) : '';
      if (!expected || !constantTimeEqual(supplied, expected)) return json({ ok: false, error: 'Bridge token không đúng.' }, 401);
      if (request.headers.get('Upgrade') !== 'websocket') return json({ ok: false, error: 'Cần kết nối WebSocket.' }, 426);
      for (const existing of this.state.getWebSockets()) {
        const attachment = existing.deserializeAttachment() || {};
        if (attachment.role === 'bridge') { try { existing.close(4001, 'Bridge reconnected'); } catch (_) {} }
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ role: 'bridge', connectedAt: Date.now(), lastSeen: Date.now() });
      pair[1].send(JSON.stringify({ type: 'bridge-connected' }));
      return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': suppliedProtocol } });
    }

    if (url.pathname.endsWith('/status')) {
      const sockets = this.state.getWebSockets();
      const agents = sockets.filter(socket => (socket.deserializeAttachment() || {}).role !== 'bridge');
      const bridges = sockets.filter(socket => (socket.deserializeAttachment() || {}).role === 'bridge');
      const latest = agents.length ? (agents[0].deserializeAttachment() || {}) : {};
      const lastSeen = Number(latest.lastSeen || 0);
      const agentFresh = agents.length > 0 && lastSeen > 0 && Date.now() - lastSeen < 90000;
      return json({
        ok: true,
        connected: agentFresh,
        agents: agentFresh ? agents.length : 0,
        bridgeConnected: bridges.length > 0,
        lastSeen: lastSeen || null,
        agentVersion: String(latest.agentVersion || ''),
        agentFresh,
        ascamConnected: Boolean(agentFresh && latest.ascamConnected),
        busy: this.busy
      });
    }

    if (url.pathname.endsWith('/ascam-check') && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Yêu cầu không hợp lệ.' }, 400); }
      const items = Array.isArray(body?.items) ? body.items.slice(0, 25) : [];
      if (!items.length) return json({ ok: true, results: {} });
      const agent = this.getFreshAgent();
      if (!agent.socket) return json({ ok: false, offline: true });
      const requestId = crypto.randomUUID();
      const result = await new Promise(resolve => {
        const timer = setTimeout(() => {
          this.pendingAscam.delete(requestId);
          resolve({ ok: false, timeout: true });
        }, 3500);
        this.pendingAscam.set(requestId, { socket: agent.socket, timer, resolve });
        try {
          agent.socket.send(JSON.stringify({ type: 'ascam-check', requestId, items }));
        } catch (_) {
          clearTimeout(timer);
          this.pendingAscam.delete(requestId);
          resolve({ ok: false, offline: true });
        }
      });
      return json(result);
    }

    if (url.pathname.endsWith('/event') && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Sự kiện không hợp lệ.' }, 400); }
      const records = Array.isArray(body.records) ? body.records.slice(0, 100) : [];
      let saved = 0, dispatched = 0;
      for (const record of records) {
        if (!record?.orderId || !validSapoPdfUrl(record.pdfUrl)) continue;
        const safe = { orderId: String(record.orderId), orderCode: String(record.orderCode || ''), pdfUrl: String(record.pdfUrl), createdAt: Date.now() };
        await this.state.storage.put(`sapo-print-id:${safe.orderId}`, safe, { expirationTtl: 60 * 60 * 12 });
        if (safe.orderCode) await this.state.storage.put(`sapo-print-code:${safe.orderCode}`, safe, { expirationTtl: 60 * 60 * 12 });
        saved++;

        const matchingTriggers = [...this.inFlightTriggers.values()].filter(t =>
          (t.orderId && t.orderId === safe.orderId) ||
          (t.orderCode && safe.orderCode && t.orderCode === safe.orderCode)
        );
        const prepareWaiters = [];
        const printWaiters = [];
        for (const trigger of matchingTriggers) {
          if (trigger.safetyTimer) clearTimeout(trigger.safetyTimer);
          this.inFlightTriggers.delete(trigger.triggerId);
          for (const w of trigger.prepareWaiters) { clearTimeout(w.timer); prepareWaiters.push(w); }
          for (const w of trigger.printWaiters) { clearTimeout(w.timer); printWaiters.push(w); }
          trigger.prepareWaiters.clear();
          trigger.printWaiters.clear();
        }

        let prefetchError = null;
        if (prepareWaiters.length || printWaiters.length) {
          try {
            const bytes = await this.fetchPdfBytes(safe);
            this.setCachedPdf(safe, bytes);
          } catch (error) {
            prefetchError = error;
            console.warn('[PrintBroker] PDF prefetch failed:', String(error?.message || error).slice(0, 180));
          }
        }
        for (const waiter of prepareWaiters) {
          waiter.resolve(prefetchError
            ? { ok: false, prepared: false, error: 'Sapo đã trả sự kiện nhưng chưa tải được PDF vận đơn. Hãy thử in trực tiếp lại.' }
            : { ok: true, prepared: true, cached: false, message: 'PDF vận đơn đã tải sẵn.' });
        }
        for (const waiter of printWaiters) {
          let result;
          if (prefetchError) {
            result = { ok: false, stage: 'pdf-fetch', error: prefetchError?.message || 'Không tải được PDF vận đơn từ Sapo.' };
          } else {
            try {
              result = await this.dispatchPdfRecord(safe, waiter.requestId, waiter.jobId || '', waiter.skuLines || []);
            } catch (error) {
              result = { ok: false, stage: 'pdf-fetch', error: error?.message || 'Không tải được PDF vận đơn từ Sapo.' };
            }
          }
          waiter.resolve(result);
          if (result.ok) dispatched++;
        }
      }
      return json({ ok: true, saved, dispatched });
    }

    if (url.pathname.endsWith('/prepare-original') && request.method === 'POST') {
      const agentInfo = this.getFreshAgent();
      const bridge = this.getFreshBridge();
      if (!agentInfo.socket) {
        return json({ ok: false, error: agentInfo.reason === 'stale' ? 'Print Agent bị treo kết nối (quá hạn nhịp tim). Hãy kiểm tra Print Agent rồi thử lại.' : 'Máy tính in chưa kết nối. Hãy bật Windows và Print Agent.' }, 503);
      }
      if (!bridge) return json({ ok: false, error: 'Bot PC Sapo chưa kết nối. Hãy kiểm tra bot.mjs trên PC TV đã chạy và có skuBridgeToken đúng.' }, 503);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu yêu cầu không hợp lệ.' }, 400); }
      const orderId = String(body.orderId || '');
      const orderCode = String(body.orderCode || '');
      if (this.getCachedPdf(orderId, orderCode)) {
        return json({ ok: true, prepared: true, cached: true, message: 'PDF đã sẵn sàng trong bộ nhớ.' });
      }
      let record = orderId ? await this.state.storage.get(`sapo-print-id:${orderId}`) : null;
      if (!record && orderCode) record = await this.state.storage.get(`sapo-print-code:${orderCode}`);
      if (record && validSapoPdfUrl(record.pdfUrl)) {
        try {
          const bytes = await this.fetchPdfBytes(record);
          this.setCachedPdf(record, bytes);
          return json({ ok: true, prepared: true, cached: true, message: 'PDF đã tải sẵn.' });
        } catch (_) {
          // Stale or expired CDN link: clear storage so we can fetch a fresh PDF from Sapo.
          if (orderId) await this.state.storage.delete(`sapo-print-id:${orderId}`);
          if (record.orderCode) await this.state.storage.delete(`sapo-print-code:${record.orderCode}`);
        }
      }
      const started = this.ensureSapoTrigger(orderId, orderCode, bridge);
      if (!started.ok) return json({ ok: false, prepared: false, error: started.error }, 502);
      const { trigger } = started;
      const result = await new Promise(resolve => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimeout(() => {
          trigger.prepareWaiters.delete(waiter);
          this.cleanupTriggerIfOrphan(trigger);
          resolve({ ok: false, prepared: false, error: 'Sapo chưa tạo PDF kịp thời. Có thể tiếp tục bấm in để thử lại.' });
        }, 12000);
        trigger.prepareWaiters.add(waiter);
      });
      return json(result, result.ok ? 200 : 502);
    }

    if (url.pathname.endsWith('/request-original') && request.method === 'POST') {
      if (this.busy) {
        const idle = await this.waitForPrinterIdle(4000);
        if (!idle) return json({ ok: false, error: 'Đang có một lệnh in khác được xử lý. Vui lòng thử lại sau.' }, 409);
      }
      const agentInfo = this.getFreshAgent();
      const bridge = this.getFreshBridge();
      if (!agentInfo.socket) {
        return json({ ok: false, error: agentInfo.reason === 'stale' ? 'Print Agent bị treo kết nối (quá hạn nhịp tim). Hãy kiểm tra Print Agent trên máy tính cửa hàng rồi thử lại.' : 'Máy tính in chưa kết nối. Hãy bật Windows và Print Agent.' }, 503);
      }
      if (!bridge) return json({ ok: false, error: 'Bot PC Sapo chưa kết nối. Hãy kiểm tra bot.mjs trên PC TV đã chạy và có skuBridgeToken đúng.' }, 503);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu yêu cầu không hợp lệ.' }, 400); }
      const orderId = String(body.orderId || '');
      const orderCode = String(body.orderCode || '');
      const jobId = String(body.jobId || '').trim();
      const skuLines = Array.isArray(body.skuLines)
        ? body.skuLines.map(s => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 30)
        : [];
      this.pruneCompletedJobs();
      if (jobId && this.completedJobs.has(jobId)) {
        return json({ ...this.completedJobs.get(jobId).result, duplicatePrevented: true }, 200);
      }
      if (jobId && this.inFlightJobs.has(jobId)) {
        return json({ ok: false, error: 'Lệnh in này đang được xử lý. Không gửi lại để tránh in trùng.' }, 409);
      }
      if (jobId) this.inFlightJobs.add(jobId);
      try {
        // Fast path 1: RAM-first cached PDF bytes (0ms storage, 0ms Sapo, 0ms CDN)
        const ramHit = this.getCachedPdf(orderId, orderCode);
        let record = ramHit?.record || null;
        if (!record) {
          record = orderId ? await this.state.storage.get(`sapo-print-id:${orderId}`) : null;
          if (!record && orderCode) record = await this.state.storage.get(`sapo-print-code:${orderCode}`);
        }
        if (record && validSapoPdfUrl(record.pdfUrl)) {
          let result = await this.dispatchPdfRecord(record, crypto.randomUUID(), jobId, skuLines);
          // Self-healing: if a previously cached CDN PDF link expired (pdf-fetch stage), purge and fetch fresh from Sapo once.
          if (!result.ok && result.stage === 'pdf-fetch') {
            this.deleteCachedPdf(orderId, orderCode || record.orderCode);
            if (orderId) await this.state.storage.delete(`sapo-print-id:${orderId}`);
            if (record.orderCode) await this.state.storage.delete(`sapo-print-code:${record.orderCode}`);
            result = await this.waitViaTrigger(orderId, orderCode, bridge, jobId, skuLines);
          }
          if (result.ok && jobId) {
            this.completedJobs.set(jobId, { expires: Date.now() + COMPLETED_JOB_TTL_MS, result });
          }
          const errStatus = result.code === 'AGENT_ACK_TIMEOUT' || result.code === 'AGENT_OFFLINE' ? 503 : (result.code === 'AGENT_BUSY' ? 409 : 502);
          return json(result, result.ok ? 200 : errStatus);
        }

        // Fast path 2 / Single-Flight: Join in-flight prewarm trigger or fire 1 fresh Sapo trigger
        const result = await this.waitViaTrigger(orderId, orderCode, bridge, jobId, skuLines);
        if (result.ok && jobId) {
          this.completedJobs.set(jobId, { expires: Date.now() + COMPLETED_JOB_TTL_MS, result });
        }
        const errStatus = result.code === 'AGENT_ACK_TIMEOUT' || result.code === 'AGENT_OFFLINE' ? 503 : (result.code === 'AGENT_BUSY' ? 409 : 502);
        return json(result, result.ok ? 200 : errStatus);
      } finally {
        if (jobId) this.inFlightJobs.delete(jobId);
      }
    }

    if (url.pathname.endsWith('/dispatch-qr') && request.method === 'POST') {
      if (this.busy) {
        const idle = await this.waitForPrinterIdle(3000);
        if (!idle) return json({ ok: false, error: 'Đang có một lệnh in khác được xử lý. Vui lòng thử lại sau.' }, 409);
      }
      const agentInfo = this.getFreshAgent();
      if (!agentInfo.socket) {
        return json({ ok: false, error: agentInfo.reason === 'stale' ? 'Print Agent bị treo kết nối (quá hạn nhịp tim). Hãy kiểm tra Print Agent trên máy tính cửa hàng rồi thử lại.' : 'Máy tính in chưa kết nối. Hãy bật Windows và Print Agent rồi thử lại.' }, 503);
      }
      if (agentInfo.version && !semverAtLeast(agentInfo.version, 2, 3, 0)) {
        return json({ ok: false, error: 'Print Agent chưa hỗ trợ in QR. Cần cập nhật Agent lên phiên bản 2.3.0 trở lên rồi khởi động lại.' }, 426);
      }
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu QR không hợp lệ.' }, 400); }
      const imageBase64 = String(body.imageBase64 || '');
      if (!/^[A-Za-z0-9+/]+=*$/.test(imageBase64) || imageBase64.length < 100 || imageBase64.length > 9 * 1024 * 1024) {
        return json({ ok: false, error: 'Ảnh QR không hợp lệ.' }, 400);
      }
      const copies = Math.max(1, Math.min(20, Number(body.copies) || 1));
      const jobId = String(body.jobId || '').trim();
      this.pruneCompletedJobs();
      if (jobId && this.completedJobs.has(jobId)) {
        return json({ ...this.completedJobs.get(jobId).result, duplicatePrevented: true }, 200);
      }
      if (jobId && this.inFlightJobs.has(jobId)) {
        return json({ ok: false, error: 'Lệnh in QR này đang được xử lý. Không gửi lại để tránh in trùng.' }, 409);
      }
      const requestId = crypto.randomUUID();
      const socket = agentInfo.socket;
      const supportsAck = semverAtLeast(agentInfo.version, 2, 4, 0);
      this.setBusy(true);
      if (jobId) this.inFlightJobs.add(jobId);
      try {
        const result = await this.awaitAgentResponse(socket, requestId, {
          ackTimeoutMs: AGENT_ACK_TIMEOUT_MS,
          totalTimeoutMs: 25000,
          supportsAck,
          totalTimeoutError: 'Print Agent không phản hồi. Không tự động gửi lại để tránh in trùng.',
          sendFn: () => socket.send(JSON.stringify({
            type: 'print-qr',
            requestId,
            jobId: jobId || requestId,
            imageBase64,
            copies,
            jobName: String(body.jobName || 'QR đơn hàng A6')
          }))
        });
        if (result.ok && jobId) this.completedJobs.set(jobId, { expires: Date.now() + COMPLETED_JOB_TTL_MS, result });
        return json(result, result.ok ? 200 : (result.code === 'AGENT_ACK_TIMEOUT' ? 503 : 502));
      } finally {
        this.setBusy(false);
        if (jobId) this.inFlightJobs.delete(jobId);
      }
    }

    if (url.pathname.endsWith('/dispatch') && request.method === 'POST') {
      if (this.busy) {
        const idle = await this.waitForPrinterIdle(3000);
        if (!idle) return json({ ok: false, error: 'Đang có một lệnh in khác được xử lý. Vui lòng thử lại sau.' }, 409);
      }
      const agentInfo = this.getFreshAgent();
      if (!agentInfo.socket) {
        return json({ ok: false, error: agentInfo.reason === 'stale' ? 'Print Agent bị treo kết nối (quá hạn nhịp tim). Hãy kiểm tra Print Agent rồi thử lại.' : 'Máy tính in chưa kết nối. Hãy bật Windows và Print Agent rồi thử lại.' }, 503);
      }
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'Dữ liệu lệnh in không hợp lệ.' }, 400); }
      const jobId = String(body.jobId || '').trim();
      this.pruneCompletedJobs();
      if (jobId && this.completedJobs.has(jobId)) {
        return json({ ...this.completedJobs.get(jobId).result, duplicatePrevented: true }, 200);
      }
      const requestId = crypto.randomUUID();
      const socket = agentInfo.socket;
      const supportsAck = semverAtLeast(agentInfo.version, 2, 4, 0);
      this.setBusy(true);
      if (jobId) this.inFlightJobs.add(jobId);
      try {
        const result = await this.awaitAgentResponse(socket, requestId, {
          ackTimeoutMs: AGENT_ACK_TIMEOUT_MS,
          totalTimeoutMs: 25000,
          supportsAck,
          totalTimeoutError: 'Print Agent không phản hồi kịp thời. Không tự động gửi lại để tránh in trùng.',
          sendFn: () => socket.send(JSON.stringify({ type: 'print', requestId, jobId: jobId || requestId, order: body.order }))
        });
        if (result.ok && jobId) this.completedJobs.set(jobId, { expires: Date.now() + COMPLETED_JOB_TTL_MS, result });
        return json(result, result.ok ? 200 : (result.code === 'AGENT_ACK_TIMEOUT' ? 503 : 502));
      } finally {
        this.setBusy(false);
        if (jobId) this.inFlightJobs.delete(jobId);
      }
    }

    return json({ ok: false, error: 'Không tìm thấy endpoint Print Broker.' }, 404);
  }

  async fetchPdfBytes(record) {
    let response;
    try {
      response = await fetch(record.pdfUrl, {
        headers: { Accept: 'application/pdf' },
        redirect: 'follow'
      });
    } catch (error) {
      const detail = String(error?.message || error || 'fetch failed').slice(0, 180);
      throw new Error(`Không tải được PDF từ CDN Sapo: ${detail}`);
    }
    try {
      const finalUrl = new URL(response.url || record.pdfUrl);
      if (finalUrl.protocol !== 'https:' ||
          !(finalUrl.hostname === 'dktcdn.net' || finalUrl.hostname.endsWith('.dktcdn.net'))) {
        throw new Error('CDN Sapo chuyển hướng tới máy chủ ngoài danh sách an toàn.');
      }
    } catch (error) {
      throw error instanceof TypeError ? new Error('URL PDF sau chuyển hướng không hợp lệ.') : error;
    }
    if (!response.ok) throw new Error(`Máy chủ PDF trả về HTTP ${response.status}.`);
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength < 8 || bytes.byteLength > 12 * 1024 * 1024) {
      throw new Error('PDF không hợp lệ hoặc vượt giới hạn 12 MB.');
    }
    if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
      throw new Error('Tệp Sapo trả về không phải PDF.');
    }
    return new Uint8Array(bytes);
  }

  async dispatchPdfRecord(record, requestId, jobId = '', skuLines = []) {
    const agentInfo = this.getFreshAgent();
    if (!agentInfo.socket) {
      return { ok: false, code: 'AGENT_OFFLINE', stage: 'dispatch', error: agentInfo.reason === 'stale' ? 'Print Agent bị treo kết nối (quá hạn nhịp tim). Hãy kiểm tra Print Agent rồi thử lại.' : 'Print Agent đã ngắt kết nối.' };
    }
    const agent = agentInfo.socket;

    const pdfFetchStarted = Date.now();
    let prefetched = false;
    let cached = this.getCachedPdf(record.orderId, record.orderCode);
    if (cached) {
      prefetched = true;
    } else {
      try {
        const bytes = await this.fetchPdfBytes(record);
        this.setCachedPdf(record, bytes);
        cached = { record, bytes };
      } catch (error) {
        return { ok: false, stage: 'pdf-fetch', error: error?.message || 'Không tải được PDF vận đơn từ Sapo.' };
      }
    }
    const pdfFetchMs = Date.now() - pdfFetchStarted;

    if (this.busy) {
      const idle = await this.waitForPrinterIdle(4000);
      if (!idle) {
        return { ok: false, code: 'AGENT_BUSY', stage: 'dispatch', error: 'Đang có một lệnh in khác được xử lý. Vui lòng thử lại sau.' };
      }
    }

    const binary = cached.bytes;
    const pdfBuffer = binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength);
    const supportsAck = semverAtLeast(agentInfo.version, 2, 4, 0);
    this.setBusy(true);
    try {
      const result = await this.awaitAgentResponse(agent, requestId, {
        ackTimeoutMs: AGENT_ACK_TIMEOUT_MS,
        totalTimeoutMs: 45000,
        supportsAck,
        totalTimeoutError: 'Print Agent không phản hồi. Không tự động gửi lại để tránh in trùng.',
        sendFn: () => {
          agent.send(JSON.stringify({
            type: 'print-original-binary',
            requestId,
            jobId: jobId || requestId,
            orderCode: record.orderCode || record.orderId,
            fileName: `sapo-${record.orderCode || record.orderId}.pdf`,
            pdfBytesLength: binary.byteLength,
            skuLines: Array.isArray(skuLines) && skuLines.length ? skuLines : undefined
          }));
          agent.send(pdfBuffer);
        }
      });
      return {
        ...result,
        timings: {
          ...(result.timings || {}),
          pdfFetchMs,
          pdfPrefetched: prefetched,
          pdfBytes: binary.byteLength
        }
      };
    } finally {
      this.setBusy(false);
    }
  }

  async webSocketMessage(socket, message) {
    let data;
    try { data = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); }
    catch { return; }
    const attachment = socket.deserializeAttachment() || {};
    const nextAscam = typeof data.ascamConnected === 'boolean' ? data.ascamConnected : Boolean(attachment.ascamConnected);
    socket.serializeAttachment({ ...attachment, lastSeen: Date.now(), agentVersion: String(data.agentVersion || attachment.agentVersion || ''), ascamConnected: nextAscam });
    if (data.type === 'ascam-status') return;
    if (data.type === 'ping') {
      try { socket.send(JSON.stringify({ type: 'pong', at: Date.now() })); } catch (_) {}
      return;
    }
    if (data.type === 'bridge-trigger-error' && data.requestId) {
      const triggerId = String(data.requestId);
      const error = String(data.error || 'Không thể kích hoạt thao tác in trong Sapo.');
      const trigger = this.inFlightTriggers.get(triggerId);
      if (trigger) this.failTrigger(trigger, error);
      return;
    }
    if (data.type === 'ascam-check-result' && data.requestId) {
      const entry = this.pendingAscam.get(String(data.requestId));
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingAscam.delete(String(data.requestId));
        entry.resolve({
          ok: Boolean(data.ok),
          results: data.results && typeof data.results === 'object' ? data.results : {},
          error: data.ok ? undefined : String(data.error || '')
        });
      }
      return;
    }
    if (data.type === 'print-ack' && data.requestId) {
      const entry = this.pending.get(String(data.requestId));
      if (entry) {
        if (!entry.acked) {
          entry.acked = true;
          entry.ackMs = Date.now() - entry.dispatchStarted;
          if (entry.ackTimer) { clearTimeout(entry.ackTimer); entry.ackTimer = null; }
        }
        if (data.stage) entry.stage = String(data.stage);
      }
      return;
    }
    if ((data.type === 'print-result' || data.type === 'print-original-result' || data.type === 'print-qr-result') && data.requestId) {
      const entry = this.pending.get(String(data.requestId));
      if (!entry) return;
      const payload = {
        ok: Boolean(data.ok),
        stage: data.stage ? String(data.stage) : undefined,
        message: String(data.message || ''),
        error: data.ok ? undefined : String(data.error || 'Không thể gửi lệnh đến máy in.'),
        printerName: String(data.printerName || ''),
        duplicatePrevented: Boolean(data.duplicatePrevented),
        timings: data.timings && typeof data.timings === 'object' ? data.timings : undefined
      };
      if (entry.complete) entry.complete(payload);
      else {
        clearTimeout(entry.timer);
        this.pending.delete(String(data.requestId));
        entry.resolve(payload);
      }
    }
  }

  async webSocketClose(socket) {
    this.failPendingForSocket(socket);
    try { socket.close(); } catch (_) {}
  }

  async webSocketError(socket) {
    this.failPendingForSocket(socket);
    try { socket.close(); } catch (_) {}
  }
}

// ============================================================
// NHẬP HÀNG GOLDEN TECH (Zalo Bot Webhook + Gemini OCR + DO SQLite)
// ============================================================
const NHAP_DO_NAME = 'goldentech-nhaphang';
const NHAP_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const NHAP_BATCH_DELAY_MS = 8000;
const NHAP_RECENT_WINDOW_SEC = 300;
const NHAP_IGNORED_WORDS = new Set([
  'hi', 'hello', 'alo', 'ok', 'oke', 'okay', 'thanks', 'thank you',
  'cam on', 'cảm ơn', 'test'
]);

const NHAP_HELP_TEXT = [
  'Các lệnh bot nhập hàng:',
  '- <mã/tên>: Tra nhanh (sắp xếp ngày cũ → mới)',
  '- tong: Tổng hợp tất cả mặt hàng',
  '- tong DD/MM/YYYY: Xuất các phiếu trong đúng ngày đó',
  '- kiem tra lai: Kiểm tra ảnh vừa gửi trong 5 phút qua (tự đọc lại ảnh lỗi)',
  '- xoa X/Y phieu: Xoá phiếu mới của đợt gửi khớp X/Y trong 5 phút qua',
  '- xoa DD/MM/YYYY: Xoá toàn bộ phiếu của ngày đó',
  '- xoa <mã/tên>: Xoá mặt hàng khớp từ khoá',
  '- xoa het: Xoá toàn bộ dữ liệu',
  '- list: Xuất ngay lô phiếu đang gom',
  '- all lenh: Xem lại danh sách lệnh'
].join('\n');

const NHAP_OCR_PROMPT = `Bạn là chuyên gia đọc phiếu giao hàng / xuất kho thiết bị điện tại Việt Nam.
Hãy nhận diện loại phiếu và CHỈ trích xuất đúng các trường cần thiết dưới đây, KHÔNG bịa thêm, KHÔNG lấy cột thừa:

1. Mẫu MPE ("BIÊN BẢN GIAO HÀNG"):
   - ngay: DD/MM/YYYY
   - so_phieu: số SO hoặc OD
   - Với mỗi dòng hàng: ten_hang = cột "Mã hàng" (vd: GT8-120T), dvt = cột "ĐVT", so_luong = cột "Số lượng", cai_thung = 0, so_thung = 0

2. Mẫu Hoàng Phát / Panasonic ("PHIẾU GIAO HÀNG" có "PO No" và cột "THÔNG TIN HÀNG HÓA"):
   - ngay: DD/MM/YYYY
   - so_phieu: PO No
   - Với mỗi dòng hàng: ten_hang = cột "THÔNG TIN HÀNG HÓA", dvt = cột "ĐVT", so_luong = cột "SỐ LƯỢNG", cai_thung = 0, so_thung = 0

3. Mẫu Rạng Đông ("PHIẾU XUẤT KHO"):
   - ngay: DD/MM/YYYY
   - so_phieu: giá trị sau chữ "Số:" (vd: PX1116.12.26)
   - Với mỗi dòng hàng: ten_hang = cột "Tên hàng và quy cách phẩm chất" (KHÔNG lấy cột "Mã số"), dvt = "", cai_thung = cột "Cái/Thùng", so_thung = cột "Số thùng", so_luong = cai_thung * so_thung (nếu không ghi Cái/Thùng hoặc Số thùng thì lấy cột Số lượng và đặt cai_thung=0, so_thung=0)

4. Phiếu nhỏ chỉ có "Mã" và "SL" (vd: S18U2XX):
   - ngay: DD/MM/YYYY (nếu có trên phiếu, không có để "")
   - so_phieu: ""
   - Với mỗi dòng hàng: ten_hang = cột "Mã", dvt = "", so_luong = cột "SL", cai_thung = 0, so_thung = 0

5. Mẫu Paragon ("BIÊN NHẬN GIAO HÀNG"):
   - ngay: DD/MM/YYYY
   - so_phieu: giá trị sau "Số phiếu:" (vd: DD036282, BN347344)
   - CHỈ lấy đúng 3 cột: ten_hang = cột "Mã số" (vd: BTR125-40N., giữ nguyên ký tự in trên phiếu, KHÔNG lấy cột "Tên, nhãn hiệu, qui cách", "Mã kho", "GIÁ", "TIỀN"), dvt = cột "ĐVT", so_luong = cột "SL", cai_thung = 0, so_thung = 0
   - Nếu có nhiều dòng trùng mã (vd: 1 dòng tính tiền + 1 dòng hàng tặng), giữ nguyên thành từng dòng riêng biệt.

6. Mẫu Hoàng Ngân / KiotViet ("PHIẾU GIAO HÀNG" có chữ "KiotViet", "Hoàng Ngân", hoặc bảng có cột "Mã Hàng" + "Tên hàng hóa, dịch vụ" + "Số lượng" + "Hình ảnh"):
   - ngay: DD/MM/YYYY (lấy ngày lập/ngày in trên phiếu, KHÔNG lấy năm trong dòng "Thông tư .../2024" nếu có phiếu thu che bên trên)
   - so_phieu: giá trị sau "Mã phiếu:" (vd: HD042273)
   - CHỈ lấy cột "Mã Hàng" cho ten_hang (vd: BBD1201CNV, NLFT1506, NLFT2006) — TUYỆT ĐỐI KHÔNG lấy cột "Tên hàng hóa, dịch vụ"
   - dvt: đơn vị tính trong ngoặc cuối tên hàng nếu có (vd: cái), không có để ""
   - so_luong: cột "Số lượng", cai_thung = 0, so_thung = 0

Chỉ trả về JSON hợp lệ theo đúng cấu trúc sau (không kèm markdown):
{"so_phieu":"","ngay":"DD/MM/YYYY","items":[{"ten_hang":"","dvt":"","cai_thung":0,"so_thung":0,"so_luong":0}]}`;

function nhapGetStore(env) {
  if (!env.NHAP_STORE) throw new Error('NHAP_STORE chưa được cấu hình.');
  return env.NHAP_STORE.get(env.NHAP_STORE.idFromName(NHAP_DO_NAME));
}

function nhapStripAccents(str) {
  return String(str ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function nhapParseDateKey(ngay) {
  const m = String(ngay || '').match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (!m) return 0;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
  return y * 10000 + mo * 100 + d;
}

function nhapNormalizeDate(ngay) {
  const m = String(ngay || '').match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (!m) return String(ngay || '').trim();
  const d = String(Number(m[1])).padStart(2, '0');
  const mo = String(Number(m[2])).padStart(2, '0');
  const y = m[3];
  return `${d}/${mo}/${y}`;
}

function nhapFormatItemLine(it) {
  const ten = String(it.ten_hang || '').replace(/\s+/g, ' ').trim();
  const sl = Number(it.so_luong) || 0;
  const ct = Number(it.cai_thung) || 0;
  const st = Number(it.so_thung) || 0;
  const dvt = String(it.dvt || '').trim();
  if (ct > 0 && st > 0) {
    return `- ${ten} 👉 x${sl} (${st}x${ct})`;
  }
  return dvt ? `- ${ten} 👉 x${sl} ${dvt}` : `- ${ten} 👉 x${sl}`;
}

function nhapFormatReceiptBlock(r) {
  const items = Array.isArray(r.items) ? r.items : [];
  const ngay = nhapNormalizeDate(r.ngay) || 'Không rõ ngày';
  const lines = [`Ngày ${ngay} (${items.length} mục):`];
  for (const it of items) lines.push(nhapFormatItemLine(it));
  return lines.join('\n');
}

function nhapArrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function nhapSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendZaloMessage(env, chatId, text) {
  const token = String(env.ZALO_BOT_TOKEN || '').trim();
  if (!token || !chatId || !text) return;
  const MAX_LEN = 1900;
  const chunks = [];
  let remaining = String(text);
  while (remaining.length > MAX_LEN) {
    let splitAt = remaining.lastIndexOf('\n', MAX_LEN);
    if (splitAt < 400) splitAt = MAX_LEN;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);

  for (const part of chunks) {
    try {
      await fetch(`https://bot-api.zaloplatforms.com/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: String(chatId), text: part })
      });
    } catch (_) {}
  }
}

const NHAP_GEMINI_RELAY_NAME = 'goldentech-gemini-us-v1';

async function nhapGeminiFetchViaUs(env, endpoint, body) {
  // Pin an outbound relay DO instance to Western North America (US) so HKG edge nodes never hit Gemini geo-block.
  if (env.NHAP_STORE && typeof env.NHAP_STORE.idFromName === 'function') {
    try {
      const relay = env.NHAP_STORE.get(env.NHAP_STORE.idFromName(NHAP_GEMINI_RELAY_NAME), { locationHint: 'wnam' });
      const res = await relay.fetch(new Request('https://nhap-store/gemini-proxy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, body })
      }));
      return res;
    } catch (_) {
      // Fallback to direct fetch only if relay stub creation fails
    }
  }
  return fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(25000)
  });
}

async function ocrReceiptWithGemini(env, imageUrl) {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('Thiếu GEMINI_API_KEY trong Cloudflare Secrets.');

  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error(`Không tải được ảnh (${imgRes.status}).`);
  const contentType = (imgRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buf = await imgRes.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 12));
  let mimeType = contentType.startsWith('image/') ? contentType : '';
  if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) mimeType = 'image/jpeg';
  else if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) mimeType = 'image/png';
  else if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) mimeType = 'image/webp';
  else if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) mimeType = 'image/gif';
  if (!mimeType) mimeType = 'image/jpeg';
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
  const base64Data = nhapArrayBufferToBase64(buf);

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${NHAP_GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = JSON.stringify({
    contents: [{
      parts: [
        { text: NHAP_OCR_PROMPT },
        { inline_data: { mime_type: mimeType, data: base64Data } }
      ]
    }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  });

  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res;
    try {
      res = await nhapGeminiFetchViaUs(env, endpoint, body);
    } catch (netErr) {
      lastErr = `Lỗi mạng gọi Gemini: ${String(netErr.message || netErr)}`;
      if (attempt < 3) { await nhapSleep(attempt * 2000); continue; }
      break;
    }
    if (res.ok) {
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      let parsed;
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        const m = cleaned.match(/\{[\s\S]*\}/);
        if (!m) throw new Error('Gemini trả về dữ liệu không phải JSON.');
        parsed = JSON.parse(m[0]);
      }
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      const items = rawItems
        .map(it => {
          const ten = String(it.ten_hang || '').replace(/\s+/g, ' ').trim();
          const dvt = String(it.dvt || '').trim();
          const ct = Math.max(0, Number(it.cai_thung) || 0);
          const st = Math.max(0, Number(it.so_thung) || 0);
          let sl = Number(it.so_luong) || 0;
          if (ct > 0 && st > 0 && sl <= 0) sl = ct * st;
          return { ma_so: '', ten_hang: ten, dvt, cai_thung: ct, so_thung: st, so_luong: sl };
        })
        .filter(it => it.ten_hang);

      return {
        so_phieu: String(parsed.so_phieu || '').trim(),
        ngay: nhapNormalizeDate(parsed.ngay || ''),
        items
      };
    }

    let errDetail = '';
    try {
      const errJson = await res.json();
      errDetail = errJson?.error?.message || '';
    } catch {
      try { errDetail = (await res.text()).slice(0, 160); } catch {}
    }
    lastErr = `Gemini HTTP ${res.status}${errDetail ? `: ${errDetail}` : ''} (${mimeType}, ${buf.byteLength}B)`;
    if ((res.status === 503 || res.status === 429) && attempt < 3) {
      await nhapSleep(attempt * 2000);
      continue;
    }
    break;
  }
  throw new Error(lastErr || 'Lỗi gọi Gemini OCR.');
}

async function nhapDoCall(env, path, method = 'GET', payload = undefined) {
  const store = nhapGetStore(env);
  const init = { method, headers: {} };
  if (payload !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(payload);
  }
  const res = await store.fetch(new Request(`https://nhap-store${path}`, init));
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function nhapProcessImageAndEnqueue(env, chatId, imageUrl, existingImageId = 0) {
  let imageId = existingImageId;
  if (!imageId) {
    const rec = await nhapDoCall(env, '/recent-image', 'POST', { chat_id: String(chatId), image_url: imageUrl });
    imageId = rec.data?.id || 0;
  }
  try {
    const ocr = await ocrReceiptWithGemini(env, imageUrl);
    if (!ocr.items.length) {
      await nhapDoCall(env, '/mark-image', 'POST', { id: imageId, status: 'empty', so_phieu: ocr.so_phieu || '' });
      if (!existingImageId) {
        await sendZaloMessage(env, chatId, 'Chưa đọc được dòng hàng nào từ ảnh này. Gõ "kiem tra lai" để thử lại.');
      }
      return { ok: false, reason: 'Không đọc được dòng hàng nào.' };
    }
    const saveRes = await nhapDoCall(env, '/save', 'POST', ocr);
    const saved = saveRes.data || {};
    await nhapDoCall(env, '/mark-image', 'POST', {
      id: imageId,
      status: saved.duplicate ? 'duplicate' : 'ok',
      so_phieu: saved.so_phieu || ocr.so_phieu || ''
    });
    await nhapDoCall(env, '/queue-push', 'POST', {
      chat_id: String(chatId),
      so_phieu: saved.so_phieu || '',
      ngay: ocr.ngay || '',
      items: ocr.items,
      duplicate: Boolean(saved.duplicate),
      created_at: Math.floor(Date.now() / 1000)
    });
    return { ok: true, duplicate: Boolean(saved.duplicate), so_phieu: saved.so_phieu || '' };
  } catch (err) {
    const errMsg = String(err.message || err);
    await nhapDoCall(env, '/mark-image', 'POST', { id: imageId, status: 'error', error: errMsg });
    if (!existingImageId) {
      await sendZaloMessage(env, chatId, `Lỗi đọc ảnh: ${errMsg}`);
    }
    return { ok: false, reason: errMsg };
  }
}

async function handleZaloTextCommand(env, chatId, rawText) {
  const text = String(rawText || '').trim();
  if (!text) return;
  const plain = nhapStripAccents(text).replace(/^\/+/, '').trim();
  if (!plain || NHAP_IGNORED_WORDS.has(plain)) return;

  // 1. all lenh
  if (/^(all\s*lenh|lenh|help|huong\s*dan)$/.test(plain)) {
    await sendZaloMessage(env, chatId, NHAP_HELP_TEXT);
    return;
  }

  // 2. list (flush pending batch immediately)
  if (plain === 'list') {
    const flushed = await nhapDoCall(env, '/queue-flush', 'POST', { chat_id: String(chatId) });
    if (!flushed.data?.sent) {
      await sendZaloMessage(env, chatId, 'Hiện không có phiếu nào đang chờ gom.');
    }
    return;
  }

  // 3. kiem tra lai (5 min window)
  if (/^kiem\s*tra\s*lai$/.test(plain)) {
    const recent = await nhapDoCall(env, `/recent-images?window=${NHAP_RECENT_WINDOW_SEC}&chat_id=${encodeURIComponent(chatId)}`);
    const imgs = Array.isArray(recent.data?.images) ? recent.data.images : [];
    if (!imgs.length) {
      await sendZaloMessage(env, chatId, 'Trong 5 phút qua không có ảnh nào được gửi tới bot.');
      return;
    }
    const failed = imgs.filter(im => im.status === 'error' || im.status === 'pending' || im.status === 'empty');
    let recovered = 0;
    let stillFailed = 0;
    for (const im of failed) {
      const r = await nhapProcessImageAndEnqueue(env, chatId, im.image_url, im.id);
      if (r.ok && !r.duplicate) recovered++;
      else if (!r.ok) stillFailed++;
    }
    const lines = [`Trong 5 phút qua bot nhận được ${imgs.length} ảnh:`];
    if (!failed.length) {
      const okCnt = imgs.filter(i => i.status === 'ok').length;
      const dupCnt = imgs.filter(i => i.status === 'duplicate').length;
      lines.push(`- Đọc thành công: ${okCnt} phiếu mới${dupCnt ? `, ${dupCnt} phiếu trùng` : ''}.`);
    } else {
      lines.push(`- Phát hiện ${failed.length} ảnh lỗi/chưa xong, đã đọc lại: ${recovered} phiếu phục hồi, ${stillFailed} vẫn lỗi.`);
    }
    await sendZaloMessage(env, chatId, lines.join('\n'));
    return;
  }

  // 4. xoa X/Y phieu
  const delBatchMatch = plain.match(/^xoa\s+(\d+)\s*\/\s*(\d+)\s*phieu$/);
  if (delBatchMatch) {
    const x = Number(delBatchMatch[1]);
    const y = Number(delBatchMatch[2]);
    const res = await nhapDoCall(env, '/delete', 'POST', {
      mode: 'batch',
      new_count: x,
      total_count: y,
      window: NHAP_RECENT_WINDOW_SEC,
      chat_id: String(chatId)
    });
    if (res.data?.deletedCount > 0) {
      await sendZaloMessage(env, chatId, `Đã xoá ${res.data.deletedCount} phiếu mới của đợt ${x}/${y} phiếu.`);
    } else {
      await sendZaloMessage(env, chatId, res.data?.message || `Không tìm thấy đợt ${x}/${y} phiếu trong 5 phút qua để xoá.`);
    }
    return;
  }

  // 5. xoa het
  if (/^xoa\s+(het|tat\s*ca|all)$/.test(plain)) {
    const res = await nhapDoCall(env, '/delete', 'POST', { mode: 'all' });
    await sendZaloMessage(env, chatId, `Đã xoá toàn bộ dữ liệu (${res.data?.deletedCount || 0} phiếu).`);
    return;
  }

  // 6. xoa DD/MM/YYYY
  const delDateMatch = plain.match(/^xoa\s+(\d{1,2}[/-]\d{1,2}[/-]\d{4})$/);
  if (delDateMatch) {
    const dStr = nhapNormalizeDate(delDateMatch[1]);
    const res = await nhapDoCall(env, '/delete', 'POST', { mode: 'date', date: dStr });
    await sendZaloMessage(env, chatId, `Đã xoá ${res.data?.deletedCount || 0} phiếu của ngày ${dStr}.`);
    return;
  }

  // 7. xoa <keyword>
  const delKwMatch = text.match(/^x[oó]a\s+(.+)$/i);
  if (delKwMatch) {
    const kw = delKwMatch[1].trim();
    const res = await nhapDoCall(env, '/delete', 'POST', { mode: 'keyword', keyword: kw });
    await sendZaloMessage(env, chatId, `Đã xoá ${res.data?.deletedItems || 0} mục khớp "${kw}" (${res.data?.deletedReceipts || 0} phiếu rỗng được dọn).`);
    return;
  }

  // 8. tong DD/MM/YYYY
  const tongDateMatch = plain.match(/^tong\s+(\d{1,2}[/-]\d{1,2}[/-]\d{4})$/);
  if (tongDateMatch) {
    const dStr = nhapNormalizeDate(tongDateMatch[1]);
    const res = await nhapDoCall(env, `/by-date?date=${encodeURIComponent(dStr)}`);
    const receipts = Array.isArray(res.data?.receipts) ? res.data.receipts : [];
    if (!receipts.length) {
      await sendZaloMessage(env, chatId, `Ngày ${dStr} không có phiếu nào.`);
      return;
    }
    const totalItems = receipts.reduce((s, r) => s + (r.items?.length || 0), 0);
    const blocks = [`Ngày ${dStr}: ${receipts.length} phiếu (${totalItems} mục):`];
    for (const r of receipts) {
      const lines = (r.items || []).map(nhapFormatItemLine);
      blocks.push(lines.join('\n'));
    }
    await sendZaloMessage(env, chatId, blocks.join('\n\n'));
    return;
  }

  // 9. tong (grouped sum all)
  if (plain === 'tong') {
    const res = await nhapDoCall(env, '/total');
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    if (!items.length) {
      await sendZaloMessage(env, chatId, 'Chưa có dữ liệu nhập hàng.');
      return;
    }
    const lines = [`Tổng hợp ${items.length} mặt hàng (${res.data?.receiptCount || 0} phiếu):`];
    for (const it of items) {
      const dvt = it.dvt ? ` ${it.dvt}` : '';
      lines.push(`- ${it.ten_hang} 👉 x${it.so_luong}${dvt}`);
    }
    await sendZaloMessage(env, chatId, lines.join('\n'));
    return;
  }

  // 10. Direct search (sorted by date ascending)
  const searchRes = await nhapDoCall(env, `/search?q=${encodeURIComponent(text)}`);
  const rows = Array.isArray(searchRes.data?.items) ? searchRes.data.items : [];
  if (!rows.length) {
    await sendZaloMessage(env, chatId, `Không tìm thấy mã "${text}".`);
    return;
  }
  const byDate = new Map();
  for (const r of rows) {
    const d = nhapNormalizeDate(r.ngay) || 'Không rõ ngày';
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(r);
  }
  const orderedDates = [...byDate.keys()].sort((a, b) => nhapParseDateKey(a) - nhapParseDateKey(b));
  const out = [`Tìm thấy ${rows.length} mục cho "${text}":`];
  for (const d of orderedDates) {
    const list = byDate.get(d);
    out.push(`\nNgày ${d} (${list.length} mục):`);
    for (const it of list) out.push(nhapFormatItemLine(it));
  }
  await sendZaloMessage(env, chatId, out.join('\n'));
}

function nhapExtractImageUrl(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = nhapExtractImageUrl(item);
      if (found) return found;
    }
    return '';
  }
  const keys = ['photo_url', 'url', 'image_url', 'thumb', 'href'];
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.startsWith('http')) return val;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = nhapExtractImageUrl(v);
      if (found) return found;
    }
  }
  return '';
}

async function deriveZaloWebhookSecret(env) {
  const token = String(env.ZALO_BOT_TOKEN || '').trim();
  if (!token) return '';
  const data = new TextEncoder().encode(`goldentech-zalo-wh:${token}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function handleZaloWebhook(request, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
  const expectedSecret = await deriveZaloWebhookSecret(env);
  if (expectedSecret) {
    const got = String(request.headers.get('X-Bot-Api-Secret-Token') || '').trim();
    if (got !== expectedSecret) return json({ ok: false, error: 'Unauthorized' }, 401);
  }
  let payload = {};
  try {
    payload = await request.json();
  } catch {
    return json({ ok: true });
  }

  const work = (async () => {
    const msg = payload.message || payload.data || payload;
    const chatId = msg?.chat?.id || msg?.from?.id || payload?.chat?.id || '';
    if (!chatId) return;

    const imageUrl = nhapExtractImageUrl(msg);
    if (imageUrl) {
      await nhapProcessImageAndEnqueue(env, chatId, imageUrl);
      return;
    }

    const text = msg.text || '';
    if (text) await handleZaloTextCommand(env, chatId, text);
  })();

  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
  else await work;

  return json({ ok: true });
}

async function handleZaloSetupWebhook(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
  const token = String(env.ZALO_BOT_TOKEN || '').trim();
  if (!token) return json({ ok: false, error: 'Chưa cấu hình ZALO_BOT_TOKEN trong Cloudflare Worker Secrets.' }, 400);
  const url = new URL(request.url);
  let body = {};
  try { body = await request.json(); } catch {}
  const webhookUrl = String(body.url || `${url.origin}/api/zalo/webhook`).trim();
  const secretToken = await deriveZaloWebhookSecret(env);
  const zaloPayload = { url: webhookUrl, secret_token: secretToken };

  const res = await fetch(`https://bot-api.zaloplatforms.com/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(zaloPayload)
  });
  const data = await res.json().catch(() => ({}));
  return json({ ok: res.ok && data.ok !== false, webhookUrl, zalo: data }, res.ok ? 200 : 502);
}

async function handleNhapApi(request, env, url) {
  try {
    if (request.method === 'GET' && url.pathname === '/api/nhaphang/list') {
      const r = await nhapDoCall(env, `/list${url.search}`);
      return json(r.data, r.status);
    }
    if (request.method === 'GET' && url.pathname === '/api/nhaphang/search') {
      const r = await nhapDoCall(env, `/search${url.search}`);
      return json(r.data, r.status);
    }
    if (request.method === 'GET' && url.pathname === '/api/nhaphang/by-date') {
      const r = await nhapDoCall(env, `/by-date${url.search}`);
      return json(r.data, r.status);
    }
    if (request.method === 'GET' && url.pathname === '/api/nhaphang/total') {
      const r = await nhapDoCall(env, '/total');
      return json(r.data, r.status);
    }
    if (request.method === 'POST' && url.pathname === '/api/nhaphang/delete') {
      const payload = await request.json().catch(() => ({}));
      const r = await nhapDoCall(env, '/delete', 'POST', payload);
      return json(r.data, r.status);
    }
    if (request.method === 'POST' && url.pathname === '/api/nhaphang/import') {
      const payload = await request.json().catch(() => ({}));
      const r = await nhapDoCall(env, '/import', 'POST', payload);
      return json(r.data, r.status);
    }
    return json({ ok: false, error: 'Không tìm thấy API nhập hàng.' }, 404);
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) }, 500);
  }
}

export class NhapHangStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.initSchema();
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS phieu (
        so_phieu TEXT PRIMARY KEY,
        ngay TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS phieu_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        so_phieu TEXT NOT NULL,
        ma_so TEXT DEFAULT '',
        ten_hang TEXT NOT NULL,
        dvt TEXT DEFAULT '',
        cai_thung INTEGER DEFAULT 0,
        so_thung INTEGER DEFAULT 0,
        so_luong REAL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_phieu_item_sp ON phieu_item(so_phieu);
      CREATE TABLE IF NOT EXISTS recent_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        image_url TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        so_phieu TEXT DEFAULT '',
        error TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recent_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        new_count INTEGER NOT NULL,
        total_count INTEGER NOT NULL,
        so_phieu_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  getReceiptWithItems(soPhieu) {
    const r = this.sql.exec('SELECT so_phieu, ngay, created_at FROM phieu WHERE so_phieu = ?', soPhieu).toArray()[0];
    if (!r) return null;
    const items = this.sql.exec(
      'SELECT id, ma_so, ten_hang, dvt, cai_thung, so_thung, so_luong FROM phieu_item WHERE so_phieu = ? ORDER BY id ASC',
      soPhieu
    ).toArray();
    return { ...r, items };
  }

  listReceipts({ date = '', limit = 200 } = {}) {
    const all = this.sql.exec('SELECT so_phieu, ngay, created_at FROM phieu ORDER BY created_at DESC').toArray();
    const targetKey = date ? nhapParseDateKey(date) : 0;
    const filtered = targetKey ? all.filter(r => nhapParseDateKey(r.ngay) === targetKey) : all;
    const sliced = filtered.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
    const receipts = sliced.map(r => {
      const items = this.sql.exec(
        'SELECT id, ma_so, ten_hang, dvt, cai_thung, so_thung, so_luong FROM phieu_item WHERE so_phieu = ? ORDER BY id ASC',
        r.so_phieu
      ).toArray();
      return { ...r, items };
    });
    const totalItems = this.sql.exec('SELECT COUNT(*) AS c FROM phieu_item').toArray()[0]?.c || 0;
    return { ok: true, receipts, receiptCount: all.length, totalItems };
  }

  searchItems(query, date = '') {
    const qNorm = nhapStripAccents(query);
    if (!qNorm) return this.listReceipts({ date });
    const tokens = qNorm.split(/\s+/).filter(Boolean);
    const targetKey = date ? nhapParseDateKey(date) : 0;
    const rows = this.sql.exec(`
      SELECT p.so_phieu, p.ngay, p.created_at, i.id, i.ma_so, i.ten_hang, i.dvt, i.cai_thung, i.so_thung, i.so_luong
      FROM phieu_item i
      JOIN phieu p ON p.so_phieu = i.so_phieu
    `).toArray();
    const matched = rows.filter(r => {
      if (targetKey && nhapParseDateKey(r.ngay) !== targetKey) return false;
      const hay = nhapStripAccents(`${r.ten_hang} ${r.ma_so} ${r.so_phieu}`);
      return tokens.every(t => hay.includes(t));
    });
    // Sort ascending by date (oldest at top -> newest at bottom)
    matched.sort((a, b) => {
      const ka = nhapParseDateKey(a.ngay);
      const kb = nhapParseDateKey(b.ngay);
      if (ka !== kb) return ka - kb;
      return (a.created_at - b.created_at) || (a.id - b.id);
    });
    return { ok: true, items: matched, total: matched.length };
  }

  totalItems() {
    const rows = this.sql.exec('SELECT ten_hang, dvt, cai_thung, so_thung, so_luong FROM phieu_item').toArray();
    const map = new Map();
    for (const r of rows) {
      const key = `${nhapStripAccents(r.ten_hang)}|${nhapStripAccents(r.dvt)}`;
      if (!map.has(key)) {
        map.set(key, { ten_hang: r.ten_hang, dvt: r.dvt || '', so_luong: 0, count: 0 });
      }
      const cur = map.get(key);
      cur.so_luong += Number(r.so_luong) || 0;
      cur.count += 1;
    }
    const items = [...map.values()].sort((a, b) => a.ten_hang.localeCompare(b.ten_hang, 'vi'));
    const receiptCount = this.sql.exec('SELECT COUNT(*) AS c FROM phieu').toArray()[0]?.c || 0;
    return { ok: true, items, receiptCount };
  }

  async flushQueue(targetChatId = '') {
    const rows = targetChatId
      ? this.sql.exec('SELECT id, chat_id, payload_json FROM pending_queue WHERE chat_id = ? ORDER BY id ASC', targetChatId).toArray()
      : this.sql.exec('SELECT id, chat_id, payload_json FROM pending_queue ORDER BY id ASC').toArray();
    if (!rows.length) return { ok: true, sent: false };

    const byChat = new Map();
    for (const row of rows) {
      if (!byChat.has(row.chat_id)) byChat.set(row.chat_id, []);
      try {
        byChat.get(row.chat_id).push({ id: row.id, data: JSON.parse(row.payload_json) });
      } catch {
        this.sql.exec('DELETE FROM pending_queue WHERE id = ?', row.id);
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    for (const [chatId, entries] of byChat.entries()) {
      for (const e of entries) {
        this.sql.exec('DELETE FROM pending_queue WHERE id = ?', e.id);
      }
      const newEntries = entries.filter(e => !e.data.duplicate);
      const totalCount = entries.length;
      const newCount = newEntries.length;
      const newPhieuKeys = newEntries.map(e => e.data.so_phieu).filter(Boolean);

      this.sql.exec(
        'INSERT INTO recent_batches (chat_id, new_count, total_count, so_phieu_json, created_at) VALUES (?, ?, ?, ?, ?)',
        chatId, newCount, totalCount, JSON.stringify(newPhieuKeys), nowSec
      );

      if (!newCount) {
        await sendZaloMessage(this.env, chatId, `Đã kiểm tra ${totalCount} phiếu — tất cả đều bị trùng (0/${totalCount} phiếu mới).`);
        continue;
      }

      const totalItems = newEntries.reduce((s, e) => s + (e.data.items?.length || 0), 0);
      const blocks = [`Đã gom ${totalItems} mục (${newCount}/${totalCount} phiếu mới):`];
      for (const e of newEntries) {
        blocks.push(nhapFormatReceiptBlock(e.data));
      }
      await sendZaloMessage(this.env, chatId, blocks.join('\n\n'));
    }

    return { ok: true, sent: true };
  }

  async alarm() {
    await this.flushQueue();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === 'POST' && p === '/save') {
      const body = await request.json();
      let soPhieu = String(body.so_phieu || '').trim();
      const ngay = nhapNormalizeDate(body.ngay || '');
      const items = Array.isArray(body.items) ? body.items : [];
      if (!soPhieu) {
        soPhieu = `AUTO_${crypto.randomUUID().slice(0, 8)}`;
      }
      const exists = this.sql.exec('SELECT so_phieu FROM phieu WHERE so_phieu = ?', soPhieu).toArray()[0];
      if (exists && !soPhieu.startsWith('AUTO_')) {
        return json({ ok: true, duplicate: true, so_phieu: soPhieu });
      }
      const nowSec = Number(body.created_at) || Math.floor(Date.now() / 1000);
      this.sql.exec('INSERT OR REPLACE INTO phieu (so_phieu, ngay, created_at) VALUES (?, ?, ?)', soPhieu, ngay, nowSec);
      this.sql.exec('DELETE FROM phieu_item WHERE so_phieu = ?', soPhieu);
      for (const it of items) {
        this.sql.exec(
          'INSERT INTO phieu_item (so_phieu, ma_so, ten_hang, dvt, cai_thung, so_thung, so_luong) VALUES (?, ?, ?, ?, ?, ?, ?)',
          soPhieu,
          String(it.ma_so || ''),
          String(it.ten_hang || '').trim(),
          String(it.dvt || '').trim(),
          Number(it.cai_thung) || 0,
          Number(it.so_thung) || 0,
          Number(it.so_luong) || 0
        );
      }
      return json({ ok: true, duplicate: false, so_phieu: soPhieu });
    }

    if (request.method === 'POST' && p === '/import') {
      const body = await request.json();
      const receipts = Array.isArray(body.receipts) ? body.receipts : [];
      let imported = 0;
      let skipped = 0;
      let itemsAdded = 0;
      for (const r of receipts) {
        const sp = String(r.so_phieu || '').trim();
        if (!sp) continue;
        const exists = this.sql.exec('SELECT so_phieu FROM phieu WHERE so_phieu = ?', sp).toArray()[0];
        if (exists) {
          skipped++;
          continue;
        }
        const ngay = String(r.ngay || '').trim();
        const createdAt = Number(r.created_at) || Math.floor(Date.now() / 1000);
        this.sql.exec('INSERT INTO phieu (so_phieu, ngay, created_at) VALUES (?, ?, ?)', sp, ngay, createdAt);
        const items = Array.isArray(r.items) ? r.items : [];
        for (const it of items) {
          const ten = String(it.ten_hang || '').trim();
          if (!ten) continue;
          this.sql.exec(
            'INSERT INTO phieu_item (so_phieu, ma_so, ten_hang, dvt, cai_thung, so_thung, so_luong) VALUES (?, ?, ?, ?, ?, ?, ?)',
            sp,
            String(it.ma_so || ''),
            ten,
            String(it.dvt || '').trim(),
            Number(it.cai_thung) || 0,
            Number(it.so_thung) || 0,
            Number(it.so_luong) || 0
          );
          itemsAdded++;
        }
        imported++;
      }
      const receiptCount = this.sql.exec('SELECT COUNT(*) AS c FROM phieu').toArray()[0]?.c || 0;
      return json({ ok: true, imported, skipped, itemsAdded, receiptCount });
    }

    if (request.method === 'GET' && p === '/list') {
      return json(this.listReceipts({
        date: url.searchParams.get('date') || '',
        limit: url.searchParams.get('limit') || 200
      }));
    }

    if (request.method === 'GET' && p === '/search') {
      return json(this.searchItems(url.searchParams.get('q') || '', url.searchParams.get('date') || ''));
    }

    if (request.method === 'GET' && p === '/by-date') {
      return json(this.listReceipts({ date: url.searchParams.get('date') || '', limit: 500 }));
    }

    if (request.method === 'GET' && p === '/total') {
      return json(this.totalItems());
    }

    if (request.method === 'POST' && p === '/delete') {
      const body = await request.json();
      const mode = String(body.mode || '');

      if (mode === 'all') {
        const cnt = this.sql.exec('SELECT COUNT(*) AS c FROM phieu').toArray()[0]?.c || 0;
        this.sql.exec('DELETE FROM phieu_item');
        this.sql.exec('DELETE FROM phieu');
        return json({ ok: true, deletedCount: cnt });
      }

      if (mode === 'so_phieu') {
        const sp = String(body.so_phieu || '').trim();
        this.sql.exec('DELETE FROM phieu_item WHERE so_phieu = ?', sp);
        this.sql.exec('DELETE FROM phieu WHERE so_phieu = ?', sp);
        return json({ ok: true, deletedCount: 1 });
      }

      if (mode === 'date') {
        const key = nhapParseDateKey(body.date || '');
        if (!key) return json({ ok: false, error: 'Ngày không hợp lệ.' }, 400);
        const all = this.sql.exec('SELECT so_phieu, ngay FROM phieu').toArray();
        const targets = all.filter(r => nhapParseDateKey(r.ngay) === key);
        for (const t of targets) {
          this.sql.exec('DELETE FROM phieu_item WHERE so_phieu = ?', t.so_phieu);
          this.sql.exec('DELETE FROM phieu WHERE so_phieu = ?', t.so_phieu);
        }
        return json({ ok: true, deletedCount: targets.length });
      }

      if (mode === 'keyword') {
        const kw = nhapStripAccents(body.keyword || '');
        if (!kw) return json({ ok: false, error: 'Thiếu từ khoá.' }, 400);
        const items = this.sql.exec('SELECT id, so_phieu, ten_hang, ma_so FROM phieu_item').toArray();
        const touched = new Set();
        let deletedItems = 0;
        for (const it of items) {
          if (nhapStripAccents(`${it.ten_hang} ${it.ma_so}`).includes(kw)) {
            this.sql.exec('DELETE FROM phieu_item WHERE id = ?', it.id);
            touched.add(it.so_phieu);
            deletedItems++;
          }
        }
        let deletedReceipts = 0;
        for (const sp of touched) {
          const remain = this.sql.exec('SELECT COUNT(*) AS c FROM phieu_item WHERE so_phieu = ?', sp).toArray()[0]?.c || 0;
          if (remain === 0) {
            this.sql.exec('DELETE FROM phieu WHERE so_phieu = ?', sp);
            deletedReceipts++;
          }
        }
        return json({ ok: true, deletedItems, deletedReceipts });
      }

      if (mode === 'batch') {
        const newCount = Number(body.new_count);
        const totalCount = Number(body.total_count);
        const windowSec = Number(body.window) || NHAP_RECENT_WINDOW_SEC;
        const minTime = Math.floor(Date.now() / 1000) - windowSec;
        const chatId = String(body.chat_id || '');
        const batches = this.sql.exec(
          'SELECT id, new_count, total_count, so_phieu_json, created_at FROM recent_batches WHERE created_at >= ? AND chat_id = ? ORDER BY id DESC',
          minTime, chatId
        ).toArray();
        if (!batches.length) {
          return json({ ok: false, deletedCount: 0, message: 'Không có đợt gửi nào trong 5 phút qua.' });
        }
        const match = batches.find(b => b.new_count === newCount && b.total_count === totalCount);
        if (!match) {
          const latest = batches[0];
          return json({
            ok: false,
            deletedCount: 0,
            message: `Số phiếu không khớp. Đợt gần nhất là ${latest.new_count}/${latest.total_count} phiếu — hãy gõ "xoa ${latest.new_count}/${latest.total_count} phieu".`
          });
        }
        let keys = [];
        try { keys = JSON.parse(match.so_phieu_json); } catch {}
        let deletedCount = 0;
        for (const sp of keys) {
          this.sql.exec('DELETE FROM phieu_item WHERE so_phieu = ?', sp);
          this.sql.exec('DELETE FROM phieu WHERE so_phieu = ?', sp);
          deletedCount++;
        }
        this.sql.exec('DELETE FROM recent_batches WHERE id = ?', match.id);
        return json({ ok: true, deletedCount });
      }

      return json({ ok: false, error: 'Chế độ xoá không hợp lệ.' }, 400);
    }

    if (request.method === 'POST' && p === '/recent-image') {
      const body = await request.json();
      const nowSec = Math.floor(Date.now() / 1000);
      this.sql.exec(
        'INSERT INTO recent_images (chat_id, image_url, status, created_at) VALUES (?, ?, ?, ?)',
        String(body.chat_id || ''), String(body.image_url || ''), 'pending', nowSec
      );
      const id = this.sql.exec('SELECT last_insert_rowid() AS id').toArray()[0]?.id || 0;
      return json({ ok: true, id });
    }

    if (request.method === 'POST' && p === '/mark-image') {
      const body = await request.json();
      this.sql.exec(
        'UPDATE recent_images SET status = ?, so_phieu = ?, error = ? WHERE id = ?',
        String(body.status || 'ok'), String(body.so_phieu || ''), String(body.error || ''), Number(body.id) || 0
      );
      return json({ ok: true });
    }

    if (request.method === 'GET' && p === '/recent-images') {
      const windowSec = Number(url.searchParams.get('window')) || NHAP_RECENT_WINDOW_SEC;
      const minTime = Math.floor(Date.now() / 1000) - windowSec;
      const chatId = url.searchParams.get('chat_id') || '';
      const rows = chatId
        ? this.sql.exec('SELECT * FROM recent_images WHERE created_at >= ? AND chat_id = ? ORDER BY id ASC', minTime, chatId).toArray()
        : this.sql.exec('SELECT * FROM recent_images WHERE created_at >= ? ORDER BY id ASC', minTime).toArray();
      return json({ ok: true, images: rows });
    }

    if (request.method === 'POST' && p === '/queue-push') {
      const body = await request.json();
      const nowSec = Math.floor(Date.now() / 1000);
      this.sql.exec(
        'INSERT INTO pending_queue (chat_id, payload_json, created_at) VALUES (?, ?, ?)',
        String(body.chat_id || ''), JSON.stringify(body), nowSec
      );
      await this.ctx.storage.setAlarm(Date.now() + NHAP_BATCH_DELAY_MS);
      return json({ ok: true });
    }

    if (request.method === 'POST' && p === '/queue-flush') {
      const body = await request.json().catch(() => ({}));
      return json(await this.flushQueue(String(body.chat_id || '')));
    }

    if (request.method === 'POST' && p === '/gemini-proxy') {
      const payload = await request.json();
      const target = String(payload.endpoint || '');
      if (!target.startsWith('https://generativelanguage.googleapis.com/')) {
        return json({ error: { message: 'Invalid Gemini endpoint' } }, 400);
      }
      const gRes = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: String(payload.body || ''),
        signal: AbortSignal.timeout(25000)
      });
      const text = await gRes.text();
      return new Response(text, {
        status: gRes.status,
        headers: { 'content-type': gRes.headers.get('content-type') || 'application/json' }
      });
    }

    // --- v16: Ahamove vs GHN carrier_scan table ---
    this.sql.exec(`CREATE TABLE IF NOT EXISTS carrier_scan (
      tracking_code TEXT PRIMARY KEY,
      order_id TEXT NOT NULL DEFAULT '',
      order_code TEXT NOT NULL DEFAULT '',
      carrier TEXT,
      source TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER,
      updated_at INTEGER NOT NULL
    )`);

    // Quét lại một lần các đơn gần đây từng bị đọc sót logo Ahamove
    this.sql.exec('CREATE TABLE IF NOT EXISTS carrier_meta (key TEXT PRIMARY KEY)');
    if (!this.sql.exec("SELECT key FROM carrier_meta WHERE key = 'rescan_logo_v1'").toArray().length) {
      const fromDay = new Date(Date.now() + 7 * 3600 * 1000 - 3 * 86400 * 1000).toISOString().slice(2, 10).replace(/-/g, '');
      this.sql.exec(
        "UPDATE carrier_scan SET status = 'pending', attempts = 0, lease_until = NULL, updated_at = ? WHERE status = 'unknown' AND (source IS NULL OR source = 'pdf') AND substr(order_code, 1, 6) >= ?",
        Date.now(), fromDay
      );
      this.sql.exec("INSERT INTO carrier_meta (key) VALUES ('rescan_logo_v1')");
    }

    if (request.method === 'POST' && p === '/carrier-lookup') {
      const body = await request.json().catch(() => ({}));
      const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
      const nowMs = Date.now();
      const results = {};
      for (const it of items) {
        const tk = String(it?.trackingCode || '').trim().toUpperCase();
        if (!tk) continue;
        const row = this.sql.exec(
          'SELECT tracking_code, carrier, source, status, updated_at FROM carrier_scan WHERE tracking_code = ?',
          tk
        ).toArray()[0];
        if (!row) {
          const oCode = String(it.orderCode || '');
          const mDate = oCode.match(/^(\d{2})(\d{2})(\d{2})/);
          const isOld = mDate ? (nowMs - Date.UTC(2000 + Number(mDate[1]), Number(mDate[2]) - 1, Number(mDate[3])) > 3 * 86400 * 1000) : false;
          this.sql.exec(
            'INSERT OR IGNORE INTO carrier_scan (tracking_code, order_id, order_code, carrier, source, status, attempts, lease_until, updated_at) VALUES (?, ?, ?, NULL, NULL, ?, 0, NULL, ?)',
            tk, String(it.orderId || ''), oCode, isOld ? 'unknown' : 'pending', nowMs
          );
          results[tk] = { carrier: null, source: null, status: 'pending' };
        } else {
          results[tk] = { carrier: row.carrier || null, source: row.source || null, status: row.status || 'pending' };
        }
      }
      return json({ ok: true, results });
    }

    if (request.method === 'GET' && p === '/carrier-pending') {
      const limit = Math.max(1, Math.min(10, Number(url.searchParams.get('limit') || 1)));
      const nowMs = Date.now();
      const leaseMs = 60 * 1000;
      // v24: auto-expire stale scan jobs older than 3 days so old orders never spam Sapo
      // Tuổi đơn tính theo mã đơn (yymmdd, giờ VN); updated_at bị làm mới mỗi lần lease
      const staleDay = new Date(nowMs + 7 * 3600 * 1000 - 3 * 86400 * 1000).toISOString().slice(2, 10).replace(/-/g, '');
      this.sql.exec(
        "UPDATE carrier_scan SET status = 'unknown', updated_at = ? WHERE status IN ('pending','leased') AND order_code GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]*' AND substr(order_code, 1, 6) < ?",
        nowMs, staleDay
      );
      const rows = this.sql.exec(
        "SELECT tracking_code, order_id, order_code, attempts FROM carrier_scan WHERE (status = 'pending' OR (status = 'leased' AND (lease_until IS NULL OR lease_until < ?))) AND attempts < 5 ORDER BY updated_at DESC LIMIT ?",
        nowMs, limit
      ).toArray();
      for (const r of rows) {
        this.sql.exec(
          "UPDATE carrier_scan SET status = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE tracking_code = ?",
          nowMs + leaseMs, nowMs, r.tracking_code
        );
      }
      return json({
        ok: true,
        jobs: rows.map(r => ({
          trackingCode: r.tracking_code,
          orderId: r.order_id,
          orderCode: r.order_code,
          attempts: Number(r.attempts || 0) + 1
        }))
      });
    }

    if (request.method === 'POST' && p === '/carrier-result') {
      const body = await request.json().catch(() => ({}));
      const tk = String(body.trackingCode || '').trim().toUpperCase();
      if (!tk) return json({ ok: false, error: 'Thiếu trackingCode.' }, 400);
      const rawCarrier = String(body.carrier || '').trim();
      const carrier = (rawCarrier === 'Ahamove' || rawCarrier === 'GHN') ? rawCarrier : null;
      const status = body.status === 'done' && carrier ? 'done' : 'unknown';
      const nowMs = Date.now();
      const existing = this.sql.exec('SELECT source FROM carrier_scan WHERE tracking_code = ?', tk).toArray()[0];
      if (existing && existing.source === 'manual') {
        return json({ ok: true, skipped: 'manual' });
      }
      this.sql.exec(
        `INSERT INTO carrier_scan (tracking_code, order_id, order_code, carrier, source, status, attempts, lease_until, updated_at)
         VALUES (?, ?, ?, ?, 'pdf', ?, 1, NULL, ?)
         ON CONFLICT(tracking_code) DO UPDATE SET
           carrier = excluded.carrier,
           source = 'pdf',
           status = excluded.status,
           lease_until = NULL,
           updated_at = excluded.updated_at`,
        tk, String(body.orderId || ''), String(body.orderCode || ''), carrier, status, nowMs
      );
      return json({ ok: true, trackingCode: tk, carrier, status });
    }

    if (request.method === 'POST' && p === '/carrier-override') {
      const body = await request.json().catch(() => ({}));
      const tk = String(body.trackingCode || '').trim().toUpperCase();
      const rawCarrier = String(body.carrier || '').trim();
      if (!tk || (rawCarrier !== 'Ahamove' && rawCarrier !== 'GHN')) {
        return json({ ok: false, error: 'Thiếu trackingCode hoặc carrier không hợp lệ (Ahamove/GHN).' }, 400);
      }
      const nowMs = Date.now();
      this.sql.exec(
        `INSERT INTO carrier_scan (tracking_code, order_id, order_code, carrier, source, status, attempts, lease_until, updated_at)
         VALUES (?, ?, ?, ?, 'manual', 'done', 0, NULL, ?)
         ON CONFLICT(tracking_code) DO UPDATE SET
           carrier = excluded.carrier,
           source = 'manual',
           status = 'done',
           lease_until = NULL,
           updated_at = excluded.updated_at`,
        tk, String(body.orderId || ''), String(body.orderCode || ''), rawCarrier, nowMs
      );
      return json({ ok: true, trackingCode: tk, carrier: rawCarrier, source: 'manual', status: 'done' });
    }

    return json({ ok: false, error: 'Unknown DO route' }, 404);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/zalo/webhook') return handleZaloWebhook(request, env, ctx);
    if (url.pathname === '/api/zalo/setup-webhook') return handleZaloSetupWebhook(request, env);
    if (url.pathname.startsWith('/api/nhaphang/')) return handleNhapApi(request, env, url);
    if (request.method === 'GET' && url.pathname === '/api/health/config') return json(await configHealth(env));
    if (url.pathname === '/api/print-agent/connect' || url.pathname === '/api/sapo/bridge/connect') {
      if (!env.PRINT_BROKER) return json({ ok: false, error: 'Print Broker chưa được cấu hình.' }, 503);
      const id = env.PRINT_BROKER.idFromName('store-printer');
      const target = url.pathname.endsWith('/bridge/connect') ? 'bridge-connect' : 'connect';
      const internal = new Request(`https://print-broker/${target}`, request);
      return env.PRINT_BROKER.get(id).fetch(internal);
    }
    if (request.method === 'GET' && url.pathname === '/api/print/status') return printAgentStatus(env);
    if (url.pathname === '/api/print') return handlePrintRequest(request, env);
    if (url.pathname === '/api/qr-print') return handleQrPrintRequest(request, env);
    if (url.pathname === '/api/print-original/prepare') return handleOriginalPrepareRequest(request, env);
    if (url.pathname === '/api/print-original') return handleOriginalPrintRequest(request, env);
    if (url.pathname === '/api/sapo/print-event') return handleSapoPrintEvent(request, env);
    if (request.method === 'POST' && url.pathname === '/api/carrier/override') {
      if (!env.NHAP_STORE) return json({ ok: false, error: 'NHAP_STORE chưa được cấu hình.' }, 503);
      const body = await request.text();
      const res = await nhapGetStore(env).fetch('https://nhaphang-store/carrier-override', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    if (request.method === 'GET' && url.pathname === '/api/carrier/pending') {
      const expected = String(env.SAPO_BRIDGE_TOKEN || '');
      const supplied = String(request.headers.get('X-Sapo-Bridge-Key') || '');
      if (!expected) return json({ ok: false, error: 'Chưa cấu hình SAPO_BRIDGE_TOKEN.' }, 503);
      if (!constantTimeEqual(supplied, expected)) return json({ ok: false, error: 'Bridge token không đúng.' }, 401);
      const limit = url.searchParams.get('limit') || '1';
      const store = nhapGetStore(env);
      let res = await store.fetch(`https://nhaphang-store/carrier-pending?limit=${encodeURIComponent(limit)}`);
      let data = await res.json().catch(() => ({ ok: true, jobs: [] }));
      if (!Array.isArray(data.jobs) || data.jobs.length === 0) {
        const nowMs = Date.now();
        if (!globalThis.__lastCarrierAutoEnqueueAt || nowMs - globalThis.__lastCarrierAutoEnqueueAt >= 120000) {
          globalThis.__lastCarrierAutoEnqueueAt = nowMs;
          try {
            const config = await getSapoConfig(env);
            const p1 = await fetchCachedOrdersPage(config, env, 1, 'hot', request.signal);
            const mapped = (p1?.indexed || []).map(entry => mapOrder(entry.raw));
            await lookupCarrierOverrides(env, mapped);
            res = await store.fetch(`https://nhaphang-store/carrier-pending?limit=${encodeURIComponent(limit)}`);
            data = await res.json().catch(() => ({ ok: true, jobs: [] }));
          } catch (_) {}
        }
      }
      return json(data);
    }
    if (request.method === 'POST' && url.pathname === '/api/carrier/result') {
      const expected = String(env.SAPO_BRIDGE_TOKEN || '');
      const supplied = String(request.headers.get('X-Sapo-Bridge-Key') || '');
      if (!expected) return json({ ok: false, error: 'Chưa cấu hình SAPO_BRIDGE_TOKEN.' }, 503);
      if (!constantTimeEqual(supplied, expected)) return json({ ok: false, error: 'Bridge token không đúng.' }, 401);
      const body = await request.text();
      const res = await nhapGetStore(env).fetch('https://nhaphang-store/carrier-result', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    if (url.pathname === '/api/sync-sapo-auth') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: {
          'access-control-allow-origin': request.headers.get('Origin') || '*',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'Content-Type, X-Sapo-Sync-Key',
          'access-control-max-age': '600',
          'cache-control': 'no-store'
        }});
      }
      const response = await syncSapoAuth(request, env);
      const origin = request.headers.get('Origin') || '';
      if (origin.startsWith('chrome-extension://')) {
        const headers = new Headers(response.headers);
        headers.set('access-control-allow-origin', origin);
        headers.set('vary', 'Origin');
        return new Response(response.body, { status: response.status, headers });
      }
      return response;
    }
    if (request.method === 'POST' && url.pathname === '/api/ascam/check') return handleAscamCheckRequest(request, env);
    if (request.method === 'GET' && url.pathname === '/api/cancel-orders') return handleCancelOrders(request, env);
    if (request.method === 'POST' && url.pathname === '/api/cancel-orders/respond') return handleRespondCancelOrder(request, env);
    if (request.method === 'GET' && url.pathname === '/api/late-orders') return fetchLateOrders(request, env);
    if (request.method === 'GET' && url.pathname === '/api/search') return searchOrders(request, env);
    if (url.pathname.startsWith('/api/')) return json({ error: 'Không tìm thấy API.' }, 404);
    return env.ASSETS.fetch(request);
  }
};
