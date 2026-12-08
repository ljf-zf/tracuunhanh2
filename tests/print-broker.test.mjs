import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { PrintBroker } from '../worker.js';

function request(path, init = {}) {
  return new Request(`https://unit.test${path}`, init);
}

test('Print Broker báo offline ngay, không giữ lệnh', async () => {
  const broker = new PrintBroker({ getWebSockets: () => [] }, {});
  const response = await broker.fetch(request('/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: { code: 'TEST-1', items: [] } })
  }));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /chưa kết nối/i);
});

test('Print Broker chuyển lệnh trực tiếp và nhận phản hồi Agent', async () => {
  let broker;
  const socket = {
    send(raw) {
      const message = JSON.parse(raw);
      if (message.type === 'print') {
        setTimeout(() => broker.webSocketMessage(socket, JSON.stringify({
          type: 'print-result', requestId: message.requestId, ok: true,
          message: 'Windows đã nhận lệnh', printerName: 'Xprinter'
        })), 5);
      }
    },
    deserializeAttachment: () => ({ lastSeen: Date.now() }),
    serializeAttachment: () => {}
  };
  broker = new PrintBroker({ getWebSockets: () => [socket] }, {});
  const response = await broker.fetch(request('/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: { code: 'TEST-2', items: [] } })
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.printerName, 'Xprinter');
});

test('API in không còn chặn bằng PIN', async () => {
  const response = await worker.fetch(request('/api/print', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: { code: 'TEST-3', items: [] } })
  }), {});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Print Broker/i);
});


test('Sapo Print Bridge từ chối event khi thiếu bridge token', async () => {
  const response = await worker.fetch(request('/api/sapo/print-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: { type: 'PRINT_ORDER', status: 'SUCCESS', order_bills: [] } })
  }), {});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /SAPO_BRIDGE_TOKEN/i);
});

test('Sapo Print Bridge từ chối bridge token sai', async () => {
  const response = await worker.fetch(request('/api/sapo/print-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Sapo-Bridge-Key': 'wrong' },
    body: JSON.stringify({ event: { type: 'PRINT_ORDER', status: 'SUCCESS', order_bills: [] } })
  }), { SAPO_BRIDGE_TOKEN: 'a'.repeat(40) });
  assert.equal(response.status, 401);
});

test('API chuẩn bị PDF gốc hoạt động và yêu cầu Print Broker', async () => {
  const response = await worker.fetch(request('/api/print-original/prepare', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: { id: '1061994503', code: '261112581WM3V8' } })
  }), {});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Print Broker/i);
});

test('API in vận đơn gốc không còn chặn bằng PIN', async () => {
  const response = await worker.fetch(request('/api/print-original', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: { id: '1061994503', code: '261112581WM3V8' } })
  }), {});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Print Broker/i);
});


test('Sapo Print Bridge chỉ nhận URL PDF đúng host và thư mục Sapo', async () => {
  let forwarded = null;
  const fakeNamespace = {
    idFromName: () => 'printer',
    get: () => ({ fetch: async (_url, init) => {
      forwarded = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, saved: forwarded.records.length }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }})
  };
  const good = {
    type: 'PRINT_ORDER', status: 'SUCCESS',
    order_bills: [
      { order_id: 123, sapo_order_code: 'S-123', success: true,
        data_to_print: 'https://social.dktcdn.net/shopee/61837/prints_orders/test.pdf' },
      { order_id: 124, sapo_order_code: 'S-124', success: true,
        data_to_print: 'https://evil.example/shopee/61837/prints_orders/fake.pdf' }
    ]
  };
  const response = await worker.fetch(request('/api/sapo/print-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Sapo-Bridge-Key': 'b'.repeat(40) },
    body: JSON.stringify({ event: good })
  }), { SAPO_BRIDGE_TOKEN: 'b'.repeat(40), PRINT_BROKER: fakeNamespace });
  assert.equal(response.status, 200);
  assert.equal(forwarded.records.length, 1);
  assert.equal(forwarded.records[0].orderId, '123');
});

test('API in vận đơn gốc chuyển đúng orderId/orderCode tới Print Broker', async () => {
  let forwarded = null;
  const fakeNamespace = {
    idFromName: () => 'printer',
    get: () => ({ fetch: async (_url, init) => {
      forwarded = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }})
  };
  const response = await worker.fetch(request('/api/print-original', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Print-Pin': 'correct-pin' },
    body: JSON.stringify({ order: { id: '1061994503', code: '261112581WM3V8' } })
  }), { PRINT_WEB_PIN: 'correct-pin', PRINT_BROKER: fakeNamespace });
  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, { orderId: '1061994503', orderCode: '261112581WM3V8' });
});


