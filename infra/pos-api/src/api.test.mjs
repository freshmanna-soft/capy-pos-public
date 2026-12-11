/**
 * Unit tests for api.ts — all routes, all auth outcomes, no network.
 *
 * Runner: node --experimental-strip-types --test "src/**\/*.test.mjs"
 *
 * Design:
 *  - `MemoryStore` from the shared package provides an in-process document store
 *    so every test is hermetic and fast.
 *  - `signToken` from session-auth.ts mints valid HS256 JWTs so the auth path
 *    is exercised with real signatures, not mocks.
 *  - Time is injected via `nowSeconds` so expiry tests are deterministic.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handle, matchRoute, parseMultipartImage } from './api.ts';
import { signToken, verifySessionToken } from './session-auth.ts';
import { MemoryStore } from '../../shared/src/document-store.ts';
import { MemoryImageStore } from '../../shared/src/image-store.ts';

// ── Shared test helpers ────────────────────────────────────────────────────────

const SECRET = 'test-secret-at-least-32-characters-long';
const NOW = 1_700_000_000; // fixed epoch seconds
const FUTURE = NOW + 3600;

/**
 * Mint a staff JWT with the given permissions.
 * Staff tokens deliberately have NO `type` claim — only kiosk/shop tokens do.
 * We build this manually (not via signToken) to confirm the absence of `type`
 * is what triggers the 401 on POST /api/transactions.
 */
function staffToken(permissions = ['sale:process', 'inventory:manage'], tenantId = 'tenant-1') {
  const b64url = (value) =>
    Buffer.from(JSON.stringify(value))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const body = b64url({ sub: 'op-1', tenantId, roles: ['admin'], permissions, exp: FUTURE });
  const signingInput = `${header}.${body}`;
  const sig = createHmac('sha256', SECRET)
    .update(signingInput)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `${signingInput}.${sig}`;
}

/** Mint a kiosk-device token. */
function deviceToken(terminalId = 'terminal-1', tenantId = 'tenant-1') {
  return signToken({ sub: terminalId, type: 'kiosk-device', tenantId, exp: FUTURE }, SECRET);
}

/** Mint a shop-session token. */
function shopToken(storeId = 'org/store-1') {
  return signToken({ sub: storeId, type: 'shop-session', tenantId: storeId, exp: FUTURE }, SECRET);
}

/** A minimal deps object for all tests. */
function makeDeps(overrides = {}) {
  return {
    products: new MemoryStore(),
    transactions: new MemoryStore(),
    roles: new MemoryStore(),
    imageStore: new MemoryImageStore(),
    secret: SECRET,
    appId: undefined,
    internalSecret: 'int-secret',
    mpAccessToken: '',
    mpCurrencyId: 'MXN',
    appBaseUrl: 'http://localhost:4200',
    nowSeconds: () => NOW,
    nowIso: () => new Date(NOW * 1000).toISOString(),
    newId: () => 'test-uuid-' + Math.random().toString(36).slice(2),
    ...overrides,
  };
}

/** Minimal valid transaction body. */
const VALID_TX_BODY = {
  paymentMethod: 'cash',
  subtotal: 2.5,
  taxAmount: 0.2,
  total: 2.7,
  items: [{ productId: 'p1', productName: 'Coffee', quantity: 1, unitPrice: 2.5, lineTotal: 2.5 }],
};

// ── matchRoute ─────────────────────────────────────────────────────────────────

describe('matchRoute', () => {
  test('GET /api/health → health', () => {
    assert.deepEqual(matchRoute('GET', '/api/health'), { kind: 'health' });
  });
  test('POST /api/shop/session → createShopSession', () => {
    assert.deepEqual(matchRoute('POST', '/api/shop/session'), { kind: 'createShopSession' });
  });
  test('GET /api/shop/session → null', () => {
    assert.equal(matchRoute('GET', '/api/shop/session'), null);
  });
  test('POST /api/kiosk-device-token → createKioskDeviceToken', () => {
    assert.deepEqual(matchRoute('POST', '/api/kiosk-device-token'), {
      kind: 'createKioskDeviceToken',
      permission: 'inventory:manage',
    });
  });
  test('GET /api/transactions → listTransactions', () => {
    assert.deepEqual(matchRoute('GET', '/api/transactions'), {
      kind: 'listTransactions',
      permission: 'sale:view_transactions',
    });
  });
  test('POST /api/transactions → createKioskTransaction', () => {
    assert.deepEqual(matchRoute('POST', '/api/transactions'), { kind: 'createKioskTransaction' });
  });
});

// ── POST /api/shop/session ─────────────────────────────────────────────────────

