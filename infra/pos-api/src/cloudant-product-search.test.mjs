/**
 * `CloudantProductSearch` against the Cloudant fake: the shared ProductSearch contract,
 * plus the migration that installs the view and what the fake cannot hide about it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CloudantStore } from './cloudant-store.ts';
import { createCloudantFake } from './cloudant-fake.mjs';
import { CloudantProductSearch } from './cloudant-product-search.ts';
import { migrateProductSearch } from './product-search-migration.ts';
import { describeProductSearchContract, product } from './product-search.test.mjs';

function storeWithFake() {
  const cloudant = createCloudantFake();
  const store = new CloudantStore(
    { url: cloudant.url, apiKey: 'key', database: cloudant.database },
    cloudant.fetchImpl
  );
  return { cloudant, store };
}

describeProductSearchContract('CloudantProductSearch', async (products) => {
  const { cloudant, store } = storeWithFake();
  for (const item of products) cloudant.seed(item);
  await migrateProductSearch(store, cloudant.database);
  return new CloudantProductSearch(store);
});

describe('CloudantProductSearch', () => {
  it('finds products whatever fields they have beyond name and category', async () => {
    const { cloudant, store } = storeWithFake();
    cloudant.seed(product('1', 'Café', 'drinks', { imageUrl: 'x', checkoutMarkers: {} }));
    await migrateProductSearch(store, cloudant.database);

    const page = await new CloudantProductSearch(store).search({ prefix: 'caf', limit: 5 });

    assert.equal(page.products.length, 1);
    assert.equal(page.products[0].id, '1');
    assert.equal('_id' in page.products[0], false);
    assert.equal('_rev' in page.products[0], false);
  });

  it('ignores documents without a string name or category', async () => {
    const { cloudant, store } = storeWithFake();
    cloudant.seed({ id: 'odd', name: 7 });
    cloudant.seed(product('1', 'Café'));
    await migrateProductSearch(store, cloudant.database);

    const page = await new CloudantProductSearch(store).search({ prefix: '', limit: 5 });

    assert.deepEqual(
      page.products.map((p) => p.id),
      ['1']
    );
  });

  it('reads one row past the page to know whether there is more', async () => {
    const { cloudant, store } = storeWithFake();
    for (const id of ['1', '2', '3']) cloudant.seed(product(id, `Item ${id}`));
    await migrateProductSearch(store, cloudant.database);

    await new CloudantProductSearch(store).search({ prefix: 'item', limit: 2 });

    const viewCall = cloudant.calls.findLast((call) => call.url.includes('/_view/'));
    assert.equal(new URL(viewCall.url).searchParams.get('limit'), '3');
  });

  it('surfaces a Cloudant failure rather than an empty page', async () => {
    const { cloudant, store } = storeWithFake();
    await migrateProductSearch(store, cloudant.database);
    cloudant.failNextRequestWith(500);

    await assert.rejects(() => new CloudantProductSearch(store).search({ prefix: '', limit: 5 }));
  });
});

describe('migrateProductSearch', () => {
  it('creates the design document, then reports it as existing', async () => {
    const { cloudant, store } = storeWithFake();

    const first = await migrateProductSearch(store, cloudant.database);
    const second = await migrateProductSearch(store, cloudant.database);

    assert.equal(first.outcome, 'created');
    assert.equal(second.outcome, 'exists');
    assert.equal(first.designDocument, 'product-search');
  });

  it('does not rewrite an identical design document', async () => {
    const { cloudant, store } = storeWithFake();
    await migrateProductSearch(store, cloudant.database);
    const before = cloudant.calls.filter((call) => call.method === 'PUT').length;

    await migrateProductSearch(store, cloudant.database);

    assert.equal(cloudant.calls.filter((call) => call.method === 'PUT').length, before);
  });

  it('replaces a design document whose views have drifted', async () => {
    const { cloudant, store } = storeWithFake();
    await store.databaseRequest('PUT', '/_design/product-search', {
      language: 'javascript',
      views: { by_name: { map: 'function (doc) {}' } },
    });

    const result = await migrateProductSearch(store, cloudant.database);

    assert.equal(result.outcome, 'updated');
    assert.equal((await migrateProductSearch(store, cloudant.database)).outcome, 'exists');
  });

  it('fails when the view cannot be read back', async () => {
    const { cloudant, store } = storeWithFake();
    const realFetch = cloudant.fetchImpl;
    const broken = new CloudantStore(
      { url: cloudant.url, apiKey: 'key', database: cloudant.database },
      async (target, init) =>
        String(target).includes('/_view/')
          ? new Response('{}', { status: 500 })
          : realFetch(target, init)
    );

    await assert.rejects(() => migrateProductSearch(broken, cloudant.database), /verification/);
    assert.ok(store);
  });
});