test('Print Broker yêu cầu Bridge kích hoạt Sapo rồi chuyển PDF gốc tới Agent', async () => {
  const store = new Map();
  let broker;
  let binaryFrameReceived = false;
  const makeSocket = role => ({
    attachment: { role, lastSeen: Date.now() },
    send(raw) {
      if (role === 'agent' && raw instanceof ArrayBuffer) {
        const bytes = new Uint8Array(raw);
        assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), '%PDF-');
        binaryFrameReceived = true;
        return;
      }
      const message = JSON.parse(raw);
      if (role === 'bridge' && message.type === 'trigger-sapo-print') {
        setTimeout(() => broker.fetch(request('/event', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ records: [{
            orderId: message.orderId, orderCode: message.orderCode,
            pdfUrl: 'https://social.dktcdn.net/shopee/61837/prints_orders/test.pdf'
          }] })
        })), 0);
      }
      if (role === 'agent' && message.type === 'print-original-binary') {
        assert.equal(message.pdfBytesLength, Buffer.byteLength('%PDF-1.7 test-pdf'));
        setTimeout(() => broker.webSocketMessage(agent, JSON.stringify({
          type: 'print-original-result', requestId: message.requestId, ok: true,
          message: 'PDF gốc đã gửi tới máy in', printerName: 'Xprinter'
        })), 0);
      }
    },
    deserializeAttachment() { return this.attachment; },
    serializeAttachment(value) { this.attachment = value; },
    close() {}
  });
  const agent = makeSocket('agent');
  const bridge = makeSocket('bridge');
  broker = new PrintBroker({
    getWebSockets: () => [agent, bridge],
    storage: {
      async put(k,v) { store.set(k,v); },
      async get(k) { return store.get(k); },
      async delete(k) { store.delete(k); }
    }
  }, {});
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from('%PDF-1.7 test-pdf'), {
    status: 200, headers: { 'content-type': 'application/pdf' }
  });
  try {
    const response = await broker.fetch(request('/request-original', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: '1061994503', orderCode: '261112581WM3V8' })
    }));
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.ok, true);
    assert.equal(result.printerName, 'Xprinter');
    assert.equal(binaryFrameReceived, true);
  } finally { globalThis.fetch = originalFetch; }
});


test('QR print API no longer requires a PIN', async () => {
  let forwarded = null;
  const fakeNamespace = {
    idFromName: () => 'printer',
    get: () => ({ fetch: async (_url, init) => {
      forwarded = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }})
  };
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(100)]);
  const response = await worker.fetch(request('/api/qr-print', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ imageBase64: png.toString('base64'), copies: 1 })
  }), { PRINT_BROKER: fakeNamespace });
  assert.equal(response.status, 200);
  assert.equal(forwarded.copies, 1);
});

test('QR print API validates PNG signature and forwards a single copy', async () => {
  let forwarded = null;
  const fakeNamespace = {
    idFromName: () => 'printer',
    get: () => ({ fetch: async (_url, init) => {
      forwarded = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }})
  };
  const validPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(100)]);
  const response = await worker.fetch(request('/api/qr-print', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-print-pin': 'correct-pin' },
    body: JSON.stringify({ imageBase64: validPng.toString('base64'), copies: 1 })
  }), { PRINT_WEB_PIN: 'correct-pin', PRINT_BROKER: fakeNamespace });
  assert.equal(response.status, 200);
  assert.equal(forwarded.copies, 1);
  assert.equal(forwarded.imageBase64, validPng.toString('base64'));
});

test('QR print API rejects non-PNG image data', async () => {
  const invalidImage = Buffer.concat([Buffer.from('NOTPNG!!'), Buffer.alloc(100)]).toString('base64');
  const response = await worker.fetch(request('/api/qr-print', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-print-pin': 'correct-pin' },
    body: JSON.stringify({ imageBase64: invalidImage, copies: 1 })
  }), { PRINT_WEB_PIN: 'correct-pin' });
  assert.equal(response.status, 400);
});