describe('POST /api/shop/session', () => {
  const req = (body) => ({
    method: 'POST',
    path: '/api/shop/session',
    authorization: undefined,
    internalSecret: undefined,
    body,
  });

  test('valid storeId → 201 with token and expiresAt', async () => {
    const res = await handle(req({ storeId: 'org/store-1' }), makeDeps());
    assert.equal(res.status, 201);
    assert.ok(typeof res.body.token === 'string' && res.body.token.split('.').length === 3);
    assert.ok(typeof res.body.expiresAt === 'string');
  });

  test('missing storeId → 400', async () => {
    const res = await handle(req({}), makeDeps());
    assert.equal(res.status, 400);
  });

  test('null body → 400', async () => {
    const res = await handle(req(undefined), makeDeps());
    assert.equal(res.status, 400);
  });

  test('token is verifiable and grants inventory viewing', async () => {
    const res = await handle(req({ storeId: 'org/store-1' }), makeDeps());
    const claims = verifySessionToken(res.body.token, SECRET, NOW);
    assert.ok(claims !== null);
    assert.equal(claims.type, 'shop-session');
    assert.equal(claims.operatorId, 'org/store-1');
    assert.deepEqual(claims.permissions, ['inventory:view']);
  });

  test('shop-session token can list products', async () => {
    const deps = makeDeps();
    await deps.products.create({
      id: 'p1',
      name: 'Coffee',
      price: 2.5,
      category: 'Drinks',
      stock: 3,
      description: 'Fresh coffee',
      createdAt: new Date(NOW * 1000).toISOString(),
      updatedAt: new Date(NOW * 1000).toISOString(),
    });
    const session = await handle(req({ storeId: 'org/store-1' }), deps);
    const res = await handle(
      {
        method: 'GET',
        path: '/api/products',
        authorization: `Bearer ${session.body.token}`,
        internalSecret: undefined,
        body: undefined,
      },
      deps
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 1);
    assert.equal(res.body.products[0].id, 'p1');
  });

  test('expiresAt is the ISO form of the token exp claim', async () => {
    const res = await handle(req({ storeId: 'org/store-1' }), makeDeps());
    const claims = verifySessionToken(res.body.token, SECRET, NOW);
    assert.ok(claims !== null);
    assert.equal(res.body.expiresAt, new Date((NOW + 3600) * 1000).toISOString());
  });

  // The limiter's buckets are module-level, so these keys are unique to this
  // test — every other test here shares the 'unknown' bucket.
  test('rate limit is per client key: one client is capped, another is not', async () => {
    const deps = makeDeps();
    const from = (clientKey) => ({ ...req({ storeId: 'org/store-1' }), clientKey });
    for (let i = 0; i < 20; i += 1) {
      const ok = await handle(from('203.0.113.10-rate-limit-test'), deps);
      assert.equal(ok.status, 201, `request ${i + 1} should be allowed`);
    }
    const limited = await handle(from('203.0.113.10-rate-limit-test'), deps);
    assert.equal(limited.status, 429);
    const other = await handle(from('203.0.113.11-rate-limit-test'), deps);
    assert.equal(other.status, 201);
  });
});

// ── POST /api/kiosk-device-token ───────────────────────────────────────────────

describe('POST /api/kiosk-device-token', () => {
  const req = (auth, body) => ({
    method: 'POST',
    path: '/api/kiosk-device-token',
    authorization: auth,
    internalSecret: undefined,
    body,
  });

  test('valid staff token + terminalId → 201 with token', async () => {
    const token = staffToken(['inventory:manage']);
    const res = await handle(req(`Bearer ${token}`, { terminalId: 'term-abc' }), makeDeps());
    assert.equal(res.status, 201);
    assert.ok(typeof res.body.token === 'string');
  });

  test('no auth → 401', async () => {
    const res = await handle(req(undefined, { terminalId: 'term-abc' }), makeDeps());
    assert.equal(res.status, 401);
  });

  test('missing terminalId → 400', async () => {
    const token = staffToken(['inventory:manage']);
    const res = await handle(req(`Bearer ${token}`, {}), makeDeps());
    assert.equal(res.status, 400);
  });

  test('device token has type=kiosk-device', async () => {
    const token = staffToken(['inventory:manage']);
    const res = await handle(req(`Bearer ${token}`, { terminalId: 'term-abc' }), makeDeps());
    const claims = verifySessionToken(res.body.token, SECRET, NOW);
    assert.ok(claims !== null);
    assert.equal(claims.type, 'kiosk-device');
    assert.equal(claims.operatorId, 'term-abc');
  });

  test('staff token without MANAGE_INVENTORY → 403', async () => {
    const token = staffToken(['transactions:view']); // wrong permission
    const res = await handle(req(`Bearer ${token}`, { terminalId: 'term-abc' }), makeDeps());
    assert.equal(res.status, 403);
  });
});

// ── POST /api/transactions ─────────────────────────────────────────────────────

