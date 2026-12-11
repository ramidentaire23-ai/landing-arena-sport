'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { fixture, input, signedOrderPost } = require('./helpers');
const { createApp } = require('../server');
const { solvePow } = require('../server/security');
const { normalizePhone } = require('../server/domain');

test('type-confusion payloads on /api/orders/receipt and /api/orders return 400/413/422 and never 503', async t => {
  const f = await fixture({ env: { ORDER_POW_DIFFICULTY: '4' } });
  t.after(f.close);
  const server = createApp({ service: f.service, env: { CRON_SECRET: 'test-secret', ORDER_POW_DIFFICULTY: '4' }, background: () => {} }).listen(0);
  t.after(() => new Promise(r => server.close(r)));
  const base = 'http://localhost:' + server.address().port;

  const badJson = await fetch(base + '/api/orders/receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"orderId":'
  });
  assert.equal(badJson.status, 400);

  for (const rawBody of ['[]', '["x"]', 'null', '123', '"hello"']) {
    for (const route of ['/api/orders/receipt', '/api/orders']) {
      const res = await fetch(base + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: rawBody
      });
      assert.equal(res.status, 400);
    }
  }

  const huge = await fetch(base + '/api/orders/receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'a'.repeat(30000) })
  });
  assert.equal(huge.status, 413);

  const validUuid = randomUUID();
  const validToken = randomBytes(32).toString('base64url');
  for (const payload of [
    { orderId: ['x'], receiptToken: validToken },
    { orderId: [validUuid], receiptToken: validToken },
    { orderId: { toString: 1 }, receiptToken: validToken },
    { orderId: 12345, receiptToken: validToken },
    { orderId: validUuid, receiptToken: ['x'] },
    { orderId: validUuid, receiptToken: { toString: 1 } }
  ]) {
    const res = await fetch(base + '/api/orders/receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(res.status, 422);
  }

  for (const payload of [{}, { orderId: null, receiptToken: null }, { orderId: validUuid, receiptToken: validToken }]) {
    const res = await fetch(base + '/api/orders/receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(res.status, 404);
  }

  for (const badFields of [
    { phone: { toString: 1 } },
    { variantId: { toString: 1 } },
    { wilayaId: { valueOf: 1, toString: 1 } },
    { clientName: '<img src=x onerror=alert(1)>' },
    { deliveryType: 'home', communeZip: '16001', address: '<script>alert(1)</script>' }
  ]) {
    const ch = await (await fetch(base + '/api/orders/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: '{}'
    })).json();
    const candidate = input({ ...badFields, idempotencyKey: ch.orderId });
    const powPhone = normalizePhone(candidate.phone) || '0660000001';
    const powNonce = solvePow(ch.challengeToken, powPhone, ch.difficulty);
    const res = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        ...candidate,
        challengeToken: ch.challengeToken,
        powNonce,
        attribution: { observedAt: { valueOf: 1, toString: 1 } }
      })
    });
    assert.equal(res.status, 422);
  }
});

test('POST /api/orders blocks missing Origin, cross-site requests, missing PoW, and client-chosen orderIds', async t => {
  const f = await fixture({ env: { ORDER_POW_DIFFICULTY: '4' } });
  t.after(f.close);
  const server = createApp({
    service: f.service,
    env: { VERCEL: '1', VERCEL_ENV: 'production', ORDER_POW_DIFFICULTY: '4' },
    background: () => {}
  }).listen(0);
  t.after(() => new Promise(r => server.close(r)));
  const port = server.address().port;
  const localBase = 'http://localhost:' + port;
  const origin = 'https://localhost:' + port;

  const noOrigin = await fetch(localBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-real-ip': '198.51.100.10' },
    body: JSON.stringify(input())
  });
  assert.equal(noOrigin.status, 403);

  const crossSite = await fetch(localBase + '/api/orders/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'x-real-ip': '198.51.100.10' },
    body: '{}'
  });
  assert.equal(crossSite.status, 403);

  const noChallenge = await fetch(localBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-real-ip': '198.51.100.10' },
    body: JSON.stringify(input())
  });
  assert.equal(noChallenge.status, 403);

  const ch = await (await fetch(localBase + '/api/orders/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-real-ip': '198.51.100.10' },
    body: '{}'
  })).json();
  const forgedBody = input({ idempotencyKey: randomUUID() });
  const powNonce = solvePow(ch.challengeToken, normalizePhone(forgedBody.phone), ch.difficulty);
  const forgedRes = await fetch(localBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-real-ip': '198.51.100.10' },
    body: JSON.stringify({ ...forgedBody, challengeToken: ch.challengeToken, powNonce })
  });
  assert.equal(forgedRes.status, 403);

  const rightBody = input({ idempotencyKey: ch.orderId });
  const rightPow = solvePow(ch.challengeToken, normalizePhone(rightBody.phone), ch.difficulty);
  const wrongIpRes = await fetch(localBase + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-real-ip': '198.51.100.99' },
    body: JSON.stringify({ ...rightBody, challengeToken: ch.challengeToken, powNonce: rightPow })
  });
  assert.equal(wrongIpRes.status, 403);
  assert.equal(f.calls.length, 0);
});

