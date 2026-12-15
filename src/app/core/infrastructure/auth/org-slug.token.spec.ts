import { TestBed } from '@angular/core/testing';
import { describe, it, expect } from 'vitest';
import { ORG_SLUG, resolveOrgSlug } from './org-slug.token';

describe('ORG_SLUG', () => {
  it('resolves the browser location when injected', () => {
    TestBed.configureTestingModule({});

    expect(TestBed.inject(ORG_SLUG)).toBe(resolveOrgSlug(globalThis.location?.href ?? ''));
  });
});

describe('resolveOrgSlug', () => {
  it('returns null for a bare domain with no subdomain', () => {
    expect(resolveOrgSlug('https://freshmanna.com/')).toBeNull();
    expect(resolveOrgSlug('https://www.freshmanna.com/')).toBeNull();
  });

  it('returns null for reserved subdomains', () => {
    expect(resolveOrgSlug('https://www.freshmanna.com/')).toBeNull();
    expect(resolveOrgSlug('https://app.freshmanna.com/')).toBeNull();
    expect(resolveOrgSlug('https://api.freshmanna.com/')).toBeNull();
    expect(resolveOrgSlug('https://admin.freshmanna.com/')).toBeNull();
  });

  it('returns null for localhost (single-label hostname)', () => {
    expect(resolveOrgSlug('http://localhost:4200/')).toBeNull();
  });

  it('extracts the org slug from a subdomain', () => {
    expect(resolveOrgSlug('https://acme.freshmanna.com/')).toBe('acme');
    expect(resolveOrgSlug('https://my-shop.freshmanna.com/')).toBe('my-shop');
  });

  it('?org= query param takes priority over the subdomain', () => {
    expect(resolveOrgSlug('https://acme.freshmanna.com/?org=betaorg')).toBe('betaorg');
  });

  it('extracts the org from ?org= with no subdomain', () => {
    expect(resolveOrgSlug('https://app.freshmanna.com/?org=testco')).toBe('testco');
  });

  it('returns null when ?org= is an invalid slug (uppercase, special chars)', () => {
    expect(resolveOrgSlug('https://app.freshmanna.com/?org=My%20Org')).toBeNull();
    expect(resolveOrgSlug('https://app.freshmanna.com/?org=ACME')).toBeNull();
  });

  it('returns null for a malformed URL', () => {
    expect(resolveOrgSlug('not-a-url')).toBeNull();
  });
});