describe('POST /api/transactions', () => {
  const req = (auth, body) => ({
    method: 'POST',
    path: '/api/transactions',
    authorization: auth,
    internalSecret: undefined,
    body,
  });

  test('kiosk-device token + valid body → 201 with transaction', async () => {
    const token = deviceToken();
    const res = await handle(req(`Bearer ${token}`, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 201);
    assert.equal(res.body.transaction.type, 'kiosk-sale');
    assert.equal(res.body.transaction.paymentMethod, 'cash');
  });

  test('shop-session token + valid body → 201', async () => {
    const token = shopToken();
    const res = await handle(req(`Bearer ${token}`, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 201);
  });

  test('anonymous (signed-in) customer body → 201 with customerId', async () => {
    const token = deviceToken();
    const body = { ...VALID_TX_BODY, customerId: 'cust-123', customerEmail: 'a@b.com' };
    const res = await handle(req(`Bearer ${token}`, body), makeDeps());
    assert.equal(res.status, 201);
    assert.equal(res.body.transaction.customerId, 'cust-123');
  });

  test('no token → 401', async () => {
    const res = await handle(req(undefined, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 401);
  });

  test('staff token (no type claim) → 401', async () => {
    const token = staffToken(['sale:process']);
    const res = await handle(req(`Bearer ${token}`, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 401);
  });

  test('expired kiosk-device token → 401', async () => {
    const expiredToken = signToken(
      { sub: 'terminal-1', type: 'kiosk-device', tenantId: 'tenant-1', exp: NOW - 1 },
      SECRET
    );
    const res = await handle(req(`Bearer ${expiredToken}`, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 401);
  });

  test('wrong secret → 401', async () => {
    const badToken = signToken(
      { sub: 'terminal-1', type: 'kiosk-device', tenantId: 'tenant-1', exp: FUTURE },
      'wrong-secret-at-least-32-characters-x'
    );
    const res = await handle(req(`Bearer ${badToken}`, VALID_TX_BODY), makeDeps());
    assert.equal(res.status, 401);
  });

  test('missing paymentMethod → 400', async () => {
    const token = deviceToken();
    const { paymentMethod: _, ...body } = VALID_TX_BODY;
    const res = await handle(req(`Bearer ${token}`, body), makeDeps());
    assert.equal(res.status, 400);
  });

  test('empty items array → 400', async () => {
    const token = deviceToken();
    const res = await handle(req(`Bearer ${token}`, { ...VALID_TX_BODY, items: [] }), makeDeps());
    assert.equal(res.status, 400);
  });

  test('no body → 400', async () => {
    const token = deviceToken();
    const res = await handle(req(`Bearer ${token}`, undefined), makeDeps());
    assert.equal(res.status, 400);
  });

  test('transaction is persisted to store', async () => {
    const deps = makeDeps();
    const token = deviceToken();
    await handle(req(`Bearer ${token}`, VALID_TX_BODY), deps);
    const all = await deps.transactions.list();
    assert.equal(all.length, 1);
    assert.equal(all[0].type, 'kiosk-sale');
  });
});

// ── GET /api/health ────────────────────────────────────────────────────────────

describe('GET /api/health', () => {
  test('lists new endpoints in health response', async () => {
    const res = await handle(
      {
        method: 'GET',
        path: '/api/health',
        authorization: undefined,
        internalSecret: undefined,
        body: undefined,
      },
      makeDeps()
    );
    assert.equal(res.status, 200);
    assert.ok('createShopSession' in res.body.endpoints);
    assert.ok('createKioskDeviceToken' in res.body.endpoints);
    assert.ok('createTransaction' in res.body.endpoints);
  });
});

// ── POST /api/products/:id/image ───────────────────────────────────────────────

describe('POST /api/products/:id/image', () => {
  const BOUNDARY = 'TestBoundary1234';
  const CONTENT_TYPE = `multipart/form-data; boundary=${BOUNDARY}`;

  /** Build a minimal multipart/form-data body with a single `image` part. */
  function buildMultipart(imageMime, imageBytes) {
    const enc = new TextEncoder();
    const header =
      `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n` +
      `Content-Type: ${imageMime}\r\n` +
      `\r\n`;
    const footer = `\r\n--${BOUNDARY}--\r\n`;
    const headerBytes = enc.encode(header);
    const footerBytes = enc.encode(footer);
    const result = new Uint8Array(headerBytes.length + imageBytes.length + footerBytes.length);
    result.set(headerBytes, 0);
    result.set(imageBytes, headerBytes.length);
    result.set(footerBytes, headerBytes.length + imageBytes.length);
    return result;
  }

  /** A tiny 4-byte "fake JPEG" payload — real signature bytes aren't checked server-side. */
  const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

  function makeProduct(id = 'prod-img-1') {
    return {
      id,
      name: 'Test Product',
      price: 1.5,
      category: 'test',
      stock: 10,
      description: '',
      createdAt: new Date(NOW * 1000).toISOString(),
      updatedAt: new Date(NOW * 1000).toISOString(),
    };
  }

  async function seedProduct(deps, product = makeProduct()) {
    await deps.products.create(product);
    return product;
  }

  function req(productId, rawBody, contentType, auth) {
    return {
      method: 'POST',
      path: `/api/products/${productId}/image`,
      authorization: auth,
      internalSecret: undefined,
      body: undefined,
      rawBody,
      contentType,
    };
  }

  test('happy path — authenticated upload with valid JPEG multipart → 200 + imageUrl', async () => {
    const deps = makeDeps({ imageStore: new MemoryImageStore() });
    const product = await seedProduct(deps);
    const token = staffToken(['inventory:manage']);
    const body = buildMultipart('image/jpeg', FAKE_JPEG);

    const res = await handle(req(product.id, body, CONTENT_TYPE, `Bearer ${token}`), deps);

    assert.equal(res.status, 200);
    assert.ok(
      typeof res.body.imageUrl === 'string' && res.body.imageUrl.length > 0,
      `imageUrl should be a non-empty string, got: ${JSON.stringify(res.body.imageUrl)}`
    );
    assert.ok(
      res.body.imageUrl.startsWith('data:image/jpeg;base64,'),
      `imageUrl should start with data:image/jpeg;base64,`
    );

    // imageUrl should be written back to the product document
    const updated = await deps.products.read(product.id);
    assert.equal(updated.document.imageUrl, res.body.imageUrl);
  });

  test('401 for unauthenticated call', async () => {
    const deps = makeDeps({ imageStore: new MemoryImageStore() });
    await seedProduct(deps);
    const body = buildMultipart('image/jpeg', FAKE_JPEG);

    const res = await handle(req('prod-img-1', body, CONTENT_TYPE, undefined), deps);
    assert.equal(res.status, 401);
  });

  test('404 for unknown product id', async () => {
    const deps = makeDeps({ imageStore: new MemoryImageStore() });
    const token = staffToken(['inventory:manage']);
    const body = buildMultipart('image/jpeg', FAKE_JPEG);

    const res = await handle(req('does-not-exist', body, CONTENT_TYPE, `Bearer ${token}`), deps);
    assert.equal(res.status, 404);
  });

  test('413 for body exceeding 2 MiB', async () => {
    const deps = makeDeps({ imageStore: new MemoryImageStore() });
    await seedProduct(deps);
    const token = staffToken(['inventory:manage']);
    // Build a payload that is 2 MiB + 1 byte — the handler checks rawBody.length
    const oversized = new Uint8Array(2_097_153);
    const body = buildMultipart('image/jpeg', oversized);

    const res = await handle(req('prod-img-1', body, CONTENT_TYPE, `Bearer ${token}`), deps);
    assert.equal(res.status, 413);
  });

  test('415 for non-image content type in multipart part', async () => {
    const deps = makeDeps({ imageStore: new MemoryImageStore() });
    await seedProduct(deps);
    const token = staffToken(['inventory:manage']);
    const body = buildMultipart('text/plain', new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]));

    const res = await handle(req('prod-img-1', body, CONTENT_TYPE, `Bearer ${token}`), deps);
    assert.equal(res.status, 415);
  });
});

// ── POST /api/mercadopago/preference ──────────────────────────────────────────

/** Minimal valid card-token payload from the MP Brick. */
const VALID_MP_BODY = {
  formData: {
    token: 'card-token-abc123',
    issuer_id: '24',
    payment_method_id: 'visa',
    transaction_amount: 99.99,
    installments: 1,
    payer: {
      email: 'buyer@example.com',
      identification: { type: 'DNI', number: '12345678' },
    },
  },
  amount: 99.99,
};

/** Build a fake fetch that returns the given status and JSON body. */
function fakeFetch(status, body) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
}

describe('POST /api/mercadopago/preference', () => {
  test('503 when mpAccessToken is empty', async () => {
    const deps = makeDeps({ mpAccessToken: '' });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: VALID_MP_BODY,
      },
      deps
    );
    assert.equal(res.status, 503);
  });

  test('400 when body is missing', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, {}) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: undefined,
      },
      deps
    );
    assert.equal(res.status, 400);
  });

  test('400 when formData is absent', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, {}) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { amount: 10 },
      },
      deps
    );
    assert.equal(res.status, 400);
  });

  test('400 when token field is missing from formData', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, {}) });
    const badBody = { ...VALID_MP_BODY, formData: { ...VALID_MP_BODY.formData, token: '' } };
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: badBody,
      },
      deps
    );
    assert.equal(res.status, 400);
  });

  test('200 + { id, status } on approved payment', async () => {
    const mpResult = { id: 123456, status: 'approved' };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, mpResult) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: VALID_MP_BODY,
      },
      deps
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.id, '123456');
    assert.equal(res.body.status, 'approved');
  });

  test('200 + pending status forwarded as-is', async () => {
    const mpResult = { id: 999, status: 'pending' };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, mpResult) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: VALID_MP_BODY,
      },
      deps
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'pending');
  });

  test('502 when MP upstream returns non-2xx', async () => {
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      fetch: fakeFetch(422, { message: 'invalid token' }),
    });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: VALID_MP_BODY,
      },
      deps
    );
    assert.equal(res.status, 502);
  });

  test('502 when fetch throws (network error)', async () => {
    const throwingFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: throwingFetch });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: VALID_MP_BODY,
      },
      deps
    );
    assert.equal(res.status, 502);
  });

  test('GET /api/mercadopago/preference → 404', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN' });
    const res = await handle(
      {
        method: 'GET',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: undefined,
      },
      deps
    );
    assert.equal(res.status, 404);
  });

  // ── Wallet mode ──────────────────────────────────────────────────────────────

  test('wallet mode: 200 + { id, initPoint } on successful preference creation', async () => {
    const prefResult = { id: 'pref-123', init_point: 'https://mp.com/checkout/pref-123' };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, prefResult) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 49.99 },
      },
      deps
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.id, 'pref-123');
    assert.equal(res.body.initPoint, 'https://mp.com/checkout/pref-123');
  });

  test('wallet mode: 400 when amount is missing', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, {}) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet' },
      },
      deps
    );
    assert.equal(res.status, 400);
  });

  test('wallet mode: 502 when MP preferences endpoint returns non-2xx', async () => {
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      fetch: fakeFetch(400, { message: 'bad request' }),
    });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 10 },
      },
      deps
    );
    assert.equal(res.status, 502);
  });

  test('wallet mode: 502 when fetch throws', async () => {
    const throwingFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: throwingFetch });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 10 },
      },
      deps
    );
    assert.equal(res.status, 502);
  });

  test('wallet mode: custom title is forwarded to MP preference', async () => {
    let capturedBody = null;
    const capturingFetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ id: 'p1', init_point: 'https://mp.com/p1' }),
        text: async () => '',
      };
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: capturingFetch });
    await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 25, title: 'Table 5 order' },
      },
      deps
    );
    assert.ok(capturedBody.items[0].title === 'Table 5 order', 'title should be forwarded');
  });

  test('wallet mode: mpCurrencyId is forwarded to MP preference items', async () => {
    let capturedBody = null;
    const capturingFetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ id: 'p2', init_point: 'https://mp.com/p2' }),
        text: async () => '',
      };
    };
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      mpCurrencyId: 'MXN',
      fetch: capturingFetch,
    });
    await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 99 },
      },
      deps
    );
    assert.equal(capturedBody.items[0].currency_id, 'MXN', 'currency_id should match mpCurrencyId');
  });

  test('wallet mode: default ARS currency is used when mpCurrencyId is ARS', async () => {
    let capturedBody = null;
    const capturingFetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ id: 'p3', init_point: 'https://mp.com/p3' }),
        text: async () => '',
      };
    };
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      mpCurrencyId: 'ARS',
      fetch: capturingFetch,
    });
    await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 50 },
      },
      deps
    );
    assert.equal(capturedBody.items[0].currency_id, 'ARS', 'currency_id should be ARS');
  });

  test('wallet mode: back_urls use appBaseUrl', async () => {
    let capturedBody = null;
    const capturingFetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ id: 'p4', init_point: 'https://mp.com/p4' }),
        text: async () => '',
      };
    };
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      appBaseUrl: 'https://my-pos.example.com',
      fetch: capturingFetch,
    });
    await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 10 },
      },
      deps
    );
    assert.equal(capturedBody.back_urls.success, 'https://my-pos.example.com/payment/success');
    assert.equal(capturedBody.back_urls.failure, 'https://my-pos.example.com/payment/failure');
    assert.equal(capturedBody.back_urls.pending, 'https://my-pos.example.com/payment/pending');
  });

  test('wallet mode: preference expires 30 minutes after creation', async () => {
    let capturedBody = null;
    const capturingFetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ id: 'p5', init_point: 'https://mp.com/p5' }),
        text: async () => '',
      };
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: capturingFetch });
    await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 10 },
      },
      deps
    );
    assert.equal(capturedBody.expires, true);
    assert.equal(capturedBody.expiration_date_from, new Date(NOW * 1000).toISOString());
    assert.equal(capturedBody.expiration_date_to, new Date((NOW + 30 * 60) * 1000).toISOString());
  });

  test('wallet mode: auto_return only over HTTPS', async () => {
    const bodies = [];
    const capturingFetch = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return {
        ok: true,
        json: async () => ({ id: 'p6', init_point: 'https://mp.com/p6' }),
        text: async () => '',
      };
    };
    for (const appBaseUrl of ['http://localhost:4200', 'https://pos.example.com']) {
      const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', appBaseUrl, fetch: capturingFetch });
      await handle(
        {
          method: 'POST',
          path: '/api/mercadopago/preference',
          authorization: undefined,
          internalSecret: undefined,
          body: { mode: 'wallet', amount: 10 },
        },
        deps
      );
    }
    assert.equal(bodies[0].auto_return, undefined);
    assert.equal(bodies[1].auto_return, 'approved');
  });

  test('wallet mode: response carries both the preference id and the external reference', async () => {
    const prefResult = {
      id: 'pref-9',
      init_point: 'https://mp.com/pref-9',
      external_reference: 'ext-9',
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, prefResult) });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference',
        authorization: undefined,
        internalSecret: undefined,
        body: { mode: 'wallet', amount: 10 },
      },
      deps
    );
    assert.equal(res.body.id, 'pref-9');
    assert.equal(res.body.externalReference, 'ext-9');
  });
});