test('per-IP and per-phone token buckets throttle bursts with 429 + Retry-After and record spike alerts', async t => {
  const webhookAlerts = [];
  const env = {
    VERCEL: '1',
    VERCEL_ENV: 'production',
    CRON_SECRET: 'secret-metrics',
    ORDER_POW_DIFFICULTY: '2',
    ORDER_RATE_IP_PER_MIN: '3',
    ORDER_RATE_IP_PER_15M: '5',
    ORDER_RATE_PHONE_PER_15M: '2',
    ALERT_SPIKE_THRESHOLD: '2',
    ALERT_WEBHOOK_URL: 'https://alerts.example/hook'
  };
  const f = await fixture({
    env,
    fetcher: async (url, opts) => {
      if (String(url) === 'https://alerts.example/hook') {
        webhookAlerts.push(JSON.parse(opts.body));
        return new Response('ok', { status: 200 });
      }
      throw new Error('UNEXPECTED_FETCH');
    }
  });
  t.after(f.close);
  const server = createApp({ service: f.service, env, background: () => {} }).listen(0);
  t.after(() => new Promise(r => server.close(r)));
  const base = 'http://localhost:' + server.address().port;
  const origin = 'https://localhost:' + server.address().port;

  const statuses = [];
  let retryAfterHeader = null;
  for (let i = 1; i <= 6; i++) {
    const phone = '055100000' + i;
    const res = await signedOrderPost(
      base,
      { clientName: 'RateBot ' + i, phone },
      { Origin: origin, 'x-real-ip': '203.0.113.50' }
    );
    statuses.push(res.status);
    if (res.status === 429) retryAfterHeader = res.headers.get('retry-after');
  }
  assert.deepEqual(statuses, [201, 201, 201, 429, 429, 429]);
  assert.ok(Number(retryAfterHeader) >= 1);
  assert.equal(f.calls.length, 3);

  const phoneStatuses = [];
  for (let i = 1; i <= 3; i++) {
    const res = await signedOrderPost(
      base,
      { clientName: 'PhoneSpam ' + i, phone: '0662111222' },
      { Origin: origin, 'x-real-ip': '203.0.113.' + (100 + i) }
    );
    phoneStatuses.push(res.status);
  }
  assert.deepEqual(phoneStatuses, [201, 201, 429]);

  const metricsRes = await fetch(base + '/api/internal/metrics', {
    headers: { Authorization: 'Bearer secret-metrics' }
  });
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.ok(metrics.security.active_alert_buckets >= 1);
  assert.equal(metrics.security.total_blocked_requests, 4);
  assert.equal(webhookAlerts.length, 1);
});

test('short-window duplicate order content guard blocks repeat identical orders with fresh challenges', async t => {
  const env = { VERCEL: '1', VERCEL_ENV: 'production', ORDER_POW_DIFFICULTY: '2', ORDER_DEDUP_WINDOW_SEC: '600' };
  const f = await fixture({ env });
  t.after(f.close);
  const server = createApp({ service: f.service, env, background: () => {} }).listen(0);
  t.after(() => new Promise(r => server.close(r)));
  const base = 'http://localhost:' + server.address().port;
  const origin = 'https://localhost:' + server.address().port;

  const first = await signedOrderPost(
    base,
    { clientName: 'Amine Client', phone: '0552333444' },
    { Origin: origin, 'x-real-ip': '198.51.100.77' }
  );
  assert.equal(first.status, 201);

  const duplicate = await signedOrderPost(
    base,
    { clientName: 'Amine Client', phone: '0552333444' },
    { Origin: origin, 'x-real-ip': '198.51.100.78' }
  );
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, 'DUPLICATE_ORDER_RECENT');
  assert.equal(f.calls.length, 1);
});
