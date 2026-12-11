import {
  ApplicationConfig,
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
  inject,
  provideAppInitializer,
} from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withInterceptors, HTTP_INTERCEPTORS } from '@angular/common/http';

import { routes } from '@app/app.routes';
import { DexieDatabase } from '@core/infrastructure/database/dexie-database.service';
import {
  REPOSITORY_PROVIDERS,
  TRANSACTION_REPOSITORY,
} from '@core/infrastructure/factories/repository.factory';
import { VISION_PROVIDERS } from '@core/infrastructure/vision/vision.factory';
import { CLERK_AGENT_PROVIDERS } from '@core/infrastructure/agent/clerk-agent.factory';
import { INVENTORY_AGENT_PROVIDERS } from '@app/agents/inventory/infrastructure';
import { SALES_AGENT_PROVIDERS } from '@app/agents/sales/infrastructure';
import { PAYMENT_AGENT_PROVIDER } from '@app/agents/payment/infrastructure/payment-agent.provider';
import { AgentRegistry } from '@app/agents/agent.registry';
import { SyncService, SyncSessionCredentialService } from '@core/infrastructure/sync';
import { SyncKioskModeService } from '@core/infrastructure/sync/sync-kiosk-mode.service';
import { ProductRemoteSyncHandler } from '@core/infrastructure/sync/product-remote-sync.handler';
import { SaleRemoteSyncHandler } from '@core/infrastructure/sync/sale-remote-sync.handler';
import { AdjustStockOnSaleHandler } from '@core/application/handlers/adjust-stock-on-sale.handler';
import { AwardLoyaltyPointsHandler } from '@core/application/handlers/award-loyalty-points.handler';
import { AuditSaleHandler } from '@core/application/handlers/audit-sale.handler';
import { TelemetrySaleHandler } from '@core/application/handlers/telemetry-sale.handler';
import {
  EVENT_HANDLERS,
  OutboxDispatcherService,
} from '@core/infrastructure/messaging/outbox-dispatcher.service';
import { AUTH_PROVIDERS } from '@core/infrastructure/auth/auth.providers';
import { SessionExpiryNavigatorService } from '@core/infrastructure/auth/session-expiry-navigator.service';
import { SessionIssuer } from '@core/infrastructure/auth/session-issuer';
import { issueDevSession, shouldDevAutoLogin } from '@core/infrastructure/auth/dev-auto-login';
import { OrgSlugService } from '@core/infrastructure/auth/org-slug.service';
import { CurrentUserService } from '@core/application/auth/current-user.service';
import { ThemeService } from '@core/application/services/theme.service';
import { OtlpExporterService } from '@core/infrastructure/telemetry/otlp-exporter.service';
import { TraceContextInterceptor } from '@core/infrastructure/telemetry/trace-context.interceptor';
import { environment } from '../environments/environment';
import { MERCADOPAGO_PROVIDER } from '@core/infrastructure/payment/mercadopago.provider';
import { MERCADOPAGO_POINT_PROVIDER } from '@core/infrastructure/payment/mercadopago-point.provider';
import { PAYPAL_PROVIDER } from '@core/infrastructure/payment/paypal.provider';
import { SALE_OUTBOX } from '@core/application/ports/sale-outbox.port';
import { DexieSaleOutboxAdapter } from '@core/infrastructure/messaging/dexie-sale-outbox.adapter';

