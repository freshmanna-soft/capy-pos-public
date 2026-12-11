import { TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SyncService, PushFailedError } from './sync.service';
import {
  DexieDatabase,
  IOutboxEventDB,
} from '@core/infrastructure/database/dexie-database.service';
import { DomainEventType, OutboxStatus } from '@core/domain/events/domain-event';
import { EventBusService } from '@core/infrastructure/messaging/event-bus.service';
import { EventType } from '@core/infrastructure/messaging/event-bus.events';
import {
  SyncWorkerCommand,
  SyncWorkerEvent,
  SyncStatus,
  WorkerCircuitState,
  SyncDirection,
  PushProductPayload,
  SyncedProduct,
} from './sync.types';

/**
 * Fake Worker that records posted commands and lets tests dispatch
 * worker → main thread events through the service's onmessage handler.
 */
class FakeWorker {
  static instances: FakeWorker[] = [];
  static throwOnConstruct = false;

  onmessage: ((event: MessageEvent<SyncWorkerEvent>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn<(command: SyncWorkerCommand) => void>();
  terminate = vi.fn();

  constructor(
    public url: unknown,
    public options: unknown
  ) {
    if (FakeWorker.throwOnConstruct) {
      throw new Error('boom');
    }
    FakeWorker.instances.push(this);
  }

  /** Simulate a message coming back from the worker. */
  emit(data: SyncWorkerEvent): void {
    this.onmessage?.({ data } as MessageEvent<SyncWorkerEvent>);
  }

  /** Last command posted to the worker. */
  get lastCommand(): SyncWorkerCommand {
    return this.postMessage.mock.calls.at(-1)?.[0] as SyncWorkerCommand;
  }

  commandsOfType<T extends SyncWorkerCommand['type']>(
    type: T
  ): Extract<SyncWorkerCommand, { type: T }>[] {
    return this.postMessage.mock.calls
      .map((call) => call[0])
      .filter((cmd): cmd is Extract<SyncWorkerCommand, { type: T }> => cmd.type === type);
  }
}

describe('SyncService', () => {
  let service: SyncService;
  let mockDb: {
    products: {
      bulkGet: ReturnType<typeof vi.fn>;
      bulkPut: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
    outbox: { where: ReturnType<typeof vi.fn> };
    settings: { get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> };
  };
  /** Outbox rows the pull guard sees, whatever ids it asks about. */
  let outboxRows: Partial<IOutboxEventDB>[];
  let mockEventBus: { publish: ReturnType<typeof vi.fn> };
  let originalWorker: typeof globalThis.Worker;

  const product: PushProductPayload = {
    id: 'p1',
    name: 'Widget',
    price: 9.99,
    category: 'tools',
    stock: 5,
    isActive: true,
  };

  /** Start the service and return the FakeWorker it created. */
  function start(): FakeWorker {
    service.start();
    return FakeWorker.instances.at(-1) as FakeWorker;
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    FakeWorker.instances = [];
    FakeWorker.throwOnConstruct = false;
    originalWorker = globalThis.Worker;
    globalThis.Worker = FakeWorker as unknown as typeof globalThis.Worker;

    outboxRows = [];
    mockDb = {
      products: {
        // One slot per requested id, undefined where there is no local row.
        bulkGet: vi.fn(async (ids: string[]) => ids.map(() => undefined)),
        bulkPut: vi.fn().mockResolvedValue(undefined),
        count: vi.fn().mockResolvedValue(1),
      },
      settings: {
        get: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
      },
      outbox: {
        where: vi.fn(() => ({
          anyOf: vi.fn(() => ({ toArray: vi.fn(async () => outboxRows) })),
        })),
      },
    };

    mockEventBus = { publish: vi.fn() };

    TestBed.configureTestingModule({
      providers: [
        SyncService,
        { provide: DexieDatabase, useValue: mockDb },
        { provide: EventBusService, useValue: mockEventBus },
      ],
    });
    service = TestBed.inject(SyncService);
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
    vi.restoreAllMocks();
  });

  it('should be created with idle defaults', () => {
    expect(service).toBeTruthy();
    expect(service.status()).toBe(SyncStatus.IDLE);
    expect(service.isRunning()).toBe(false);
    expect(service.hasError()).toBe(false);
  });

  // ─── Lifecycle ──────────────────────────────────────────────────────────

  describe('start', () => {
    it('creates a worker and posts START_SYNC', () => {
      const worker = start();
      expect(service.isRunning()).toBe(true);
      expect(worker.commandsOfType('START_SYNC')).toHaveLength(1);
    });

    it('merges custom config over defaults', () => {
      service.start({ apiBaseUrl: 'https://example.test' });
      const worker = FakeWorker.instances.at(-1) as FakeWorker;
      const cmd = worker.commandsOfType('START_SYNC')[0];
      expect(cmd.config.apiBaseUrl).toBe('https://example.test');
      expect(cmd.config.syncIntervalMs).toBeGreaterThan(0);
    });

    it('warns and no-ops when already running', () => {
      start();
      service.start();
      expect(FakeWorker.instances).toHaveLength(1);
    });

    it('warns when Web Workers are unsupported', () => {
      (globalThis as { Worker?: unknown }).Worker = undefined;
      service.start();
      expect(service.isRunning()).toBe(false);
    });

    it('captures errors thrown while creating the worker', () => {
      FakeWorker.throwOnConstruct = true;
      service.start();
      expect(service.isRunning()).toBe(false);
      expect(service.lastError()).toBe('boom');
    });

    it('routes worker onerror into failed status', () => {
      const worker = start();
      worker.onerror?.({ message: 'worker exploded' } as ErrorEvent);
      expect(service.status()).toBe(SyncStatus.FAILED);
      expect(service.lastError()).toBe('worker exploded');
    });
  });

  describe('stop', () => {
    it('terminates the worker and resets to idle', () => {
      const worker = start();
      service.stop();
      expect(worker.commandsOfType('STOP_SYNC')).toHaveLength(1);
      expect(worker.terminate).toHaveBeenCalled();
      expect(service.isRunning()).toBe(false);
      expect(service.status()).toBe(SyncStatus.IDLE);
    });

    it('is a no-op when no worker is running', () => {
      expect(() => service.stop()).not.toThrow();
    });

    it('rejects in-flight awaited pushes', async () => {
      start();
      const pending = service.pushUpdateAsync(product);
      service.stop();
      await expect(pending).rejects.toThrow('Sync worker stopped before push confirmed');
    });
  });

  it('ngOnDestroy stops the worker', () => {
    const worker = start();
    service.ngOnDestroy();
    expect(worker.terminate).toHaveBeenCalled();
  });

  // ─── Simple command pass-throughs ─────────────────────────────────────────

  describe('command pass-throughs', () => {
    it('forwards commands to the worker', () => {
      const worker = start();
      service.forceSync();
      service.requestStatus();
      service.resetCircuitBreaker();
      service.updateConfig({ syncIntervalMs: 1000 });
      expect(worker.commandsOfType('FORCE_SYNC')).toHaveLength(1);
      expect(worker.commandsOfType('GET_STATUS')).toHaveLength(1);
      expect(worker.commandsOfType('RESET_CIRCUIT_BREAKER')).toHaveLength(1);
      expect(worker.commandsOfType('UPDATE_CONFIG')).toHaveLength(1);
    });

    it('silently drops commands when no worker exists', () => {
      expect(() => service.forceSync()).not.toThrow();
    });
  });

  // ─── Push (fire-and-forget) ───────────────────────────────────────────────

  describe('pushProducts / pushProduct', () => {
    it('posts PUSH_PRODUCTS', () => {
      const worker = start();
      service.pushProducts([product]);
      expect(worker.commandsOfType('PUSH_PRODUCTS')[0].products).toEqual([product]);
    });

    it('warns on empty input', () => {
      const worker = start();
      service.pushProducts([]);
      expect(worker.commandsOfType('PUSH_PRODUCTS')).toHaveLength(0);
    });

    it('errors when worker not running', () => {
      service.pushProducts([product]);
      expect(console.error).toHaveBeenCalled();
    });

    it('pushProduct delegates to pushProducts', () => {
      const worker = start();
      service.pushProduct(product);
      expect(worker.commandsOfType('PUSH_PRODUCTS')[0].products).toEqual([product]);
    });
  });

  describe('pushUpdates / pushUpdate', () => {
    it('posts PUSH_UPDATE_PRODUCTS', () => {
      const worker = start();
      service.pushUpdates([product]);
      expect(worker.commandsOfType('PUSH_UPDATE_PRODUCTS')[0].products).toEqual([product]);
    });

    it('warns on empty input', () => {
      const worker = start();
      service.pushUpdates([]);
      expect(worker.commandsOfType('PUSH_UPDATE_PRODUCTS')).toHaveLength(0);
    });

    it('errors when worker not running', () => {
      service.pushUpdates([product]);
      expect(console.error).toHaveBeenCalled();
    });

    it('pushUpdate delegates to pushUpdates', () => {
      const worker = start();
      service.pushUpdate(product);
      expect(worker.commandsOfType('PUSH_UPDATE_PRODUCTS')[0].products).toEqual([product]);
    });
  });

  describe('pushDeletes / pushDelete', () => {
    it('posts PUSH_DELETE_PRODUCTS', () => {
      const worker = start();
      service.pushDeletes(['p1', 'p2']);
      expect(worker.commandsOfType('PUSH_DELETE_PRODUCTS')[0].productIds).toEqual(['p1', 'p2']);
    });

    it('warns on empty input', () => {
      const worker = start();
      service.pushDeletes([]);
      expect(worker.commandsOfType('PUSH_DELETE_PRODUCTS')).toHaveLength(0);
    });

    it('errors when worker not running', () => {
      service.pushDeletes(['p1']);
      expect(console.error).toHaveBeenCalled();
    });

    it('pushDelete delegates to pushDeletes', () => {
      const worker = start();
      service.pushDelete('p1');
      expect(worker.commandsOfType('PUSH_DELETE_PRODUCTS')[0].productIds).toEqual(['p1']);
    });
  });

  // ─── Push (awaited) ───────────────────────────────────────────────────────

  describe('pushUpsertAsync', () => {
    it('rejects immediately when worker is not running', async () => {
      await expect(service.pushUpsertAsync(product)).rejects.toThrow('Sync worker not running');
    });

    it('posts PUSH_UPSERT_PRODUCTS and resolves on the matching result', async () => {
      const worker = start();
      const promise = service.pushUpsertAsync(product);

      expect(worker.commandsOfType('PUSH_UPSERT_PRODUCTS')).toEqual([
        { type: 'PUSH_UPSERT_PRODUCTS', products: [product] },
      ]);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'p1', success: true, status: 201 }],
      });
      await expect(promise).resolves.toMatchObject({ productId: 'p1', status: 201 });
    });

    it('rejects with PushFailedError when the upsert fails', async () => {
      const worker = start();
      const promise = service.pushUpsertAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 0,
        failed: 1,
        results: [{ productId: 'p1', success: false, error: 'HTTP 400', traceId: 't-1' }],
      });
      await expect(promise).rejects.toBeInstanceOf(PushFailedError);
    });
  });

  describe('pushEventsAsync (#359)', () => {
    const events = [{ eventId: 'evt-1', type: 'sale.completed', payload: {} }];

    it('says to retry later, without posting, when the worker is not running', async () => {
      await expect(service.pushEventsAsync(events)).resolves.toMatchObject({
        ok: false,
        retryLater: true,
      });
    });

    it('posts PUSH_EVENTS and resolves with the verdicts for its own request', async () => {
      const worker = start();
      const promise = service.pushEventsAsync(events);
      const [command] = worker.commandsOfType('PUSH_EVENTS');
      expect(command.events).toEqual(events);

      // Another request's answer must not settle this one.
      worker.emit({ type: 'EVENTS_ACKED', requestId: 'someone-else', results: [] });
      worker.emit({
        type: 'EVENTS_ACKED',
        requestId: command.requestId,
        results: [{ eventId: 'evt-1', status: 'applied' }],
      });

      await expect(promise).resolves.toEqual({
        ok: true,
        results: [{ eventId: 'evt-1', status: 'applied' }],
      });
    });

    it("resolves a failure with the worker's retryLater verdict", async () => {
      const worker = start();
      const promise = service.pushEventsAsync(events);
      const [command] = worker.commandsOfType('PUSH_EVENTS');

      worker.emit({
        type: 'EVENTS_FAILED',
        requestId: command.requestId,
        error: 'HTTP 400',
        retryLater: false,
      });

      await expect(promise).resolves.toEqual({ ok: false, retryLater: false, error: 'HTTP 400' });
    });

    it('treats a timeout as retry-later, since a resend is safe', async () => {
      start();
      vi.useFakeTimers();
      try {
        const promise = service.pushEventsAsync(events, 50);
        vi.advanceTimersByTime(60);
        await expect(promise).resolves.toMatchObject({ ok: false, retryLater: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles in-flight requests as retry-later when the worker stops', async () => {
      start();
      const promise = service.pushEventsAsync(events);

      service.stop();

      await expect(promise).resolves.toMatchObject({ ok: false, retryLater: true });
    });
  });

  describe('pushUpdateAsync', () => {
    it('rejects immediately when worker is not running', async () => {
      await expect(service.pushUpdateAsync(product)).rejects.toThrow('Sync worker not running');
    });

    it('resolves when a matching success result arrives', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'p1', success: true, status: 200 }],
      });
      await expect(promise).resolves.toMatchObject({ productId: 'p1', success: true });
    });

    it('rejects with the result error when the push fails', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 0,
        failed: 1,
        results: [{ productId: 'p1', success: false, error: 'HTTP 500' }],
      });
      await expect(promise).rejects.toThrow('HTTP 500');
    });

    it('rejects with a default message when failure has no error text', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 0,
        failed: 1,
        results: [{ productId: 'p1', success: false }],
      });
      await expect(promise).rejects.toThrow('Push failed for product p1');
    });

    it('times out when no result confirms', async () => {
      vi.useFakeTimers();
      try {
        start();
        const promise = service.pushUpdateAsync(product, 50);
        const assertion = expect(promise).rejects.toThrow('timed out after 50ms');
        await vi.advanceTimersByTimeAsync(60);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores results for products it is not awaiting', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      // Result for a different product must not settle this promise.
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'other', success: true, status: 200 }],
      });
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'p1', success: true, status: 200 }],
      });
      await expect(promise).resolves.toMatchObject({ productId: 'p1' });
    });

    it('rejects with a PushFailedError carrying the trace ID and status', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 0,
        failed: 1,
        results: [
          { productId: 'p1', success: false, error: 'HTTP 500', status: 500, traceId: 'trace-xyz' },
        ],
      });
      await expect(promise).rejects.toMatchObject({
        name: 'PushFailedError',
        productId: 'p1',
        traceId: 'trace-xyz',
        status: 500,
      });
      await promise.catch((err) => expect(err).toBeInstanceOf(PushFailedError));
    });

    it('resolves with the trace ID on a successful push', async () => {
      const worker = start();
      const promise = service.pushUpdateAsync(product);
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'p1', success: true, status: 200, traceId: 'trace-ok' }],
      });
      await expect(promise).resolves.toMatchObject({ traceId: 'trace-ok' });
    });
  });

  // ─── Worker event handling ─────────────────────────────────────────────────

  describe('handleWorkerEvent', () => {
    let worker: FakeWorker;

    beforeEach(() => {
      worker = start();
    });

    it('AUTH_REJECTED → bumps authRejections without failing the status', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      expect(service.authRejections()).toBe(0);

      worker.emit({ type: 'AUTH_REJECTED', status: 401, endpoint: '/api/products' });
      worker.emit({ type: 'AUTH_REJECTED', status: 401, endpoint: '/api/products' });

      // A counter, so two refusals in a row are two notifications.
      expect(service.authRejections()).toBe(2);
      expect(service.status()).not.toBe(SyncStatus.FAILED);
    });

    it('SYNC_STARTED → syncing', () => {
      worker.emit({ type: 'SYNC_STARTED' });
      expect(service.status()).toBe(SyncStatus.SYNCING);
      expect(service.isSyncing()).toBe(true);
    });

    it('SYNC_COMPLETED → success and bumps counters', () => {
      worker.emit({
        type: 'SYNC_COMPLETED',
        data: {
          productssynced: 2,
          transactionsSynced: 0,
          duration: 10,
          timestamp: '2026-06-19T00:00:00.000Z',
          direction: SyncDirection.PULL,
        },
      });
      expect(service.status()).toBe(SyncStatus.SUCCESS);
      expect(service.totalSyncs()).toBe(1);
      expect(service.lastSyncTime()).toBe('2026-06-19T00:00:00.000Z');
      expect(service.lastError()).toBeNull();
    });

    it('SYNC_FAILED → records error', () => {
      worker.emit({ type: 'SYNC_FAILED', error: 'net down', attempt: 1, maxAttempts: 3 });
      expect(service.lastError()).toBe('net down');
    });

    it('SYNC_STATUS applies a full report', () => {
      worker.emit({
        type: 'SYNC_STATUS',
        status: {
          status: SyncStatus.SUCCESS,
          circuitState: WorkerCircuitState.HALF_OPEN,
          lastError: 'prior',
          lastSyncTime: '2026-06-19T01:00:00.000Z',
          retryAttempt: 0,
          totalSyncs: 3,
          totalFailures: 1,
        },
      });
      expect(service.status()).toBe(SyncStatus.SUCCESS);
      expect(service.circuitState()).toBe(WorkerCircuitState.HALF_OPEN);
      expect(service.lastError()).toBe('prior');
      expect(service.lastSyncTime()).toBe('2026-06-19T01:00:00.000Z');
    });

    it('SYNC_STATUS tolerates missing optional fields', () => {
      worker.emit({
        type: 'SYNC_STATUS',
        status: {
          status: SyncStatus.IDLE,
          circuitState: WorkerCircuitState.CLOSED,
          retryAttempt: 0,
          totalSyncs: 0,
          totalFailures: 0,
        },
      });
      expect(service.lastError()).toBeNull();
    });

    it('TRANSACTIONS_SYNCED is logged without state change', () => {
      worker.emit({ type: 'TRANSACTIONS_SYNCED', count: 4 });
      expect(service.status()).toBe(SyncStatus.IDLE);
    });

    it('CIRCUIT_STATE_CHANGED → OPEN flips status to circuit-open', () => {
      worker.emit({
        type: 'CIRCUIT_STATE_CHANGED',
        state: WorkerCircuitState.OPEN,
        circuit: 'products',
      });
      expect(service.circuitState()).toBe(WorkerCircuitState.OPEN);
      expect(service.isCircuitOpen()).toBe(true);
      expect(service.status()).toBe(SyncStatus.CIRCUIT_OPEN);
    });

    it('CIRCUIT_STATE_CHANGED → CLOSED leaves status untouched', () => {
      worker.emit({
        type: 'CIRCUIT_STATE_CHANGED',
        state: WorkerCircuitState.CLOSED,
        circuit: 'products',
      });
      expect(service.circuitState()).toBe(WorkerCircuitState.CLOSED);
      expect(service.status()).toBe(SyncStatus.IDLE);
    });

    it('HEALTH_CHECK updates health flag (both polarities)', () => {
      worker.emit({ type: 'HEALTH_CHECK', healthy: true, apiUrl: 'x' });
      expect(service.isHealthy()).toBe(true);
      worker.emit({ type: 'HEALTH_CHECK', healthy: false, apiUrl: 'x' });
      expect(service.isHealthy()).toBe(false);
    });

    it('PUSH_COMPLETED with failures logs the failed ids', () => {
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 1,
        results: [
          { productId: 'ok', success: true },
          { productId: 'bad', success: false, error: 'nope' },
        ],
      });
      expect(console.warn).toHaveBeenCalled();
    });

    it('PUSH_COMPLETED with no failures does not warn about ids', () => {
      (console.warn as ReturnType<typeof vi.fn>).mockClear();
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 1,
        failed: 0,
        results: [{ productId: 'ok', success: true }],
      });
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('ERROR → failed status and failure counter', () => {
      worker.emit({ type: 'ERROR', error: 'kaboom', details: 'stack' });
      expect(service.status()).toBe(SyncStatus.FAILED);
      expect(service.lastError()).toBe('kaboom');
      expect(service.totalFailures()).toBe(1);
    });

    it('publishes sync.completed on SYNC_COMPLETED', () => {
      worker.emit({
        type: 'SYNC_COMPLETED',
        data: {
          productssynced: 0,
          transactionsSynced: 0,
          duration: 1,
          timestamp: '2026-06-20T00:00:00.000Z',
          direction: SyncDirection.PULL,
        },
      });
      expect(mockEventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: EventType.SYNC_COMPLETED, source: 'SyncService' })
      );
    });

    it('publishes a critical sync.error on ERROR', () => {
      worker.emit({ type: 'ERROR', error: 'kaboom', details: 'stack' });
      expect(mockEventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: EventType.SYNC_ERROR, priority: 'critical' })
      );
    });

    it('publishes a high sync.push.failed with traceIds when a push fails', () => {
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 0,
        failed: 1,
        results: [{ productId: 'p1', success: false, error: 'HTTP 500', traceId: 'trace-xyz' }],
      });
      expect(mockEventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EventType.SYNC_PUSH_FAILED,
          priority: 'high',
          payload: expect.objectContaining({ failedIds: ['p1'] }),
          metadata: expect.objectContaining({ traceIds: ['trace-xyz'] }),
        })
      );
    });

    it('publishes sync.push.completed when all pushes succeed', () => {
      worker.emit({
        type: 'PUSH_COMPLETED',
        pushed: 2,
        failed: 0,
        results: [
          { productId: 'p1', success: true },
          { productId: 'p2', success: true },
        ],
      });
      expect(mockEventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: EventType.SYNC_PUSH_COMPLETED, priority: 'normal' })
      );
    });

    it('publishes a high circuit-state event on CIRCUIT_STATE_CHANGED', () => {
      worker.emit({
        type: 'CIRCUIT_STATE_CHANGED',
        state: WorkerCircuitState.OPEN,
        circuit: 'products',
      });
      expect(mockEventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: EventType.CIRCUIT_STATE_CHANGED, priority: 'high' })
      );
    });
  });

  // ─── PRODUCTS_SYNCED → Dexie write ─────────────────────────────────────────

  describe('PRODUCTS_SYNCED writes to Dexie', () => {
    function emitProducts(products: SyncedProduct[]): FakeWorker {
      const worker = start();
      worker.emit({ type: 'PRODUCTS_SYNCED', products });
      return worker;
    }

    it('ignores an empty product list', async () => {
      emitProducts([]);
      await Promise.resolve();
      expect(mockDb.products.bulkPut).not.toHaveBeenCalled();
    });

    it('fills defaults for a minimal product with no existing record', async () => {
      emitProducts([{ id: 'a', name: 'Minimal', category: 'c', price: 1, stock: 7 }]);
      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());

      const [records] = mockDb.products.bulkPut.mock.calls[0];
      expect(records[0]).toMatchObject({
        id: 'a',
        sku: 'API-a',
        quantity: 7,
        taxRate: 0.08,
        isActive: true,
      });
      expect(service.productsSynced()).toBe(1);
    });

    it('bumps productsRevision on every write, even of the same count', async () => {
      const worker = emitProducts([{ id: 'a', name: 'One', category: 'c', price: 1 }]);
      await vi.waitFor(() => expect(service.productsRevision()).toBe(1));

      worker.emit({
        type: 'PRODUCTS_SYNCED',
        products: [{ id: 'a', name: 'One', category: 'c', price: 1 }],
      });
      await vi.waitFor(() => expect(service.productsRevision()).toBe(2));
      expect(service.productsSynced()).toBe(1);
    });

    it('reads the page’s existing rows with one bulkGet, not one get per row', async () => {
      emitProducts([
        { id: 'a', name: 'A', category: 'c', price: 1 },
        { id: 'b', name: 'B', category: 'c', price: 1 },
      ]);
      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());

      expect(mockDb.products.bulkGet).toHaveBeenCalledTimes(1);
      expect(mockDb.products.bulkGet).toHaveBeenCalledWith(['a', 'b']);
    });

    it('merges over an existing local record and honors provided fields', async () => {
      mockDb.products.bulkGet.mockResolvedValue([
        {
          id: 'b',
          description: 'local-desc',
          sku: 'LOCAL-SKU',
          cost: 3,
          quantity: 99,
          unit: 'box',
          isActive: false,
        },
      ]);
      emitProducts([
        {
          id: 'b',
          name: 'Full',
          category: 'c',
          price: 2,
          quantity: 11,
          minStockLevel: 1,
          maxStockLevel: 50,
          taxRate: 0.2,
          isActive: true,
          imageUrl: 'http://img',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
      ]);
      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());

      const [records] = mockDb.products.bulkPut.mock.calls[0];
      expect(records[0]).toMatchObject({
        id: 'b',
        description: 'local-desc',
        sku: 'LOCAL-SKU',
        quantity: 11,
        taxRate: 0.2,
        isActive: true,
        imageUrl: 'http://img',
      });
      expect(records[0].createdAt).toBeInstanceOf(Date);
      expect(records[0].updatedAt).toBeInstanceOf(Date);
    });

    it('keeps the local copy of a product whose edit has not reached the server', async () => {
      outboxRows = [
        {
          aggregateId: 'edited',
          type: DomainEventType.PRODUCT_UPSERTED,
          status: OutboxStatus.FAILED,
        },
        {
          aggregateId: 'synced',
          type: DomainEventType.PRODUCT_UPSERTED,
          status: OutboxStatus.HANDLED,
        },
        {
          aggregateId: 'gave-up',
          type: DomainEventType.PRODUCT_UPSERTED,
          status: OutboxStatus.DEAD,
        },
      ];
      emitProducts([
        { id: 'edited', name: 'Server stale', category: 'c', price: 1 },
        { id: 'synced', name: 'Server fresh', category: 'c', price: 1 },
        { id: 'gave-up', name: 'Server wins', category: 'c', price: 1 },
      ]);
      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());

      const [records] = mockDb.products.bulkPut.mock.calls[0];
      expect(records.map((r: { id: string }) => r.id)).toEqual(['synced', 'gave-up']);
    });

    it('keeps the local stock of a product whose sale has not reached the server (#359)', async () => {
      const sale = (productIds: string[]) =>
        JSON.stringify({ items: productIds.map((productId) => ({ productId, quantity: 1 })) });
      outboxRows = [
        {
          aggregateId: 'TXN-1',
          type: DomainEventType.SALE_COMPLETED,
          status: OutboxStatus.PENDING,
          payload: sale(['sold-pending']),
        },
        {
          aggregateId: 'TXN-2',
          type: DomainEventType.SALE_COMPLETED,
          status: OutboxStatus.FAILED,
          payload: sale(['sold-retrying']),
        },
        {
          aggregateId: 'TXN-3',
          type: DomainEventType.SALE_COMPLETED,
          status: OutboxStatus.HANDLED,
          payload: sale(['sold-delivered']),
        },
        {
          aggregateId: 'TXN-4',
          type: DomainEventType.SALE_COMPLETED,
          status: OutboxStatus.PENDING,
          payload: '{not json',
        },
      ];
      emitProducts([
        { id: 'sold-pending', name: 'A', category: 'c', price: 1 },
        { id: 'sold-retrying', name: 'B', category: 'c', price: 1 },
        { id: 'sold-delivered', name: 'C', category: 'c', price: 1 },
        { id: 'untouched', name: 'D', category: 'c', price: 1 },
      ]);
      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());

      const [records] = mockDb.products.bulkPut.mock.calls[0];
      expect(records.map((r: { id: string }) => r.id)).toEqual(['sold-delivered', 'untouched']);
    });

    it('writes nothing when every pulled product has a pending edit', async () => {
      outboxRows = [
        { aggregateId: 'a', type: DomainEventType.PRODUCT_UPSERTED, status: OutboxStatus.PENDING },
      ];
      emitProducts([{ id: 'a', name: 'X', category: 'c', price: 1 }]);
      await vi.waitFor(() => expect(mockDb.outbox.where).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockDb.products.bulkPut).not.toHaveBeenCalled();
    });

    it('swallows Dexie write errors', async () => {
      mockDb.products.bulkPut.mockRejectedValue(new Error('disk full'));
      emitProducts([{ id: 'c', name: 'X', category: 'c', price: 1 }]);
      await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
      expect(service.productsSynced()).toBe(0);
    });
  });

  // ─── Catalogue cursor ──────────────────────────────────────────────────────

  describe('catalogue cursor', () => {
    const API = 'https://api.test';
    const KEY = `products.cursor:${API}`;
    const page = (cursor?: string, ids: string[] = ['a']): SyncWorkerEvent => ({
      type: 'PRODUCTS_SYNCED',
      products: ids.map((id) => ({ id, name: id, category: 'c', price: 1 })),
      cursor,
    });
    const applied = (worker: FakeWorker) => worker.commandsOfType('PRODUCTS_APPLIED');

    function startOnApi(): FakeWorker {
      service.start({ apiBaseUrl: API });
      return FakeWorker.instances.at(-1) as FakeWorker;
    }

    it('restores the saved cursor for the API the till pulls from', async () => {
      mockDb.settings.get.mockResolvedValue({ id: KEY, key: KEY, value: 'c7' });

      await expect(service.loadProductsCursor(API)).resolves.toBe('c7');
      expect(mockDb.settings.get).toHaveBeenCalledWith(KEY);
    });

    it('starts from the beginning on a till that has never synced', async () => {
      await expect(service.loadProductsCursor(API)).resolves.toBeUndefined();
    });

    it('starts from the beginning when the local catalogue is empty, whatever was saved', async () => {
      // A wipe or a backup import leaves the cursor behind; resuming from it would
      // skip every product that is no longer here.
      mockDb.settings.get.mockResolvedValue({ id: KEY, key: KEY, value: 'c7' });
      mockDb.products.count.mockResolvedValue(0);

      await expect(service.loadProductsCursor(API)).resolves.toBeUndefined();
    });

    it('starts from the beginning when the cursor cannot be read', async () => {
      mockDb.settings.get.mockRejectedValue(new Error('locked'));

      await expect(service.loadProductsCursor(API)).resolves.toBeUndefined();
    });

    it('saves the cursor and acknowledges the page once it is stored', async () => {
      const worker = startOnApi();
      worker.emit(page('c1'));

      await vi.waitFor(() => expect(applied(worker)).toHaveLength(1));
      expect(applied(worker)[0].cursor).toBe('c1');
      expect(mockDb.settings.put).toHaveBeenCalledWith(
        expect.objectContaining({ id: KEY, key: KEY, value: 'c1' })
      );
      // Stored first, acknowledged after.
      expect(mockDb.products.bulkPut.mock.invocationCallOrder[0]).toBeLessThan(
        mockDb.settings.put.mock.invocationCallOrder[0]
      );
    });

    it('acknowledges an empty page, so a cursor that moved with nothing to write is kept', async () => {
      const worker = startOnApi();
      worker.emit(page('c9', []));

      await vi.waitFor(() => expect(applied(worker)).toHaveLength(1));
      expect(mockDb.products.bulkPut).not.toHaveBeenCalled();
      expect(applied(worker)[0].cursor).toBe('c9');
    });

    it('does not move the cursor when the page failed to store', async () => {
      mockDb.products.bulkPut.mockRejectedValue(new Error('disk full'));
      const worker = startOnApi();
      worker.emit(page('c1'));

      await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(applied(worker)).toHaveLength(0);
      expect(mockDb.settings.put).not.toHaveBeenCalled();
    });

    it('does not acknowledge later pages of a cycle after one failed', async () => {
      // Acknowledging page 2 would carry the cursor past page 1, which nothing
      // would ever send again.
      mockDb.products.bulkPut.mockRejectedValueOnce(new Error('disk full'));
      const worker = startOnApi();
      worker.emit({ type: 'SYNC_STARTED' });
      worker.emit(page('c1', ['a']));
      worker.emit(page('c2', ['b']));

      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(applied(worker)).toHaveLength(0);
    });

    it('acknowledges again on the next cycle once writes succeed', async () => {
      mockDb.products.bulkPut.mockRejectedValueOnce(new Error('disk full'));
      const worker = startOnApi();
      worker.emit({ type: 'SYNC_STARTED' });
      worker.emit(page('c1'));
      await vi.waitFor(() => expect(console.error).toHaveBeenCalled());

      worker.emit({ type: 'SYNC_STARTED' });
      worker.emit(page('c1'));

      await vi.waitFor(() => expect(applied(worker)).toHaveLength(1));
    });

    it('saves nothing for a whole-list answer from an API without cursors', async () => {
      const worker = startOnApi();
      worker.emit(page(undefined));

      await vi.waitFor(() => expect(mockDb.products.bulkPut).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockDb.settings.put).not.toHaveBeenCalled();
      expect(applied(worker)).toHaveLength(0);
    });

    it('still acknowledges when the cursor row cannot be saved', async () => {
      // The session moves on; after a restart the pull repeats from the older saved
      // cursor, which is safe because pulls are idempotent.
      mockDb.settings.put.mockRejectedValue(new Error('locked'));
      const worker = startOnApi();
      worker.emit(page('c1'));

      await vi.waitFor(() => expect(applied(worker)).toHaveLength(1));
    });
  });
});