// ── POST /api/mercadopago/preference/:externalReference/cancel ───────────────

describe('POST /api/mercadopago/preference/:externalReference/cancel', () => {
  /**
   * A fake MP that answers by URL + method, records every call, and lets each
   * test pick the preference owner, the payments found, and which calls fail.
   * Every test uses its own external reference: the route's per-reference rate
   * limiter is module state and would otherwise leak between tests.
   */
  function fakeMp({ owner, payments = [], failOn = () => false, reread = {} }) {
    const calls = [];
    const fetch = async (url, init = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });
      const reply = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (failOn(url, method)) return reply(500, { message: 'upstream exploded' });
      if (url.includes('/checkout/preferences/')) {
        return method === 'GET'
          ? reply(200, { id: 'pref-1', init_point: 'x', external_reference: owner })
          : reply(200, { id: 'pref-1' });
      }
      if (url.includes('/v1/payments/search')) return reply(200, { results: payments });
      const paymentId = url.split('/').pop();
      if (method === 'PUT') return reply(200, { id: Number(paymentId), status: 'cancelled' });
      return reply(200, reread[paymentId] ?? { id: Number(paymentId), status: 'cancelled' });
    };
    return { fetch, calls };
  }

  const cancelReq = (ref, body = { preferenceId: 'pref-1' }) => ({
    method: 'POST',
    path: `/api/mercadopago/preference/${encodeURIComponent(ref)}/cancel`,
    authorization: undefined,
    internalSecret: undefined,
    body,
  });

  const writes = (calls) => calls.filter((c) => c.method === 'PUT');

  test('503 when mpAccessToken is empty', async () => {
    const res = await handle(cancelReq('ext-503'), makeDeps({ mpAccessToken: '' }));
    assert.equal(res.status, 503);
  });

  test('approved payment short-circuits: answers approved and writes nothing', async () => {
    const mp = fakeMp({
      owner: 'ext-approved',
      payments: [
        { id: 11, status: 'pending' },
        { id: 12, status: 'approved' },
      ],
    });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    const res = await handle(cancelReq('ext-approved'), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'approved', paymentId: '12' });
    assert.equal(writes(mp.calls).length, 0, 'no payment cancelled, preference not expired');
  });

  test('pending and in_process payments are cancelled; final ones are left alone', async () => {
    const mp = fakeMp({
      owner: 'ext-pending',
      payments: [
        { id: 21, status: 'pending' },
        { id: 22, status: 'in_process' },
        { id: 23, status: 'rejected' },
      ],
    });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    const res = await handle(cancelReq('ext-pending'), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'cancelled' });
    const paymentPuts = writes(mp.calls).filter((c) => c.url.includes('/v1/payments/'));
    assert.deepEqual(
      paymentPuts.map((c) => c.url),
      ['https://api.mercadopago.com/v1/payments/21', 'https://api.mercadopago.com/v1/payments/22']
    );
    assert.ok(paymentPuts.every((c) => c.body.status === 'cancelled'));
  });

  test('the preference is expired as of now, after ownership is checked', async () => {
    const mp = fakeMp({ owner: 'ext-expire' });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    const res = await handle(cancelReq('ext-expire'), deps);
    assert.equal(res.status, 200);
    assert.equal(mp.calls[0].method, 'GET');
    assert.equal(mp.calls[0].url, 'https://api.mercadopago.com/checkout/preferences/pref-1');
    const expire = writes(mp.calls).find((c) => c.url.includes('/checkout/preferences/pref-1'));
    assert.ok(expire, 'preference PUT was sent');
    assert.deepEqual(expire.body, {
      expires: true,
      expiration_date_to: new Date(NOW * 1000).toISOString(),
    });
  });

  test('idempotent: a repeat call answers cancelled again', async () => {
    const mp = fakeMp({ owner: 'ext-repeat', payments: [{ id: 31, status: 'cancelled' }] });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    const first = await handle(cancelReq('ext-repeat'), deps);
    const second = await handle(cancelReq('ext-repeat'), deps);
    assert.deepEqual(first.body, { status: 'cancelled' });
    assert.deepEqual(second.body, { status: 'cancelled' });
    assert.equal(
      writes(mp.calls).filter((c) => c.url.includes('/v1/payments/')).length,
      0,
      'an already-cancelled payment is not PUT again'
    );
  });

  test('400 and no writes when the preference belongs to another reference', async () => {
    const mp = fakeMp({ owner: 'someone-else', payments: [{ id: 41, status: 'pending' }] });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    const res = await handle(cancelReq('ext-mismatch'), deps);
    assert.equal(res.status, 400);
    assert.equal(writes(mp.calls).length, 0);
    assert.equal(mp.calls.length, 1, 'stops after the ownership read');
  });

  test('400 on a missing or malformed preferenceId / reference, before any MP call', async () => {
    const mp = fakeMp({ owner: 'ext-bad' });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    for (const request of [
      cancelReq('ext-bad', {}),
      cancelReq('ext-bad', { preferenceId: 42 }),
      cancelReq('ext-bad', { preferenceId: '../../v1/payments' }),
      cancelReq('ext bad'),
    ]) {
      const res = await handle(request, deps);
      assert.equal(res.status, 400);
    }
    assert.equal(mp.calls.length, 0);
  });

  test('502 when MP fails at any step', async () => {
    const steps = [
      (url, method) => url.includes('/checkout/preferences/') && method === 'GET',
      (url) => url.includes('/v1/payments/search'),
      (url, method) => url.includes('/checkout/preferences/') && method === 'PUT',
    ];
    for (const [i, failOn] of steps.entries()) {
      const ref = `ext-502-${i}`;
      const mp = fakeMp({ owner: ref, failOn });
      const res = await handle(
        cancelReq(ref),
        makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch })
      );
      assert.equal(res.status, 502, `step ${i}`);
    }
  });

  test('502 when fetch throws', async () => {
    const throwingFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const res = await handle(
      cancelReq('ext-throw'),
      makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: throwingFetch })
    );
    assert.equal(res.status, 502);
  });

  test('a payment approved between search and cancel is reported approved', async () => {
    const mp = fakeMp({
      owner: 'ext-race',
      payments: [{ id: 51, status: 'pending' }],
      failOn: (url, method) => url.endsWith('/v1/payments/51') && method === 'PUT',
      reread: { 51: { id: 51, status: 'approved' } },
    });
    const res = await handle(
      cancelReq('ext-race'),
      makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch })
    );
    assert.deepEqual(res.body, { status: 'approved', paymentId: '51' });
    assert.equal(
      writes(mp.calls).filter((c) => c.url.includes('/checkout/preferences/')).length,
      0,
      'a paid preference is not expired'
    );
  });

  test('502 when a payment cannot be cancelled and is still pending', async () => {
    const mp = fakeMp({
      owner: 'ext-stuck',
      payments: [{ id: 61, status: 'pending' }],
      failOn: (url, method) => url.endsWith('/v1/payments/61') && method === 'PUT',
      reread: { 61: { id: 61, status: 'pending' } },
    });
    const res = await handle(
      cancelReq('ext-stuck'),
      makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch })
    );
    assert.equal(res.status, 502);
  });

  test('429 after too many cancels for one reference', async () => {
    const mp = fakeMp({ owner: 'ext-flood' });
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: mp.fetch });
    let last;
    for (let i = 0; i < 11; i++) last = await handle(cancelReq('ext-flood'), deps);
    assert.equal(last.status, 429);
  });

  test('only POST is routed', async () => {
    const res = await handle(
      { ...cancelReq('ext-get'), method: 'GET' },
      makeDeps({ mpAccessToken: 'TEST_TOKEN' })
    );
    assert.equal(res.status, 404);
  });
});

