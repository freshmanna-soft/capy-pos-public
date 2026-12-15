import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeOrgSlug, OrgSlugService } from './org-slug.service';
import { ORG_SLUG } from './org-slug.token';

describe('OrgSlugService', () => {
  let service: OrgSlugService;
  let httpMock: HttpTestingController;

  function configure(slug: string | null): void {
    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
      providers: [OrgSlugService, { provide: ORG_SLUG, useValue: slug }],
    });

    service = TestBed.inject(OrgSlugService);
    httpMock = TestBed.inject(HttpTestingController);
  }

  afterEach(() => {
    httpMock.verify();
    vi.restoreAllMocks();
  });

  it('does not request org config in single-tenant mode', async () => {
    configure(null);

    await service.resolve();

    expect(service.slug).toBeNull();
    expect(service.config).toBeNull();
  });

  it('fetches and caches org config for the slug', async () => {
    configure('acme');

    const resolved = TestBed.runInInjectionContext(initializeOrgSlug);
    const request = httpMock.expectOne('http://localhost:8790/api/org/acme');
    expect(request.request.method).toBe('GET');
    request.flush({ orgId: 'org-1', name: 'Acme', plan: 'pro' });
    await resolved;

    expect(service.slug).toBe('acme');
    expect(service.config).toEqual({ orgId: 'org-1', name: 'Acme', plan: 'pro' });

    await TestBed.runInInjectionContext(initializeOrgSlug);
    httpMock.expectNone('http://localhost:8790/api/org/acme');
  });

  it('continues without org config when the lookup fails', async () => {
    configure('missing-org');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const resolved = service.resolve();
    httpMock
      .expectOne('http://localhost:8790/api/org/missing-org')
      .flush({ message: 'Not found' }, { status: 404, statusText: 'Not Found' });
    await expect(resolved).resolves.toBeUndefined();

    expect(service.config).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[org-slug] Failed to fetch config for org slug "missing-org". Continuing in single-tenant mode.'
    );
  });
});