export const appConfig: ApplicationConfig = {
  providers: [
    provideZonelessChangeDetection(),
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideHttpClient(withInterceptors([])),
    {
      provide: HTTP_INTERCEPTORS,
      useClass: TraceContextInterceptor,
      multi: true,
    },
    // Resolve the org slug from the URL before anything else so the correct
    // per-org DB name is in sessionStorage before Dexie opens (#434).
    provideAppInitializer(async () => {
      const orgSlug = inject(OrgSlugService);
      await orgSlug.resolve();
    }),
    // Initialize OpenTelemetry OTLP exporter (before DB init so traces are captured early)
    provideAppInitializer(() => {
      inject(OtlpExporterService);
    }),
    provideAppInitializer(async () => {
      const db = inject(DexieDatabase);
      try {
        await db.open();
        console.log('Dexie database opened successfully');

        await db.initializeWithSeedData();
        console.log('Database initialized');

        const stats = await db.getStats();
        console.log('Database statistics:', stats);
      } catch (error) {
        console.error('Failed to initialize Dexie database:', error);
        throw error;
      }
    }),
    // Apply the persisted UI theme AFTER the DB is open so the correct
    // light/dark mode is active before the first render (avoids a flash).
    provideAppInitializer(async () => {
      const theme = inject(ThemeService);
      try {
        await theme.loadTheme();
      } catch (error) {
        // Non-fatal — falls back to the default light theme.
        console.warn('Theme load failed (using default):', error);
      }
    }),
    // Registers the effect that redirects to /login the moment a session's
    // expiry timer fires — without it, an already-open tab keeps showing a
    // protected route until the next navigation happens to re-run authGuard.
    // Its own initializer, and `inject()` called before any `await`: crossing
    // an await inside an async initializer drops the injection context
    // (NG0203), which is exactly what broke here the first time — injecting
    // it at the tail of the hydrate initializer below, after its own
    // `await currentUser.hydrate()`, failed on every route in a real browser
    // while every unit test (a synchronous TestBed injection) stayed green.
    provideAppInitializer(() => {
      inject(SessionExpiryNavigatorService);
    }),
    // Rehydrate existing session AFTER the DB is open so the JWT gateway
    // can resolve the operator record if needed. Runs before routing resolves.
    provideAppInitializer(async () => {
      const currentUser = inject(CurrentUserService);
      const db = inject(DexieDatabase);
      const issuer = inject(SessionIssuer);
      try {
        await currentUser.hydrate();
        console.log('Session hydrated:', currentUser.isAuthenticated());

        // Local development only: skip the login screen by signing in the seeded
        // admin. See shouldDevAutoLogin for the conditions that gate this.
        if (
          !currentUser.isAuthenticated() &&
          shouldDevAutoLogin({
            production: environment.production,
            allowSeededAdmin: environment.allowSeededAdmin,
            hostname: globalThis.location?.hostname ?? '',
            automated: globalThis.navigator?.webdriver === true,
          })
        ) {
          const devSession = await issueDevSession(db, issuer);
          if (devSession) {
            currentUser.setSession(devSession);
            console.log('Dev auto-login as seeded admin (localhost only)');
          }
        }
      } catch (error) {
        // Non-fatal — user will be redirected to /login by authGuard
        console.warn('Session hydration failed (will require login):', error);
      }
    }),
    provideAppInitializer(async () => {
      const registry = inject(AgentRegistry);
      try {
        console.log('Initializing agents via AgentRegistry...');

        await registry.initializeAll();
        await registry.startAll();

        const stats = registry.getStatistics();
        console.log('Agent statistics:', stats);

        const allHealthy = await registry.areAllHealthy();
        console.log('All agents healthy:', allHealthy);
      } catch (error) {
        console.error('Failed to initialize agents:', error);
        throw error;
      }
    }),
    // Repository providers with dependency injection
    ...REPOSITORY_PROVIDERS,
    // String-based token alias for PersistTransactionUseCase compatibility
    {
      provide: 'ITransactionRepository',
      useExisting: TRANSACTION_REPOSITORY,
    },
    // A sale and its SaleCompleted event, written in one Dexie transaction (#352)
    { provide: SALE_OUTBOX, useExisting: DexieSaleOutboxAdapter },
    // AI clerk recognizer — mock or Claude, chosen by environment.features.aiVision
    ...VISION_PROVIDERS,
    // AI clerk agent — the mock today; environment.features.clerkAgent selects the relay
    ...CLERK_AGENT_PROVIDERS,
    // Agent providers
    ...INVENTORY_AGENT_PROVIDERS,
    ...SALES_AGENT_PROVIDERS,
    PAYMENT_AGENT_PROVIDER,
    // MercadoPago payment adapter — no-op stub when the feature flag is off
    MERCADOPAGO_PROVIDER,
    MERCADOPAGO_POINT_PROVIDER,
    // PayPal payment adapter — no-op stub when the feature flag is off
    PAYPAL_PROVIDER,
    // Auth providers (local credential adapter — swap for Cognito in Story #42)
    ...AUTH_PROVIDERS,
    // Background sync worker (syncs local Dexie ↔ the pos-api sync backend).
    // Runs after session hydration above so a returning operator's token is already
    // resolved and the first pull goes out authorized.
    provideAppInitializer(async () => {
      const syncService = inject(SyncService);
      // Injecting this registers the effect that pushes the session token to the
      // worker on every sign-in, sign-out and re-issue (#224).
      const credential = inject(SyncSessionCredentialService);
      // Injecting this registers the router listener that sets kioskMode on the
      // worker when the user navigates to /kiosk or /shop routes, downgrading the
      // "No operator session" log from warn → info in those contexts. Read the
      // initial value too: start() may perform its first pull before navigation
      // emits an event.
      const kioskMode = inject(SyncKioskModeService);
      const apiBaseUrl = environment.apiUrl.replace('/api', '');
      syncService.start({
        apiBaseUrl,
        // Where the last applied catalogue page ended, so the first pull is a delta.
        productsCursor: await syncService.loadProductsCursor(apiBaseUrl),
        // Every backend route except the health probe requires the operator's session
        // JWT (#224) — `infra/pos-api/src/session-auth.ts` verifies it. Blank until
        // someone signs in, and the worker defers its pulls while it is.
        sessionToken: credential.token(),
        kioskMode: kioskMode.initialKioskMode,
        syncIntervalMs: 30000,
        circuitBreaker: environment.circuitBreaker,
        retry: environment.retry,
      });
    }),
    // Domain-event outbox (Epic #349). Handlers are registered here; the dispatcher
    // starts after the sync worker so the first drain finds a worker to push through,
    // and drains whatever a previous session left behind.
    { provide: EVENT_HANDLERS, useExisting: ProductRemoteSyncHandler, multi: true },
    // Takes a sale's items off stock; blocking, so checkout() waits for it (#354)
    { provide: EVENT_HANDLERS, useExisting: AdjustStockOnSaleHandler, multi: true },
    // Awards a sale's loyalty points; not blocking (#355)
    { provide: EVENT_HANDLERS, useExisting: AwardLoyaltyPointsHandler, multi: true },
    // Audit row (idempotent by event id) and payment telemetry (at most once) (#356)
    { provide: EVENT_HANDLERS, useExisting: AuditSaleHandler, multi: true },
    { provide: EVENT_HANDLERS, useExisting: TelemetrySaleHandler, multi: true },
    // Delivers each sale to POST /api/events; only with features.eventSync on (#359)
    ...(environment.features.eventSync
      ? [{ provide: EVENT_HANDLERS, useExisting: SaleRemoteSyncHandler, multi: true }]
      : []),
    provideAppInitializer(() => {
      inject(OutboxDispatcherService).start();
    }),
  ],
};
