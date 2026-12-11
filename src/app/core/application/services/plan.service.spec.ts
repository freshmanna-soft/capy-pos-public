import { describe, it, expect } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { PlanService } from './plan.service';
import { KioskSettingsService } from './kiosk-settings.service';
import type { OrgRecord } from './kiosk-settings.service';

function stubActiveOrg(plan: OrgRecord['plan']): () => OrgRecord {
  return () => ({ orgId: 'test-org', name: 'Test', plan });
}

describe('PlanService', () => {
  function setup(plan: OrgRecord['plan']) {
    const kioskStub = {
      activeOrg: stubActiveOrg(plan),
    } as unknown as KioskSettingsService;

    TestBed.configureTestingModule({
      providers: [PlanService, { provide: KioskSettingsService, useValue: kioskStub }],
    });

    return TestBed.inject(PlanService);
  }

  it('plan() returns "starter" when plan is undefined', () => {
    const svc = setup(undefined);
    expect(svc.plan()).toBe('starter');
  });

  it('plan() returns the stored plan tier', () => {
    const svc = setup('pro');
    expect(svc.plan()).toBe('pro');
  });

  it('canUse("multi_store") is false on starter', () => {
    const svc = setup('starter');
    expect(svc.canUse('multi_store')).toBe(false);
  });

  it('canUse("multi_store") is true on pro', () => {
    const svc = setup('pro');
    expect(svc.canUse('multi_store')).toBe(true);
  });

  it('canUse("analytics_export") is true on suite', () => {
    const svc = setup('suite');
    expect(svc.canUse('analytics_export')).toBe(true);
  });

  it('enterprise can use all features', () => {
    const svc = setup('enterprise');
    const features = [
      'multi_store',
      'multi_terminal',
      'multi_user',
      'analytics_export',
      'mp_point_unlimited',
    ] as const;
    for (const f of features) {
      expect(svc.canUse(f)).toBe(true);
    }
  });

  it('starter cannot use any gated feature', () => {
    const svc = setup('starter');
    const features = [
      'multi_store',
      'multi_terminal',
      'multi_user',
      'analytics_export',
      'mp_point_unlimited',
    ] as const;
    for (const f of features) {
      expect(svc.canUse(f)).toBe(false);
    }
  });
});