// ── GET /api/mercadopago/preference/:id ──────────────────────────────────────

describe('GET /api/mercadopago/preference/:id', () => {
  const req = (id) => ({
    method: 'GET',
    path: `/api/mercadopago/preference/${encodeURIComponent(id)}`,
    authorization: undefined,
    internalSecret: undefined,
    body: undefined,
  });

  test('503 when mpAccessToken is empty', async () => {
    const deps = makeDeps({ mpAccessToken: '' });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 503);
  });

  test('200 + approved status when MP returns an approved payment', async () => {
    const mpResult = { results: [{ status: 'approved' }], paging: { total: 1 } };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, mpResult) });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'approved');
  });

  test('200 + not_found when MP returns empty results', async () => {
    const mpResult = { results: [], paging: { total: 0 } };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, mpResult) });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'not_found');
  });

  test('200 + pending status forwarded', async () => {
    const mpResult = { results: [{ status: 'pending' }] };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: fakeFetch(200, mpResult) });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'pending');
  });

  test('502 when MP payments search returns non-2xx', async () => {
    const deps = makeDeps({
      mpAccessToken: 'TEST_TOKEN',
      fetch: fakeFetch(403, { message: 'forbidden' }),
    });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 502);
  });

  test('502 when fetch throws (network error)', async () => {
    const throwingFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: throwingFetch });
    const res = await handle(req('pref-123'), deps);
    assert.equal(res.status, 502);
  });

  test('POST /api/mercadopago/preference/:id → 404 (only GET allowed on this path)', async () => {
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN' });
    const res = await handle(
      {
        method: 'POST',
        path: '/api/mercadopago/preference/pref-123',
        authorization: undefined,
        internalSecret: undefined,
        body: {},
      },
      deps
    );
    assert.equal(res.status, 404);
  });

  test('preference id is URL-decoded from the path segment', async () => {
    let capturedUrl = null;
    const capturingFetch = async (url) => {
      capturedUrl = url;
      return {
        ok: true,
        json: async () => ({ results: [{ status: 'approved' }] }),
        text: async () => '',
      };
    };
    const deps = makeDeps({ mpAccessToken: 'TEST_TOKEN', fetch: capturingFetch });
    await handle(req('pref-abc/xyz'), deps);
    // The preference id should be in the MP search URL
    assert.ok(capturedUrl.includes('pref-abc'), 'preference id should be in the search URL');
  });
});

