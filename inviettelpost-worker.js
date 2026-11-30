const PRINT_API_ORIGIN = 'https://sku.goldentech.workers.dev';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Give this independent Worker a clean app homepage.
    if (request.method === 'GET' && url.pathname === '/') {
      return env.ASSETS.fetch(new Request(new URL('/qr-studio.html', url), request));
    }

    // Keep the existing Print Agent and its protected print broker intact.
    // Only the QR-print endpoint is exposed through this standalone hostname.
    if (url.pathname === '/api/qr-print') {
      const upstream = new URL('/api/qr-print', PRINT_API_ORIGIN);
      const forwarded = new Request(upstream, request);
      return fetch(forwarded);
    }

    if (url.pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'Không tìm thấy API.' }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
