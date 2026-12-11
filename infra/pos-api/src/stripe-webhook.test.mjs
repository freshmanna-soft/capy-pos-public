/**
 * Unit tests for stripe-webhook.ts.
 *
 * All tests run in-process with no network: the Cloudant store is a MemoryStore
 * and the HMAC is computed locally.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { receiveStripeWebhook } from './stripe-webhook.ts';
import { MemoryStore } from '../../shared/src/document-store.ts';

const SECRET = 'whsec_test_secret_at_least_32_chars_long';
const NOW = 1_700_000_000; // fixed epoch seconds

/** Build a Stripe-Signature header for a given body and timestamp. */
function stripeHeader(body, timestamp = NOW) {
  const signingInput = `${timestamp}.${body}`;
  const sig = createHmac('sha256', SECRET).update(signingInput).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

/** Build a minimal receiveStripeWebhook deps object. */
function makeDeps(overrides = {}) {
  return {
    orgs: new MemoryStore(),
    stripeWebhookSecret: SECRET,
    nowSeconds: () => NOW,
    ...overrides,
  };
}

/** Build a minimal valid Stripe event payload. */
function makeBody(type = 'customer.subscription.updated', orgId = 'org-acme', plan = 'pro') {
  return JSON.stringify({
    type,
    data: {
      object: {
        metadata: {
          capy_pos_org_id: orgId,
          capy_plan: plan,
        },
      },
    },
  });
}

/** Build a minimal valid ApiRequest for the stripe webhook. */
function makeRequest(body, overrides = {}) {
  const rawBody = new TextEncoder().encode(body);
  return {
    method: 'POST',
    path: '/api/webhooks/stripe',
    authorization: undefined,
    internalSecret: undefined,
    body: undefined,
    rawBody,
    stripeSignature: stripeHeader(body),
    ...overrides,
  };
}

// ── POST /api/webhooks/stripe ──────────────────────────────────────────────────

describe('POST /api/webhooks/stripe', () => {
  test('503 when stripeWebhookSecret is empty', async () => {
    const body = makeBody();
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, makeDeps({ stripeWebhookSecret: '' }));
    assert.equal(res.status, 503);
  });

  test('400 when rawBody is absent', async () => {
    const req = { ...makeRequest(makeBody()), rawBody: undefined };
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 400);
  });

  test('401 on invalid signature', async () => {
    const body = makeBody();
    const req = makeRequest(body, { stripeSignature: 't=1700000000,v1=badhex' });
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 401);
  });

  test('401 when timestamp is too old', async () => {
    const body = makeBody();
    const staleTimestamp = NOW - 400; // 400 s > 300 s tolerance
    const req = makeRequest(body, {
      stripeSignature: stripeHeader(body, staleTimestamp),
    });
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 401);
  });

  test('200 for unrecognised event type (Stripe expects 2xx)', async () => {
    const body = JSON.stringify({ type: 'payment_intent.created', data: { object: {} } });
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { received: true });
  });

  test('400 when capy_pos_org_id is missing', async () => {
    const body = JSON.stringify({
      type: 'invoice.paid',
      data: { object: { metadata: { capy_plan: 'pro' } } },
    });
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 400);
  });

  test('400 when capy_plan is an invalid value', async () => {
    const body = JSON.stringify({
      type: 'invoice.paid',
      data: { object: { metadata: { capy_pos_org_id: 'org-1', capy_plan: 'diamond' } } },
    });
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, makeDeps());
    assert.equal(res.status, 400);
  });

  test('creates an org document when org does not yet exist', async () => {
    const deps = makeDeps();
    const body = makeBody('customer.subscription.updated', 'org-new', 'pro');
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, deps);
    assert.equal(res.status, 200);
    const org = await deps.orgs.read('org-new');
    assert.ok(org !== null);
    assert.equal(org.document.plan, 'pro');
  });

  test('updates the plan on an existing org document', async () => {
    const deps = makeDeps();
    await deps.orgs.create({
      id: 'org-existing',
      orgId: 'org-existing',
      name: 'Acme',
      plan: 'starter',
    });

    const body = makeBody('invoice.paid', 'org-existing', 'suite');
    const req = makeRequest(body);
    const res = await receiveStripeWebhook(req, deps);
    assert.equal(res.status, 200);
    const org = await deps.orgs.read('org-existing');
    assert.ok(org !== null);
    assert.equal(org.document.plan, 'suite');
  });

  test('handles all four valid plan tiers', async () => {
    for (const plan of ['starter', 'pro', 'suite', 'enterprise']) {
      const deps = makeDeps();
      const body = makeBody('invoice.paid', `org-${plan}`, plan);
      const req = makeRequest(body);
      const res = await receiveStripeWebhook(req, deps);
      assert.equal(res.status, 200, `plan ${plan} should return 200`);
      const org = await deps.orgs.read(`org-${plan}`);
      assert.equal(org?.document.plan, plan);
    }
  });
});