// ── Sale-event markers and oversell on the catalogue (#357) ─────────────────────

describe('product documents carrying sale-event state (#357)', () => {
  const OVERSOLD = {
    id: 'oats',
    name: 'Oats',
    price: 2,
    category: 'feed',
    stock: 0,
    description: '',
    createdAt: '2026-10-05T12:00:00.000Z',
    updatedAt: '2026-10-05T12:00:00.000Z',
    eventMarkers: { 'evt-1': { quantity: 3, appliedAt: '2026-10-05T12:00:00.000Z' } },
    oversold: true,
    oversoldQuantity: 2,
  };
  const call = (method, path, body) => ({
    method,
    path,
    authorization: `Bearer ${staffToken(['inventory:manage', 'inventory:view'])}`,
    internalSecret: undefined,
    body,
  });

  test('never exposes eventMarkers, but does show the oversell to staff', async () => {
    const deps = makeDeps({ products: new MemoryStore([OVERSOLD]) });

    const res = await handle(call('GET', '/api/products'), deps);

    const list = Array.isArray(res.body) ? res.body : res.body.products;
    const [oats] = list;
    assert.equal('eventMarkers' in oats, false);
    assert.equal(oats.oversold, true);
    assert.equal(oats.oversoldQuantity, 2);
  });

  test('a PUT keeps eventMarkers, so a replayed sale event cannot apply twice', async () => {
    const products = new MemoryStore([OVERSOLD]);

    const res = await handle(
      call('PUT', '/api/products/oats', { name: 'Oats', price: 2, category: 'feed', stock: 10 }),
      makeDeps({ products })
    );

    assert.equal(res.status, 200);
    assert.deepEqual((await products.read('oats')).document.eventMarkers, OVERSOLD.eventMarkers);
  });

  test('a PUT restock clears the oversell', async () => {
    const products = new MemoryStore([OVERSOLD]);

    await handle(
      call('PUT', '/api/products/oats', { name: 'Oats', price: 2, category: 'feed', stock: 10 }),
      makeDeps({ products })
    );

    const stored = (await products.read('oats')).document;
    assert.equal(stored.oversold, undefined);
    assert.equal(stored.oversoldQuantity, undefined);
  });

  test('a PATCH of stock clears the oversell and keeps the markers', async () => {
    const products = new MemoryStore([OVERSOLD]);

    await handle(call('PATCH', '/api/products/oats', { stock: 6 }), makeDeps({ products }));

    const stored = (await products.read('oats')).document;
    assert.equal(stored.stock, 6);
    assert.equal(stored.oversold, undefined);
    assert.deepEqual(stored.eventMarkers, OVERSOLD.eventMarkers);
  });

  test('a PATCH that leaves stock alone keeps the oversell flag', async () => {
    const products = new MemoryStore([OVERSOLD]);

    await handle(call('PATCH', '/api/products/oats', { price: 3 }), makeDeps({ products }));

    assert.equal((await products.read('oats')).document.oversold, true);
  });
});

