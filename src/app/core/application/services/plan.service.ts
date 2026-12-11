import { Injectable, computed, inject } from '@angular/core';
import { KioskSettingsService } from './kiosk-settings.service';
import type { PlanTier } from './kiosk-settings.service';

/**
 * Features that are gated by plan tier.
 *
 * Add a new entry here whenever a feature needs to be restricted to paid tiers.
 * The check is a simple allowlist: each tier inherits all features of the tiers below it.
 */
export type PlanFeature =
  | 'multi_store' // more than one store per org
  | 'multi_terminal' // more than 2 terminals per store
  | 'multi_user' // more than 1 user per org
  | 'analytics_export' // CSV / PDF export from analytics
  | 'mp_point_unlimited'; // more than 1 MP Point terminal

/** Minimum plan required to use each feature. */
const FEATURE_PLAN: Record<PlanFeature, PlanTier> = {
  multi_store: 'pro',
  multi_terminal: 'pro',
  multi_user: 'pro',
  analytics_export: 'pro',
  mp_point_unlimited: 'pro',
};

/** Numeric rank so "greater than" comparisons are simple. */
const PLAN_RANK: Record<PlanTier, number> = {
  starter: 0,
  pro: 1,
  suite: 2,
  enterprise: 3,
};

/**
 * Application-layer service for plan-tier feature gating.
 *
 * Reads the current org's plan from `KioskSettingsService.activeOrg().plan`
 * (which is a Dexie-backed signal updated by `seedFromOrgId` and by the Stripe
 * webhook on the backend).  All reads are reactive: components that call
 * `canUse()` inside a template will re-render automatically when the plan changes.
 *
 * Usage:
 * ```ts
 * const plan = inject(PlanService);
 * const allowed = plan.canUse('analytics_export');
 * ```
 */
@Injectable({ providedIn: 'root' })
export class PlanService {
  private readonly settings = inject(KioskSettingsService);

  /** The active plan tier as a reactive signal. Defaults to `'starter'`. */
  readonly plan = computed<PlanTier>(() => this.settings.activeOrg().plan ?? 'starter');

  /**
   * Returns `true` when the current plan meets or exceeds the minimum tier
   * required for `feature`.
   */
  canUse(feature: PlanFeature): boolean {
    const required = FEATURE_PLAN[feature];
    return PLAN_RANK[this.plan()] >= PLAN_RANK[required];
  }

  /**
   * Signal version of `canUse` — suitable for use in `computed()` or directly
   * in Angular templates via the `signal()` read path.
   */
  canUseSignal(feature: PlanFeature) {
    return computed(() => this.canUse(feature));
  }
}