test('Print Broker dispatches a QR job and waits for the Agent result', async () => {
  let broker;
  const socket = {
    send(raw) {
      const message = JSON.parse(raw);
      if (message.type === 'print-qr') {
        setTimeout(() => broker.webSocketMessage(socket, JSON.stringify({
          type: 'print-qr-result', requestId: message.requestId, ok: true,
          message: 'QR A6 đã gửi tới máy in', printerName: 'Xprinter'
        })), 5);
      }
    },
    deserializeAttachment: () => ({ role: 'agent', lastSeen: Date.now() }),
    serializeAttachment: () => {},
    close() {}
  };
  broker = new PrintBroker({ getWebSockets: () => [socket] }, {});
  const response = await broker.fetch(request('/dispatch-qr', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      imageBase64: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(100)]).toString('base64'),
      copies: 1
    })
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.printerName, 'Xprinter');
});


function sapoAuthKv(connectionIds = 'shop-test') {
  return {
    async get(key, type) {
      assert.equal(key, 'sapo-auth-current');
      assert.equal(type, 'json');
      return {
        authorization: 'Bearer test-sapo-token',
        xMarketAccountId: 'MTA4MDkzNQ==',
        connectionIds,
        channelType: ''
      };
    }
  };
}

test('Search returns first page immediately and localizes TO CONFIRM RECEIVE', async () => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async input => {
    upstreamCalls++;
    const url = new URL(input);
    assert.equal(url.pathname, '/v2/orders');
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(url.searchParams.get('limit'), '100');
    const orders = Array.from({ length: 100 }, (_, index) => ({
      id: String(index + 1),
      channel_order_number: index === 0 ? 'ABC-ORDER-123' : `OTHER-${index}`,
      channel_order_status: index === 0 ? 'TO CONFIRM RECEIVE' : 'PROCESSED',
      created_at: '2026-12-07T10:00:00Z'
    }));
    return new Response(JSON.stringify({ orders, total: 200 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const response = await worker.fetch(request('/api/search?q=ABC&scope=all&startPage=1&batchSize=1'), {
      SAPO_AUTH_KV: sapoAuthKv('shop-first-page'),
      MAX_PAGES: '45'
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(upstreamCalls, 1);
    assert.equal(result.orders.length, 1);
    assert.equal(result.orders[0].statusLabel, 'Chờ xác nhận đã nhận hàng');
    assert.equal(result.orders[0].statusKey, 'awaiting_receipt');
    assert.equal(result.nextPage, 2);
    assert.equal(result.hasMore, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Search retries a transient Sapo 503 and succeeds', async () => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls++;
    if (upstreamCalls === 1) {
      return new Response('temporarily unavailable', {
        status: 503, headers: { 'retry-after': '0' }
      });
    }
    return new Response(JSON.stringify({
      orders: [{
        id: 'retry-1',
        channel_order_number: 'RETRY-ORDER-1',
        channel_order_status: 'READY_TO_SHIP',
        created_at: '2026-12-07T10:00:00Z'
      }],
      total: 1
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const response = await worker.fetch(request('/api/search?q=RETRY&scope=all&startPage=1&batchSize=1'), {
      SAPO_AUTH_KV: sapoAuthKv('shop-retry'),
      MAX_PAGES: '45'
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(upstreamCalls, 2);
    assert.equal(result.count, 1);
    assert.equal(result.orders[0].statusLabel, 'Chờ lấy hàng');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('Search keeps already matched orders when an older Sapo page repeatedly returns 503', async () => {
  const originalFetch = globalThis.fetch;
  let pageTwoCalls = 0;
  globalThis.fetch = async input => {
    const page = Number(new URL(input).searchParams.get('page'));
    if (page === 2) {
      pageTwoCalls++;
      return new Response('temporarily unavailable', { status: 503, headers: { 'retry-after': '0' } });
    }
    const orders = Array.from({ length: 100 }, (_, index) => ({
      id: `${page}-${index}`,
      channel_order_number: page === 1 && index === 0 ? 'MATCH-ORDER-ABC' : `P${page}-ORDER-${index}`,
      channel_order_status: 'PROCESSED',
      created_at: '2026-12-07T10:00:00Z'
    }));
    return new Response(JSON.stringify({ orders, total: 300 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const response = await worker.fetch(request('/api/search?q=MATCH&scope=all&startPage=1&batchSize=3'), {
      SAPO_AUTH_KV: sapoAuthKv('shop-partial-503'),
      MAX_PAGES: '45'
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(pageTwoCalls, 3);
    assert.equal(result.count, 1);
    assert.equal(result.orders[0].code, 'MATCH-ORDER-ABC');
    assert.equal(result.partial, true);
    assert.equal(result.failedPage, 2);
    assert.match(result.partialReason, /Sapo tạm thời lỗi/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