// ── Catalogue delta read: GET /api/products?since=&limit= ───────────────────────

describe('GET /api/products — delta mode', () => {
  const product = (id, extra = {}) => ({
    id,
    name: `Product ${id}`,
    price: 2,
    category: 'feed',
    stock: 5,
    description: '',
    createdAt: '2026-10-05T12:00:00.000Z',
    updatedAt: '2026-10-05T12:00:00.000Z',
    ...extra,
  });
  const get = (query) => ({
    method: 'GET',
    path: '/api/products',
    query,
    authorization: `Bearer ${staffToken(['inventory:view'])}`,
    internalSecret: undefined,
  });

  test('without `since` the full list is returned exactly as before', async () => {
    const deps = makeDeps({ products: new MemoryStore([product('a'), product('b')]) });

    const res = await handle(get(undefined), deps);

    assert.equal(res.status, 200);
    assert.equal(res.body.count, 2);
    assert.equal(res.body.products.length, 2);
    assert.equal('cursor' in res.body, false, 'the legacy shape must not grow new fields');
    assert.equal('more' in res.body, false);
  });

  test('from "0" it returns the catalogue with a cursor', async () => {
    const deps = makeDeps({ products: new MemoryStore([product('a'), product('b')]) });

    const res = await handle(get('since=0'), deps);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.products.map((p) => p.id).sort(), ['a', 'b']);
    assert.equal(typeof res.body.cursor, 'string');
    assert.equal(res.body.more, false);
    assert.equal(res.body.count, 2);
  });

  test('an unchanged catalogue costs an empty page when the cursor is handed back', async () => {
    const deps = makeDeps({ products: new MemoryStore([product('a')]) });
    const first = await handle(get('since=0'), deps);

    const again = await handle(get(`since=${first.body.cursor}`), deps);

    assert.equal(again.status, 200);
    assert.deepEqual(again.body.products, []);
    assert.equal(again.body.count, 0);
    assert.equal(again.body.cursor, first.body.cursor, 'nothing new: the cursor must not move');
  });

  test('returns only what changed after the cursor', async () => {
    const products = new MemoryStore([product('a'), product('b')]);
    const deps = makeDeps({ products });
    const first = await handle(get('since=0'), deps);
    const revision = await products.read('b');
    await products.write({ ...revision.document, price: 9 }, revision.rev);

    const res = await handle(get(`since=${first.body.cursor}`), deps);

    assert.deepEqual(
      res.body.products.map((p) => [p.id, p.price]),
      [['b', 9]]
    );
  });

  test('pages by limit and says when more remain', async () => {
    const deps = makeDeps({
      products: new MemoryStore([product('a'), product('b'), product('c')]),
    });

    const one = await handle(get('since=0&limit=2'), deps);
    assert.equal(one.body.products.length, 2);
    assert.equal(one.body.more, true);

    const two = await handle(get(`since=${one.body.cursor}&limit=2`), deps);
    assert.equal(two.body.products.length, 1);
    assert.equal(two.body.more, false);
  });

  test('never exposes server-owned markers', async () => {
    const deps = makeDeps({
      products: new MemoryStore([
        product('a', {
          eventMarkers: { 'evt-1': { quantity: 1, appliedAt: '2026-10-05T12:00:00.000Z' } },
          checkoutMarkers: { 'chk-1': { quantity: 1 } },
        }),
      ]),
    });

    const [a] = (await handle(get('since=0'), deps)).body.products;

    assert.equal('eventMarkers' in a, false);
    assert.equal('checkoutMarkers' in a, false);
  });

  test('still requires inventory:view', async () => {
    const deps = makeDeps();

    const res = await handle(
      { ...get('since=0'), authorization: `Bearer ${staffToken(['sale:process'])}` },
      deps
    );

    assert.equal(res.status, 403);
  });

  for (const [label, query] of [
    ['a cursor with illegal characters', 'since=not%20a%20cursor!'],
    ['an empty cursor', 'since='],
    ['an over-long cursor', `since=${'a'.repeat(1025)}`],
    ['a zero limit', 'since=0&limit=0'],
    ['a negative limit', 'since=0&limit=-5'],
    ['a fractional limit', 'since=0&limit=1.5'],
    ['a non-numeric limit', 'since=0&limit=abc'],
    ['a limit above the cap', 'since=0&limit=1001'],
    ['a repeated cursor', 'since=0&since=1'],
  ]) {
    test(`rejects ${label} with a generic 400`, async () => {
      const res = await handle(get(query), makeDeps({ products: new MemoryStore([product('a')]) }));

      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'Invalid request' });
    });
  }

  test('a limit with no cursor is a 400, not a silent full read', async () => {
    const res = await handle(get('limit=10'), makeDeps());

    assert.equal(res.status, 400);
  });

  test('a store failure propagates, so the server answers with its generic 502', async () => {
    // `server.ts` catches what `handle` throws and replies "The API is unavailable."
    // without the message. Nothing here may swallow it into a 200 with an empty page,
    // which a till would read as "the catalogue is unchanged".
    const products = new MemoryStore();
    products.changes = async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:5984');
    };

    await assert.rejects(handle(get('since=0'), makeDeps({ products })), /ECONNREFUSED/);
  });

  test('a cursor the store refuses is a generic 400', async () => {
    // Letters pass the shape check; the store is what knows it never issued this one.
    const res = await handle(get('since=abc_def-123'), makeDeps());

    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'Invalid request' });
  });
});

