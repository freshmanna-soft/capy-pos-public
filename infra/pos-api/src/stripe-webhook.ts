/**
 * POST /api/webhooks/stripe — Stripe billing webhook handler.
 *
 * Verifies the Stripe-Signature header using HMAC-SHA256 (the same algorithm
 * Stripe's official SDK uses), then processes subscription events to update
 * the org's plan in Cloudant.
 *
 * ## Signature verification
 *
 * Stripe computes `HMAC(SHA256, "<timestamp>.<rawBody>", webhookSecret)`.
 * The `Stripe-Signature` header carries:
 *   `t=<timestamp>,v1=<hex>,v1=<hex>,...`
 *
 * We reproduce the same HMAC and do a constant-time comparison to avoid
 * timing side-channels.  The body must be the raw bytes from the wire, not a
 * re-serialised JSON object.
 *
 * ## Event types handled
 *
 * | Event | Action |
 * |---|---|
 * | `customer.subscription.updated` | write `plan` from `metadata.capy_plan` |
 * | `invoice.paid`                   | write `plan` from `metadata.capy_plan` |
 *
 * Both events carry the org id in `metadata.capy_pos_org_id`.  Set this in
 * the Stripe dashboard when creating subscriptions so the webhook can route
 * to the right Cloudant document.
 *
 * ## Error handling
 *
 * Any missing/invalid field returns 400.  Signature failure returns 401.
 * Unrecognised event types return 200 (Stripe expects a 2xx for events it
 * considers delivered; a 4xx would trigger retries for unhandled types).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DocumentStore, StoredDocument } from '../../shared/src/document-store.ts';
import type { ApiRequest, ApiResponse } from './api.ts';

/** The shape stored in the orgs Cloudant database. */
export interface OrgDocument extends StoredDocument {
  /** Same as `id` — the org identifier provisioned at first login. */
  readonly orgId: string;
  /** Display name. */
  readonly name: string;
  /** Subscription plan. Absent on legacy records; treated as `'starter'`. */
  readonly plan?: PlanTier;
}

export type PlanTier = 'starter' | 'pro' | 'suite' | 'enterprise';

const KNOWN_PLANS = new Set<PlanTier>(['starter', 'pro', 'suite', 'enterprise']);

function isPlanTier(value: unknown): value is PlanTier {
  return typeof value === 'string' && KNOWN_PLANS.has(value as PlanTier);
}

/** Tolerance window for the Stripe timestamp check (5 minutes). */
const TIMESTAMP_TOLERANCE_S = 300;

/**
 * Reconstruct and verify the `Stripe-Signature` header.
 *
 * Returns `true` when the payload is authentic; `false` on any failure
 * (missing header, bad signature, stale timestamp).
 */
function verifyStripeSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  secret: string,
  nowSeconds: number
): boolean {
  if (!signatureHeader || !secret) return false;

  // Parse `t=<ts>,v1=<hex>,...`
  const pairs: Record<string, string[]> = {};
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!pairs[key]) pairs[key] = [];
    pairs[key]!.push(val);
  }

  const timestampStr = pairs['t']?.[0];
  if (!timestampStr) return false;
  const timestamp = Number(timestampStr);
  if (!Number.isFinite(timestamp)) return false;

  // Reject payloads older than the tolerance window (replay protection).
  if (Math.abs(nowSeconds - timestamp) > TIMESTAMP_TOLERANCE_S) return false;

  const v1Signatures = pairs['v1'] ?? [];
  if (v1Signatures.length === 0) return false;

  const signingInput = `${timestampStr}.${Buffer.from(rawBody).toString('utf8')}`;
  const expected = createHmac('sha256', secret).update(signingInput).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');

  for (const sig of v1Signatures) {
    const sigBuffer = Buffer.from(sig, 'utf8');
    if (sigBuffer.length === expectedBuffer.length && timingSafeEqual(sigBuffer, expectedBuffer)) {
      return true;
    }
  }
  return false;
}

export interface StripeWebhookDeps {
  readonly orgs: DocumentStore<OrgDocument>;
  readonly stripeWebhookSecret: string;
  readonly nowSeconds: () => number;
}

/**
 * Handle `POST /api/webhooks/stripe`.
 *
 * Called from `api.ts`'s `handle()` before the staff-auth boundary (Stripe
 * does not hold a staff JWT).
 */
export async function receiveStripeWebhook(
  request: ApiRequest,
  deps: StripeWebhookDeps
): Promise<ApiResponse> {
  if (!deps.stripeWebhookSecret) {
    return { status: 503, body: { error: 'Stripe webhooks are not configured.' } };
  }

  const rawBody = request.rawBody;
  if (!rawBody || rawBody.length === 0) {
    return { status: 400, body: { error: 'Missing request body.' } };
  }

  const stripeSignature = request.stripeSignature;

  if (
    !verifyStripeSignature(rawBody, stripeSignature, deps.stripeWebhookSecret, deps.nowSeconds())
  ) {
    return { status: 401, body: { error: 'Invalid Stripe signature.' } };
  }

  let event: unknown;
  try {
    event = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'Body must be JSON.' } };
  }

  const ev = event as Record<string, unknown>;
  const type = ev['type'];
  if (type !== 'customer.subscription.updated' && type !== 'invoice.paid') {
    // Unknown event type — acknowledge without processing.
    return { status: 200, body: { received: true } };
  }

  const data = (ev['data'] as Record<string, unknown> | undefined)?.['object'];
  if (typeof data !== 'object' || data === null) {
    return { status: 400, body: { error: 'Missing event data.object.' } };
  }
  const meta = (data as Record<string, unknown>)['metadata'];
  if (typeof meta !== 'object' || meta === null) {
    return { status: 400, body: { error: 'Missing metadata on Stripe object.' } };
  }
  const metadata = meta as Record<string, unknown>;

  const orgId = metadata['capy_pos_org_id'];
  const plan = metadata['capy_plan'];

  if (typeof orgId !== 'string' || orgId.length === 0) {
    return { status: 400, body: { error: 'Missing capy_pos_org_id in metadata.' } };
  }
  if (!isPlanTier(plan)) {
    return {
      status: 400,
      body: { error: `Invalid capy_plan "${String(plan)}". Must be starter|pro|suite|enterprise.` },
    };
  }

  // Read → update → write (compare-and-swap).
  const existing = await deps.orgs.read(orgId);
  if (existing === null) {
    // Org not found — this can happen if Stripe fires before the first login.
    // Store a minimal document so the plan is preserved.
    const doc: OrgDocument = { id: orgId, orgId, name: '', plan };
    await deps.orgs.create(doc);
    return { status: 200, body: { received: true } };
  }

  const updated: OrgDocument = { ...existing.document, plan };
  const outcome = await deps.orgs.write(updated, existing.rev);
  if (outcome === 'conflict') {
    // Concurrent modification — Stripe will retry; that is the right behaviour.
    return { status: 409, body: { error: 'Concurrent modification; please retry.' } };
  }

  return { status: 200, body: { received: true } };
}
