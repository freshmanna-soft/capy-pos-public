import { Injectable, inject, signal, computed, OnDestroy } from '@angular/core';
import { DexieDatabase } from '@core/infrastructure/database/dexie-database.service';
import { EventBusService } from '@core/infrastructure/messaging/event-bus.service';
import { EventSource, EventType, busEvent } from '@core/infrastructure/messaging/event-bus.events';
import { DomainEventType, OutboxStatus } from '@core/domain/events/domain-event';
import {
  SyncWorkerCommand,
  SyncWorkerEvent,
  SyncWorkerConfig,
  SyncStatus,
  SyncStatusReport,
  WorkerCircuitState,
  SyncedProduct,
  PushProductPayload,
  PushResult,
  PushEventPayload,
  EventAck,
  DEFAULT_SYNC_CONFIG,
} from './sync.types';
import { generateUUID } from '@core/domain/utils/uuid';

/**
 * What became of one `pushEventsAsync` request. Never a rejection: the outbox handler
 * needs to tell "the server judged these events" from "try again later" from "failed".
 */
/** The products a stored SaleCompleted payload names; none if it cannot be read. */
function saleProductIds(payload: string): string[] {
  try {
    const items = (JSON.parse(payload) as { items?: { productId?: unknown }[] }).items;
    return Array.isArray(items)
      ? items.map((item) => item?.productId).filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

export type EventPushOutcome =
  | { readonly ok: true; readonly results: readonly EventAck[] }
  | { readonly ok: false; readonly retryLater: boolean; readonly error: string };

/**
 * Error raised when an awaited push (pushUpdateAsync) fails on the server.
 * Carries the X-Ray traceId so callers can surface it to the user and to the
 * audit log for later investigation in CloudWatch/X-Ray.
 */
export class PushFailedError extends Error {
  constructor(
    message: string,
    readonly productId: string,
    readonly traceId?: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'PushFailedError';
  }
}

/**
 * Sync Service
 * Manages the background sync web worker from the Angular main thread.
 * Handles worker lifecycle, message passing, and writing synced data to Dexie.
 *
 * Architecture:
 * - Worker fetches data from AWS API (with circuit breaker + retry)
 * - Worker posts synced data back to main thread
 * - This service writes the data to local Dexie (IndexedDB)
 * - Components can observe sync status via signals
 */
@Injectable({
  providedIn: 'root',
})
export class SyncService implements OnDestroy {
  private readonly db = inject(DexieDatabase);
  private readonly eventBus = inject(EventBusService);
  private worker: Worker | null = null;
  /** `settings` row that holds the catalogue cursor for the API this till pulls from. */
  private productsCursorKey: string | null = null;
  /** Serialises page writes so a cursor is never saved ahead of an earlier page. */
  private productWrites: Promise<void> = Promise.resolve();
  /**
   * Set when a page failed to store. Later pages of the same cycle are then still
   * written (they are valid data) but not acknowledged: acknowledging one would move
   * the cursor past the page that failed and nothing would send it again.
   */
  private productsWriteFailed = false;

  // Promises awaiting a PUSH_COMPLETED result, keyed by product id.
  private readonly pendingPushes = new Map<
    string,
    { resolve: (result: PushResult) => void; reject: (error: Error) => void }
  >();

  // `pushEventsAsync` requests awaiting EVENTS_ACKED / EVENTS_FAILED, keyed by request id.
  private readonly pendingEventPushes = new Map<string, (outcome: EventPushOutcome) => void>();

  // ─── Reactive State (Signals) ───────────────────────────────────────────

  private readonly _status = signal<SyncStatus>(SyncStatus.IDLE);
  private readonly _circuitState = signal<WorkerCircuitState>(WorkerCircuitState.CLOSED);
  private readonly _lastSyncTime = signal<string | null>(null);
  private readonly _lastError = signal<string | null>(null);
  private readonly _totalSyncs = signal<number>(0);
  private readonly _totalFailures = signal<number>(0);
  private readonly _isHealthy = signal<boolean>(false);
  private readonly _productsSynced = signal<number>(0);
  private readonly _productsRevision = signal<number>(0);
  private readonly _authRejections = signal<number>(0);

  // ─── Public Computed Signals ────────────────────────────────────────────

  readonly status = this._status.asReadonly();
  readonly circuitState = this._circuitState.asReadonly();
  readonly lastSyncTime = this._lastSyncTime.asReadonly();
  readonly lastError = this._lastError.asReadonly();
  readonly totalSyncs = this._totalSyncs.asReadonly();
  readonly totalFailures = this._totalFailures.asReadonly();
  readonly isHealthy = this._isHealthy.asReadonly();
  readonly productsSynced = this._productsSynced.asReadonly();
  /**
   * Bumps every time pulled products land in Dexie. A counter rather than
   * `productsSynced`, which holds a count and so does not change — or notify —
   * when two pulls write the same number of rows. Screens that read the catalog
   * once (the customer shop) watch this to re-read it.
   */
  readonly productsRevision = this._productsRevision.asReadonly();
  /**
   * Bumps every time the API refuses the worker's credential on a pull (401). The
   * owner of that credential decides what a refusal means — the shop re-mints its
   * capability session; a staff session is left to its own expiry handling.
   */
  readonly authRejections = this._authRejections.asReadonly();

  readonly isSyncing = computed(() => this._status() === SyncStatus.SYNCING);
  readonly isCircuitOpen = computed(() => this._circuitState() === WorkerCircuitState.OPEN);
  readonly hasError = computed(() => this._lastError() !== null);

  // ─── Worker Lifecycle ───────────────────────────────────────────────────

  /**
   * The catalogue cursor saved for `apiBaseUrl`, to hand to `start()` as
   * `productsCursor`. Undefined for a till that has never synced — and when the local
   * catalogue is empty (wiped, or replaced by a backup import), because a cursor into
   * rows that are no longer here would skip them for good.
   */
  async loadProductsCursor(apiBaseUrl: string): Promise<string | undefined> {
    try {
      const row = await this.db.settings.get(this.cursorKeyFor(apiBaseUrl));
      if (!row?.value) return undefined;
      return (await this.db.products.count()) > 0 ? row.value : undefined;
    } catch (error) {
      console.error('[SyncService] Failed to read the catalogue cursor:', error);
      return undefined;
    }
  }

  private cursorKeyFor(apiBaseUrl: string): string {
    return `products.cursor:${apiBaseUrl}`;
  }

  /**
   * Start the sync worker with optional custom configuration
   */
  start(config?: Partial<SyncWorkerConfig>): void {
    if (this.worker) {
      console.warn('[SyncService] Worker already running. Stop first.');
      return;
    }

    if (typeof Worker === 'undefined') {
      console.warn('[SyncService] Web Workers not supported in this environment.');
      return;
    }

    try {
      this.worker = new Worker(new URL('./sync.worker', import.meta.url), { type: 'module' });

      this.worker.onmessage = (event: MessageEvent<SyncWorkerEvent>) => {
        this.handleWorkerEvent(event.data);
      };

      this.worker.onerror = (error: ErrorEvent) => {
        console.error('[SyncService] Worker error:', error.message);
        this._status.set(SyncStatus.FAILED);
        this._lastError.set(error.message);
      };

      // Send start command with merged config
      const finalConfig: SyncWorkerConfig = { ...DEFAULT_SYNC_CONFIG, ...config };
      this.productsCursorKey = this.cursorKeyFor(finalConfig.apiBaseUrl);
      this.postCommand({ type: 'START_SYNC', config: finalConfig });

      console.log('[SyncService] Worker started with config:', finalConfig.apiBaseUrl);
    } catch (error) {
      console.error('[SyncService] Failed to create worker:', error);
      this._lastError.set(error instanceof Error ? error.message : 'Worker creation failed');
    }
  }

  /**
   * Stop the sync worker
   */
  stop(): void {
    if (this.worker) {
      this.postCommand({ type: 'STOP_SYNC' });
      this.worker.terminate();
      this.worker = null;
      this._status.set(SyncStatus.IDLE);

      // Reject any in-flight awaited pushes so callers don't hang.
      for (const pending of this.pendingPushes.values()) {
        pending.reject(new Error('Sync worker stopped before push confirmed'));
      }
      this.pendingPushes.clear();
      for (const settle of this.pendingEventPushes.values()) {
        settle({ ok: false, retryLater: true, error: 'Sync worker stopped.' });
      }
      this.pendingEventPushes.clear();

      console.log('[SyncService] Worker stopped.');
    }
  }

  /**
   * Force an immediate sync cycle
   */
  forceSync(): void {
    this.postCommand({ type: 'FORCE_SYNC' });
  }

  /**
   * Get current sync status from worker
   */
  requestStatus(): void {
    this.postCommand({ type: 'GET_STATUS' });
  }

  /**
   * Reset the circuit breaker (e.g., after fixing network issues)
   */
  resetCircuitBreaker(): void {
    this.postCommand({ type: 'RESET_CIRCUIT_BREAKER' });
  }

  /**
   * Update worker configuration at runtime
   */
  updateConfig(config: Partial<SyncWorkerConfig>): void {
    this.postCommand({ type: 'UPDATE_CONFIG', config });
  }

  /**
   * Push products to the remote API.
   * Sends products to the worker which POSTs them individually.
   * Returns immediately — results come back via PUSH_COMPLETED event.
   */
  pushProducts(products: PushProductPayload[]): void {
    if (!products.length) {
      console.warn('[SyncService] No products to push.');
      return;
    }

    if (!this.worker) {
      console.error('[SyncService] Worker not running. Call start() first.');
      return;
    }

    console.log(`[SyncService] Queuing ${products.length} product(s) for push...`);
    this.postCommand({ type: 'PUSH_PRODUCTS', products });
  }

  /**
   * Convenience: push a single product to the API
   */
  pushProduct(product: PushProductPayload): void {
    this.pushProducts([product]);
  }

  /**
   * Update products on the remote API (partial PATCH per product).
   * Results come back via the PUSH_COMPLETED event.
   */
  pushUpdates(products: PushProductPayload[]): void {
    if (!products.length) {
      console.warn('[SyncService] No products to update.');
      return;
    }

    if (!this.worker) {
      console.error('[SyncService] Worker not running. Call start() first.');
      return;
    }

    console.log(`[SyncService] Queuing ${products.length} product update(s)...`);
    this.postCommand({ type: 'PUSH_UPDATE_PRODUCTS', products });
  }

  /**
   * Convenience: update a single product on the API
   */
  pushUpdate(product: PushProductPayload): void {
    this.pushUpdates([product]);
  }

  /**
   * Delete products on the remote API (DELETE per id).
   * Results come back via the PUSH_COMPLETED event.
   */
  pushDeletes(productIds: string[]): void {
    if (!productIds.length) {
      console.warn('[SyncService] No products to delete.');
      return;
    }

    if (!this.worker) {
      console.error('[SyncService] Worker not running. Call start() first.');
      return;
    }

    console.log(`[SyncService] Queuing ${productIds.length} product deletion(s)...`);
    this.postCommand({ type: 'PUSH_DELETE_PRODUCTS', productIds });
  }

  /**
   * Convenience: delete a single product on the API
   */
  pushDelete(productId: string): void {
    this.pushDeletes([productId]);
  }

  /**
   * Update a product on the API and resolve when the push confirms.
   * Unlike pushUpdate (fire-and-forget), this awaits the matching
   * PUSH_COMPLETED result so callers can react to success/failure.
   *
   * Resolves with the PushResult for this product; rejects if the worker
   * isn't running or the push doesn't confirm within timeoutMs.
   */
  pushUpdateAsync(product: PushProductPayload, timeoutMs = 20000): Promise<PushResult> {
    return this.awaitPush(product, 'PUSH_UPDATE_PRODUCTS', timeoutMs);
  }

  /**
   * Create-or-update a product on the API and resolve when the push confirms.
   *
   * The outbox's product handler drives this. The longer default timeout covers the
   * worst case of a POST and then a PATCH, each with its own retries.
   */
  pushUpsertAsync(product: PushProductPayload, timeoutMs = 60000): Promise<PushResult> {
    return this.awaitPush(product, 'PUSH_UPSERT_PRODUCTS', timeoutMs);
  }

  /**
   * Send outbox events to `POST /api/events` through the worker (#359) and resolve with
   * pos-api's verdict on each. Resolves rather than rejects; see `EventPushOutcome`.
   */
  pushEventsAsync(events: PushEventPayload[], timeoutMs = 60000): Promise<EventPushOutcome> {
    if (!this.worker) {
      return Promise.resolve({ ok: false, retryLater: true, error: 'Sync worker not running.' });
    }
    const requestId = generateUUID();
    return new Promise<EventPushOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingEventPushes.delete(requestId);
        // Unknown outcome: the server may have applied them. A resend is safe, since
        // it answers `duplicate`, so this is "try again", not a failure.
        resolve({
          ok: false,
          retryLater: true,
          error: `Event push timed out after ${timeoutMs}ms.`,
        });
      }, timeoutMs);
      this.pendingEventPushes.set(requestId, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      this.postCommand({ type: 'PUSH_EVENTS', requestId, events });
    });
  }

  /**
   * Check if worker is running
   */
  isRunning(): boolean {
    return this.worker !== null;
  }

  ngOnDestroy(): void {
    this.stop();
  }

  // ─── Private Methods ────────────────────────────────────────────────────

  private awaitPush(
    product: PushProductPayload,
    type: 'PUSH_UPDATE_PRODUCTS' | 'PUSH_UPSERT_PRODUCTS',
    timeoutMs: number
  ): Promise<PushResult> {
    if (!this.worker) {
      return Promise.reject(new Error('Sync worker not running. Call start() first.'));
    }

    return new Promise<PushResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPushes.delete(product.id);
        reject(new Error(`Push for product ${product.id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingPushes.set(product.id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.postCommand({ type, products: [product] });
    });
  }

  private postCommand(command: SyncWorkerCommand): void {
    if (this.worker) {
      this.worker.postMessage(command);
    }
  }

  /**
   * Resolve any pushUpdateAsync()/pushUpsertAsync() promises whose product appears in a
   * PUSH_COMPLETED result. Failed results reject; successful ones resolve.
   */
  private settlePendingPushes(results: PushResult[]): void {
    for (const result of results) {
      const pending = this.pendingPushes.get(result.productId);
      if (!pending) continue;
      this.pendingPushes.delete(result.productId);
      if (result.success) {
        pending.resolve(result);
      } else {
        pending.reject(
          new PushFailedError(
            result.error ?? `Push failed for product ${result.productId}`,
            result.productId,
            result.traceId,
            result.status
          )
        );
      }
    }
  }

  private handleWorkerEvent(event: SyncWorkerEvent): void {
    switch (event.type) {
      case 'SYNC_STARTED':
        this._status.set(SyncStatus.SYNCING);
        this.productsWriteFailed = false;
        break;

      case 'SYNC_COMPLETED':
        this._status.set(SyncStatus.SUCCESS);
        this._lastSyncTime.set(event.data.timestamp);
        this._totalSyncs.update((n) => n + 1);
        this._lastError.set(null);
        console.log('[SyncService] Sync completed:', event.data);
        this.eventBus.publish(
          busEvent(EventType.SYNC_COMPLETED, EventSource.SYNC_SERVICE, event.data, {
            priority: 'normal',
          })
        );
        break;

      case 'SYNC_FAILED':
        this._lastError.set(event.error);
        console.warn(
          `[SyncService] Sync attempt ${event.attempt}/${event.maxAttempts} failed:`,
          event.error
        );
        break;

      case 'SYNC_STATUS':
        this.applyStatusReport(event.status);
        break;

      case 'PRODUCTS_SYNCED':
        // Failures are caught and reported inside; the chain itself never rejects.
        this.productWrites = this.productWrites.then(() =>
          this.applyProductsPage(event.products, event.cursor)
        );
        break;

      case 'TRANSACTIONS_SYNCED':
        console.log(`[SyncService] ${event.count} transactions available on API.`);
        break;

      case 'CIRCUIT_STATE_CHANGED':
        this._circuitState.set(event.state);
        if (event.state === WorkerCircuitState.OPEN) {
          this._status.set(SyncStatus.CIRCUIT_OPEN);
        }
        console.log(`[SyncService] Circuit "${event.circuit}" → ${event.state}`);
        this.eventBus.publish(
          busEvent(
            EventType.CIRCUIT_STATE_CHANGED,
            EventSource.SYNC_SERVICE,
            { circuit: event.circuit, state: event.state },
            { priority: 'high' }
          )
        );
        break;

      case 'HEALTH_CHECK':
        this._isHealthy.set(event.healthy);
        console.log(
          `[SyncService] Health check: ${event.healthy ? 'OK' : 'FAILED'} (${event.apiUrl})`
        );
        break;

      case 'EVENTS_ACKED':
      case 'EVENTS_FAILED': {
        const settle = this.pendingEventPushes.get(event.requestId);
        if (!settle) break;
        this.pendingEventPushes.delete(event.requestId);
        settle(
          event.type === 'EVENTS_ACKED'
            ? { ok: true, results: event.results }
            : { ok: false, retryLater: event.retryLater, error: event.error }
        );
        break;
      }

      case 'PUSH_COMPLETED':
        console.log(
          `[SyncService] Push completed. Pushed: ${event.pushed}, Failed: ${event.failed}`
        );
        if (event.failed > 0) {
          const failed = event.results.filter((r: PushResult) => !r.success);
          const failedIds = failed.map((r: PushResult) => r.productId);
          console.warn('[SyncService] Failed to push products:', failedIds);
          this.eventBus.publish(
            busEvent(
              EventType.SYNC_PUSH_FAILED,
              EventSource.SYNC_SERVICE,
              { pushed: event.pushed, failed: event.failed, failedIds },
              {
                priority: 'high',
                metadata: { traceIds: failed.map((r: PushResult) => r.traceId).filter(Boolean) },
              }
            )
          );
        } else {
          this.eventBus.publish(
            busEvent(
              EventType.SYNC_PUSH_COMPLETED,
              EventSource.SYNC_SERVICE,
              { pushed: event.pushed },
              { priority: 'normal' }
            )
          );
        }
        this.settlePendingPushes(event.results);
        break;

      case 'AUTH_REJECTED':
        console.warn(`[SyncService] Credential rejected (${event.status}) on ${event.endpoint}.`);
        this._authRejections.update((n) => n + 1);
        break;

      case 'ERROR':
        this._status.set(SyncStatus.FAILED);
        this._lastError.set(event.error);
        this._totalFailures.update((n) => n + 1);
        console.error('[SyncService] Worker error:', event.error, event.details);
        this.eventBus.publish(
          busEvent(
            EventType.SYNC_ERROR,
            EventSource.SYNC_SERVICE,
            { error: event.error, details: event.details },
            { priority: 'critical' }
          )
        );
        break;
    }
  }

  private applyStatusReport(report: SyncStatusReport): void {
    this._status.set(report.status);
    this._circuitState.set(report.circuitState);
    this._lastError.set(report.lastError ?? null);
    if (report.lastSyncTime) {
      this._lastSyncTime.set(report.lastSyncTime);
    }
  }

  /**
   * Stores one page of the catalogue pull and, only if that succeeded, saves the
   * page's cursor and tells the worker it may start the next pull there.
   *
   * A page that fails to store leaves the cursor where it was, so the next cycle asks
   * for it again. Pages after it are still stored but not acknowledged: acknowledging
   * one would carry the cursor past the failed page. An empty page is acknowledged
   * too — the cursor can move with nothing to write (a pull that only saw deletions or
   * design docs), and not saving it would repeat that read forever.
   */
  private async applyProductsPage(pulled: SyncedProduct[], cursor?: string): Promise<void> {
    if (!(await this.writeProductsToDexie(pulled))) {
      this.productsWriteFailed = true;
      return;
    }
    // No cursor: an API that answers with the whole list. Nothing to resume from.
    if (cursor === undefined || this.productsWriteFailed) return;

    if (this.productsCursorKey) {
      try {
        await this.db.settings.put({
          id: this.productsCursorKey,
          key: this.productsCursorKey,
          value: cursor,
          updatedAt: new Date(),
        });
      } catch (error) {
        // The worker still moves on for this session; after a restart the pull simply
        // repeats from the older saved cursor, which is safe.
        console.error('[SyncService] Failed to save the catalogue cursor:', error);
      }
    }
    this.postCommand({ type: 'PRODUCTS_APPLIED', cursor });
  }

  /**
   * Write synced products from API into local Dexie database.
   * Uses bulkPut to upsert (insert or update). Resolves false when the write failed.
   *
   * Note: The AWS API returns a minimal product shape:
   *   { id, name, price, category, stock }
   * We map this to the full IProductDB schema, filling defaults for missing fields.
   * Existing local records are merged (not overwritten) to preserve local-only data.
   */
  private async writeProductsToDexie(pulled: SyncedProduct[]): Promise<boolean> {
    if (!pulled.length) return true;

    try {
      // A product with a local edit still on its way up keeps the local copy. The
      // server's row is older than that edit, and writing it here would undo the
      // edit on screen and then — because the handler reads the row when it runs —
      // push the server's own stale values back to it (Epic #349 cross-phase risk).
      const awaitingPush = await this.productsAwaitingPush(pulled.map((p) => p.id));
      const products = pulled.filter((p) => !awaitingPush.has(p.id));
      if (!products.length) return true;

      const now = new Date();
      // One read for the page instead of one per row; keeps local-only fields.
      const existingRows = await this.db.products.bulkGet(products.map((p) => p.id));
      const dbRecords = products.map((p, index) => {
        const existing = existingRows[index];

        return {
          id: p.id,
          name: p.name,
          description: p.description ?? existing?.description ?? '',
          sku: p.sku ?? existing?.sku ?? `API-${p.id}`,
          barcode: p.barcode ?? existing?.barcode,
          category: p.category,
          price: p.price,
          cost: p.cost ?? existing?.cost ?? 0,
          // API uses "stock", SyncedProduct uses "quantity" — handle both
          quantity: p.quantity ?? p.stock ?? existing?.quantity ?? 0,
          minStockLevel: p.minStockLevel ?? existing?.minStockLevel ?? 10,
          maxStockLevel: p.maxStockLevel ?? existing?.maxStockLevel,
          unit: p.unit ?? existing?.unit ?? 'piece',
          taxRate: p.taxRate ?? existing?.taxRate ?? 0.08,
          isActive: p.isActive ?? existing?.isActive ?? true,
          imageUrl: p.imageUrl ?? existing?.imageUrl,
          createdAt: p.createdAt ? new Date(p.createdAt) : (existing?.createdAt ?? now),
          updatedAt: p.updatedAt ? new Date(p.updatedAt) : now,
        };
      });

      await this.db.products.bulkPut(dbRecords);
      this._productsSynced.set(products.length);
      this._productsRevision.update((n) => n + 1);

      console.log(`[SyncService] Wrote ${products.length} products to Dexie.`);
      return true;
    } catch (error) {
      console.error('[SyncService] Failed to write products to Dexie:', error);
      return false;
    }
  }

  private async productsAwaitingPush(ids: string[]): Promise<Set<string>> {
    const unfinished = (status: OutboxStatus) =>
      status === OutboxStatus.PENDING || status === OutboxStatus.FAILED;
    const rows = await this.db.outbox.where('aggregateId').anyOf(ids).toArray();
    const awaiting = new Set(
      rows
        .filter((row) => row.type === DomainEventType.PRODUCT_UPSERTED && unfinished(row.status))
        .map((row) => row.aggregateId)
    );

    // A sale still on its way to pos-api (#359) has taken stock off locally that the
    // server has not taken off yet; writing the server's figure would undo the sale on
    // screen until the event lands. A sale event's aggregate is its transaction, so the
    // products are read from its payload. With features.eventSync off, sale events are
    // handled locally at once and never wait here, so nothing changes.
    const wanted = new Set(ids);
    const sales = await this.db.outbox
      .where('status')
      .anyOf([OutboxStatus.PENDING, OutboxStatus.FAILED])
      .toArray();
    for (const row of sales) {
      if (row.type !== DomainEventType.SALE_COMPLETED || !unfinished(row.status)) continue;
      for (const productId of saleProductIds(row.payload)) {
        if (wanted.has(productId)) awaiting.add(productId);
      }
    }
    return awaiting;
  }
}
