import { inject } from '@angular/core';
import { CanActivateFn, Router, UrlTree } from '@angular/router';
import { PlanFeature, PlanService } from '@core/application/services/plan.service';

/**
 * planGuard (functional CanActivateFn factory)
 *
 * Route-level plan-tier gate.  Stacks *after* {@link authGuard} and
 * (optionally) {@link permissionGuard}:
 *
 *   canActivate: [authGuard, planGuard('analytics_export')]
 *
 * Redirects to `/pos` on a plan violation so the user ends up somewhere
 * useful, not on an error page.
 */
export function planGuard(feature: PlanFeature): CanActivateFn {
  return (): boolean | UrlTree => {
    const plan = inject(PlanService);
    const router = inject(Router);

    if (plan.canUse(feature)) {
      return true;
    }

    // Current plan doesn't include this feature — send them to the main screen.
    return router.createUrlTree(['/pos']);
  };
}
