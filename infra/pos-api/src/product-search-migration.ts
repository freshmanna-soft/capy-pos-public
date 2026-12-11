import type { CloudantStore } from './cloudant-store.ts';
import type { SearchableProduct } from './product-search.ts';
import {
  BY_NAME_VIEW,
  PRODUCT_SEARCH_DDOC,
  PRODUCT_SEARCH_VIEWS,
} from './cloudant-product-search.ts';

export interface ProductSearchMigrationResult {
  readonly database: string;
  readonly designDocument: string;
  readonly outcome: 'created' | 'updated' | 'exists';
}

/**
 * Installs the product search design document and proves Cloudant can serve it.
 *
 * Idempotent: an identical document is left alone (so the index is not rebuilt), a
 * drifted one is replaced under its current revision. On a large catalogue the first
 * read after a change builds the view; reading it once here moves that cost to the
 * deploy instead of the first cashier.
 */
export async function migrateProductSearch(
  store: CloudantStore<SearchableProduct>,
  database: string
): Promise<ProductSearchMigrationResult> {
  const path = `/_design/${PRODUCT_SEARCH_DDOC}`;
  const current = await store.databaseRequest('GET', path);
  if (current.status !== 200 && current.status !== 404) {
    throw new Error(`Cloudant product search lookup failed with ${current.status}.`);
  }

  let outcome: ProductSearchMigrationResult['outcome'] = 'created';
  if (current.status === 200) {
    const existing = (await current.json()) as { _rev?: unknown; views?: unknown };
    if (typeof existing._rev !== 'string') {
      throw new Error('Cloudant product search design document has no _rev.');
    }
    if (JSON.stringify(existing.views) === JSON.stringify(PRODUCT_SEARCH_VIEWS)) {
      outcome = 'exists';
    } else {
      outcome = 'updated';
      await put(store, path, { _rev: existing._rev });
    }
  } else {
    await put(store, path, {});
  }

  const verify = await store.databaseRequest(
    'GET',
    `${path}/_view/${BY_NAME_VIEW}?${new URLSearchParams({ limit: '1' })}`
  );
  if (!verify.ok) {
    throw new Error(`Cloudant product search verification failed with ${verify.status}.`);
  }
  const body = (await verify.json()) as { rows?: unknown };
  if (!Array.isArray(body.rows)) {
    throw new Error('Cloudant product search verification returned no rows array.');
  }

  return { database, designDocument: PRODUCT_SEARCH_DDOC, outcome };
}

async function put(
  store: CloudantStore<SearchableProduct>,
  path: string,
  revision: { readonly _rev?: string }
): Promise<void> {
  const response = await store.databaseRequest('PUT', path, {
    ...revision,
    language: 'javascript',
    views: PRODUCT_SEARCH_VIEWS,
  });
  if (!response.ok) {
    throw new Error(
      `Cloudant product search design document write failed with ${response.status}.`
    );
  }
}