// ── storeFactory — per-org Cloudant isolation (#431) ─────────────────────────

describe('storeFactory', () => {
  /**
   * A request that uses a staff JWT carrying 'tenant-acme'.
   * When a storeFactory is wired into deps, the route handler should read/write
   * from the per-org stores returned by the factory, not the global ones.
   */
  test('GET /api/products routes reads to the per-org store, not the global store', async () => {
    const globalProducts = new MemoryStore();
    const orgProducts = new MemoryStore();

    // Seed global store — should NOT appear in the response.
    await globalProducts.create({
      id: 'global-prod',
      name: 'Global',
      price: 1,
      category: 'misc',
      stock: 10,
      description: '',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    });

    // Seed org-scoped store — should appear.
    await orgProducts.create({
      id: 'org-prod',
      name: 'OrgProduct',
      price: 5,
      category: 'misc',
      stock: 3,
      description: '',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    });

    const deps = makeDeps({
      products: globalProducts,
      storeFactory: (tenantId) => ({
        products: tenantId === 'tenant-acme' ? orgProducts : new MemoryStore(),
        transactions: new MemoryStore(),
      }),
    });

    const token = staffToken(['inventory:view'], 'tenant-acme');
    const res = await handle(
      {
        method: 'GET',
        path: '/api/products',
        authorization: `Bearer ${token}`,
        internalSecret: undefined,
        body: undefined,
      },
      deps
    );

    assert.equal(res.status, 200);
    const ids = res.body.products.map((p) => p.id);
    assert.ok(ids.includes('org-prod'), 'org-scoped product must be present');
    assert.ok(!ids.includes('global-prod'), 'global product must NOT be present');
  });

  test('falls back to global stores when storeFactory is absent', async () => {
    const globalProducts = new MemoryStore();
    await globalProducts.create({
      id: 'fallback-prod',
      name: 'Fallback',
      price: 1,
      category: 'misc',
      stock: 5,
      description: '',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    });

    const deps = makeDeps({ products: globalProducts }); // no storeFactory
    const token = staffToken(['inventory:view'], 'some-tenant');
    const res = await handle(
      {
        method: 'GET',
        path: '/api/products',
        authorization: `Bearer ${token}`,
        internalSecret: undefined,
        body: undefined,
      },
      deps
    );

    assert.equal(res.status, 200);
    assert.ok(res.body.products.some((p) => p.id === 'fallback-prod'));
  });
});

// ── GET /api/org/:slug — public org bootstrap (#434) ─────────────────────────

describe('GET /api/org/:slug', () => {
  const orgReq = (slug) => ({
    method: 'GET',
    path: `/api/org/${slug}`,
    authorization: undefined,
    internalSecret: undefined,
    body: undefined,
  });

  test('503 when orgs store is not configured', async () => {
    const res = await handle(orgReq('acme'), makeDeps()); // no orgs store
    assert.equal(res.status, 503);
  });

  test('404 when org is not found', async () => {
    const orgs = new MemoryStore();
    const res = await handle(orgReq('unknown'), makeDeps({ orgs }));
    assert.equal(res.status, 404);
  });

  test('200 returns orgId, name, and plan', async () => {
    const orgs = new MemoryStore();
    await orgs.create({ id: 'acme', orgId: 'acme', name: 'Acme Corp', plan: 'pro' });
    const res = await handle(orgReq('acme'), makeDeps({ orgs }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { orgId: 'acme', name: 'Acme Corp', plan: 'pro' });
  });

  test('plan defaults to "starter" when absent from the doc', async () => {
    const orgs = new MemoryStore();
    await orgs.create({ id: 'legacy', orgId: 'legacy', name: 'Legacy Org' });
    const res = await handle(orgReq('legacy'), makeDeps({ orgs }));
    assert.equal(res.status, 200);
    assert.equal(res.body.plan, 'starter');
  });

  test('no auth token required', async () => {
    // Passes no Authorization header; should still work.
    const orgs = new MemoryStore();
    await orgs.create({ id: 'openorg', orgId: 'openorg', name: 'Open', plan: 'starter' });
    const res = await handle(orgReq('openorg'), makeDeps({ orgs }));
    assert.equal(res.status, 200);
  });
});
