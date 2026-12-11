/**
 * The worker's catalogue pull as a cursor read (`GET /api/products?since=&limit=`).
 *
 * Before this, every 30-second cycle downloaded the whole catalogue. With a large one
 * that is the dominant cost of the app, so the pull now asks only for what changed
 * since a cursor and follows `more` page by page.
 *
 * The property these tests exist to protect is **no lost change**. The worker holds
 * no storage: the main thread writes pages to Dexie and only then tells it
 * (`PRODUCTS_APPLIED`) that the cursor may move. A worker that advanced on its own
 * would skip every page whose write then failed, and nothing would ever re-send it.
 *
 * Like the other worker specs, each test loads a fresh module — the cursor, the
 * circuit breaker and the `isSyncing` latch are module-scope state.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_SYNC_CONFIG,
  SyncWorkerCommand,
  SyncWorkerConfig,
  SyncWorkerEvent,
} from './sync.types';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { 'Content-Type': 'application/json' },
  });
}

const product = (id: string) => ({ id, name: `Product ${id}`, category: 'c', price: 1 });

async function loadWorker(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const events: SyncWorkerEvent[] = [];
  const urls: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      urls.push(String(url));
      return impl(String(url), init);
    })
  );
  vi.spyOn(self, 'postMessage').mockImplementation(((event: SyncWorkerEvent) => {
    events.push(event);
    return undefined;
  }) as typeof self.postMessage);

  let handler: ((event: MessageEvent<SyncWorkerCommand>) => void) | undefined;
  const addListener = vi.spyOn(self, 'addEventListener').mockImplementation(((
    type: string,
    listener: EventListener
  ) => {
    if (type === 'message') {
      handler = listener as unknown as (event: MessageEvent<SyncWorkerCommand>) => void;
    }
  }) as typeof self.addEventListener);

  vi.resetModules();
  await import('./sync.worker');
  addListener.mockRestore();

  if (!handler) {
    throw new Error('sync.worker registered no message listener');
  }
  const post = handler;

  return {
    events,
    send: (command: SyncWorkerCommand) => post(new MessageEvent('message', { data: command })),
    /** Every products GET the worker made, as URLSearchParams. */
    pulls: () =>
      urls
        .filter((url) => url.includes('/api/products'))
        .map((url) => new URL(url, 'http://worker.test').searchParams),
    ofType: <T extends SyncWorkerEvent['type']>(type: T) =>
      events.filter((event): event is Extract<SyncWorkerEvent, { type: T }> => event.type === type),
    async settle(ticks = 12) {
      for (let i = 0; i < ticks; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    },
  };
}

function config(overrides: Partial<SyncWorkerConfig> = {}): SyncWorkerConfig {
  return {
    ...DEFAULT_SYNC_CONFIG,
    sessionToken: 'header.payload.signature',
    syncIntervalMs: 600_000,
    retry: { maxAttempts: 3, initialDelay: 1, maxDelay: 2, backoffMultiplier: 1 },
    ...overrides,
  };
}

describe('sync worker catalogue pull as a cursor read', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('asks for everything from cursor "0" on a till that has never synced', async () => {
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [], count: 0, cursor: '0', more: false })
    );

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    const [first] = worker.pulls();
    expect(first.get('since')).toBe('0');
    expect(first.get('limit')).toBe('500');
  });

  it('resumes from the cursor the main thread restored at boot', async () => {
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [], count: 0, cursor: 'restored-1', more: false })
    );

    worker.send({ type: 'START_SYNC', config: config({ productsCursor: 'restored-1' }) });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.pulls()[0].get('since')).toBe('restored-1');
  });

  it('posts each page with its cursor, and follows `more` from the cursor it was given', async () => {
    const worker = await loadWorker(async (url) => {
      if (url.includes('/api/health')) return json({ status: 'healthy' });
      if (!url.includes('/api/products')) return json({ transactions: [] });
      const since = new URL(url).searchParams.get('since');
      return since === '0'
        ? json({ products: [product('a'), product('b')], cursor: 'c1', more: true })
        : json({ products: [product('c')], cursor: 'c2', more: false });
    });

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.pulls().map((p) => p.get('since'))).toEqual(['0', 'c1']);
    const pages = worker.ofType('PRODUCTS_SYNCED');
    expect(pages.map((p) => [p.products.length, p.cursor])).toEqual([
      [2, 'c1'],
      [1, 'c2'],
    ]);
    expect(worker.ofType('SYNC_COMPLETED')[0].data.productssynced).toBe(3);
  });

  it('still posts an empty page, so the main thread can persist a cursor that moved', async () => {
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [], count: 0, cursor: 'c9', more: false })
    );

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.ofType('PRODUCTS_SYNCED')).toEqual([
      { type: 'PRODUCTS_SYNCED', products: [], cursor: 'c9' },
    ]);
  });

  it('does not move its own starting point until the main thread confirms the write', async () => {
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [product('a')], cursor: 'c1', more: false })
    );

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'FORCE_SYNC' });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    // The first page was never acked (as if its Dexie write had failed), so the next
    // cycle must ask for it again rather than assume it landed.
    expect(worker.pulls().map((p) => p.get('since'))).toEqual(['0', '0']);
  });

  it('starts the next cycle from the confirmed cursor', async () => {
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [product('a')], cursor: 'c1', more: false })
    );

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'PRODUCTS_APPLIED', cursor: 'c1' });
    worker.send({ type: 'FORCE_SYNC' });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.pulls().map((p) => p.get('since'))).toEqual(['0', 'c1']);
  });

  it('falls back to the whole list when the API predates the cursor read', async () => {
    // An older pos-api ignores the query string and answers with the full catalogue
    // and no `cursor`. The till must keep working against it, exactly as before.
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [product('a'), product('b')], count: 2 })
    );

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    const pages = worker.ofType('PRODUCTS_SYNCED');
    expect(pages).toHaveLength(1);
    expect(pages[0].products).toHaveLength(2);
    expect(pages[0].cursor).toBeUndefined();
    expect(worker.pulls()).toHaveLength(1);
  });

  it('stops following `more` when the cursor does not advance', async () => {
    // A misbehaving API that says "more" forever must not pin the worker in a loop.
    const worker = await loadWorker(async (url) =>
      url.includes('/api/health')
        ? json({ status: 'healthy' })
        : json({ products: [product('a')], cursor: 'stuck', more: true })
    );

    worker.send({ type: 'START_SYNC', config: config({ productsCursor: 'stuck' }) });
    await worker.settle();
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.pulls()).toHaveLength(1);
  });

  it('resumes after a failed page instead of re-pulling the pages already delivered', async () => {
    let secondPageAttempts = 0;
    const worker = await loadWorker(async (url) => {
      if (url.includes('/api/health')) return json({ status: 'healthy' });
      if (!url.includes('/api/products')) return json({ transactions: [] });
      if (new URL(url).searchParams.get('since') === '0') {
        return json({ products: [product('a')], cursor: 'c1', more: true });
      }
      secondPageAttempts += 1;
      return secondPageAttempts === 1
        ? json({}, 500)
        : json({ products: [product('b')], cursor: 'c2', more: false });
    });

    worker.send({ type: 'START_SYNC', config: config() });
    await worker.settle(30);
    worker.send({ type: 'STOP_SYNC' });

    expect(worker.pulls().map((p) => p.get('since'))).toEqual(['0', 'c1', 'c1']);
    expect(worker.ofType('PRODUCTS_SYNCED').map((p) => p.cursor)).toEqual(['c1', 'c2']);
  });
});
