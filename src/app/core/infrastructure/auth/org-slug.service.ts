import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { ORG_SLUG } from './org-slug.token';
import { environment } from '../../../../environments/environment';

/**
 * The public response shape from `GET /api/org/:slug` (#434).
 *
 * Deliberately minimal — no user data, only what the browser needs to
 * show a branded login screen.
 */
export interface OrgBootstrapConfig {
  readonly orgId: string;
  readonly name: string;
  readonly plan: 'starter' | 'pro' | 'suite' | 'enterprise';
}

/**
 * Resolves org-level bootstrap config from the subdomain slug.
 *
 * Used in `app.config.ts`'s `provideAppInitializer` chain: when a slug is
 * detected in the URL (from subdomain or `?org=` param), this service
 * fetches the org's public config from `GET /api/org/:slug` and stores it
 * for the rest of the boot sequence to use.
 *
 * In single-tenant mode (no slug), no network request is made and the service
 * is a no-op.
 */
@Injectable({ providedIn: 'root' })
export class OrgSlugService {
  private readonly orgSlug = inject(ORG_SLUG);
  private readonly http = inject(HttpClient);

  private _config: OrgBootstrapConfig | null = null;

  /** The resolved org config, or `null` in single-tenant mode. */
  get config(): OrgBootstrapConfig | null {
    return this._config;
  }

  /** The slug extracted from the URL, or `null` in single-tenant mode. */
  get slug(): string | null {
    return this.orgSlug;
  }

  /**
   * Fetch and cache the org config.  Called once from `app.config.ts`'s
   * initializer chain, before routing resolves.  Safe to call multiple times
   * (no-ops if already resolved).
   */
  async resolve(): Promise<void> {
    if (!this.orgSlug || this._config !== null) return;

    const url = `${environment.apiUrl.replace(/\/api$/, '')}/api/org/${encodeURIComponent(this.orgSlug)}`;
    try {
      this._config = await firstValueFrom(this.http.get<OrgBootstrapConfig>(url));
    } catch {
      // Network error or org not found — stay in single-tenant mode and let
      // the boot sequence continue. The login screen will show the default
      // branding, which is better than a blank error page.
      console.warn(
        `[org-slug] Failed to fetch config for org slug "${this.orgSlug}". Continuing in single-tenant mode.`
      );
    }
  }
}

export function initializeOrgSlug(): Promise<void> {
  return inject(OrgSlugService).resolve();
}
