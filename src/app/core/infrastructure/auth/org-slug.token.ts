import { InjectionToken } from '@angular/core';

/**
 * The org slug extracted from the URL at boot time.
 *
 * Sources (checked in order):
 *
 * 1. **Subdomain** — `acme.freshmanna.com` → `'acme'`.
 *    Requires a wildcard `*.freshmanna.com` CNAME in DNS and in the Code Engine
 *    custom-domain configuration (#434).  Any single-label subdomain that is not
 *    `www` is treated as an org slug; `localhost` and `app` are reserved names
 *    that map to `null` (no slug detected).
 *
 * 2. **Query parameter** — `?org=acme` (dev fallback).
 *    Used during local development or when wildcard DNS is unavailable.
 *    Has priority over the subdomain only when explicitly present.
 *
 * Returns `null` when neither source yields a valid slug, which means the app
 * is running in single-tenant mode — the default for the initial deployment.
 */
export const ORG_SLUG = new InjectionToken<string | null>('ORG_SLUG', {
  providedIn: 'root',
  factory: () => resolveOrgSlug(globalThis.location?.href ?? ''),
});

/** Reserved hostnames that must never be treated as org slugs. */
const RESERVED_SUBDOMAINS = new Set(['www', 'app', 'api', 'admin', 'mail', 'localhost']);

/**
 * Extract the org slug from an absolute URL.
 *
 * Exported so it can be unit-tested without a real browser context.
 */
export function resolveOrgSlug(href: string): string | null {
  try {
    const url = new URL(href);

    // 1. Query param takes priority (dev fallback, easy to override in e2e tests).
    const orgParam = url.searchParams.get('org');
    if (orgParam && /^[a-z0-9-]{1,63}$/.test(orgParam)) {
      return orgParam;
    }

    // 2. Subdomain: `acme.freshmanna.com` → `['acme', 'freshmanna', 'com']`
    const parts = url.hostname.split('.');
    if (parts.length >= 3) {
      const sub = parts[0] ?? '';
      if (sub.length > 0 && !RESERVED_SUBDOMAINS.has(sub) && /^[a-z0-9-]{1,63}$/.test(sub)) {
        return sub;
      }
    }
  } catch {
    // Malformed href — no slug.
  }
  return null;
}
