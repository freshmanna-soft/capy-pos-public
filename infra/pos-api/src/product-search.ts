/**
 * Catalogue search: name prefix + category browse, in pages.
 *
 * The till does not hold a million products, so it asks the server for the slice it
 * needs. This file is the port (`ProductSearch`), the folding rule every
 * implementation must agree on, and `ScanProductSearch`, the in-memory implementation
 * that defines the behaviour. The Cloudant one lives in `cloudant-product-search.ts`
 * and runs the same contract (`product-search.test.mjs`).
 */
import {
  InvalidCursorError,
  type DocumentStore,
  type StoredDocument,
} from '../../shared/src/document-store.ts';

/** The longest search term the API accepts; bounds both the index range and the bookmark. */
export const MAX_SEARCH_TERM = 64;

/** Bookmarks carry a full folded name, so they are longer than a changes cursor. */
const BOOKMARK_PATTERN = /^[A-Za-z0-9_-]{1,4096}$/;

export interface SearchableProduct extends StoredDocument {
  readonly name: string;
  readonly category: string;
}

export interface ProductSearchQuery {
  /** Already folded with `foldSearchKey`; empty browses everything in scope. */
  readonly prefix: string;
  /** Exact category; omitted searches every category. */
  readonly category?: string;
  readonly limit: number;
  /** A bookmark from a previous page of the same query. */
  readonly bookmark?: string;
}

export interface ProductSearchPage<T> {
  readonly products: readonly T[];
  /** Where the next page starts, or `null` when this page reached the end. */
  readonly bookmark: string | null;
}

export interface ProductSearch<T extends SearchableProduct> {
  /** @throws InvalidCursorError when `bookmark` is not one this search issued for this prefix. */
  search(query: ProductSearchQuery): Promise<ProductSearchPage<T>>;
}

/**
 * The key a name is searched and ordered by: lower case, accents removed, runs of
 * whitespace collapsed. Lower-casing comes first so a capital with a special lower
 * form (`İ`) folds the same way here and in the Cloudant view, which repeats this rule.
 */
export function foldSearchKey(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A position in the (folded name, id) order; a bookmark is where the next page begins. */
export interface SearchPosition {
  readonly key: string;
  readonly id: string;
}

export function encodeBookmark(position: SearchPosition): string {
  return Buffer.from(JSON.stringify([position.key, position.id]), 'utf8').toString('base64url');
}

/**
 * @throws InvalidCursorError for anything that is not a bookmark for `prefix`. A bookmark
 * outside the prefix is refused rather than clamped: it was issued for another query.
 */
export function decodeBookmark(bookmark: string, prefix: string): SearchPosition {
  if (!BOOKMARK_PATTERN.test(bookmark)) {
    throw new InvalidCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bookmark, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string' ||
    !parsed[0].startsWith(prefix)
  ) {
    throw new InvalidCursorError();
  }
  return { key: parsed[0], id: parsed[1] };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Search by reading the whole store and folding names on the fly. Fine for tests and
 * `POS_API_STORE=memory`; it is a full scan, so it is not what runs against a real catalogue.
 */
export class ScanProductSearch<T extends SearchableProduct> implements ProductSearch<T> {
  private readonly store: DocumentStore<T>;

  constructor(store: DocumentStore<T>) {
    this.store = store;
  }

  async search(query: ProductSearchQuery): Promise<ProductSearchPage<T>> {
    const start =
      query.bookmark === undefined ? undefined : decodeBookmark(query.bookmark, query.prefix);
    const rows = (await this.store.list())
      .filter((product) => query.category === undefined || product.category === query.category)
      .map((product) => ({ product, key: foldSearchKey(product.name) }))
      .filter((row) => row.key.startsWith(query.prefix))
      .sort((a, b) => compare(a.key, b.key) || compare(a.product.id, b.product.id))
      .filter(
        (row) =>
          start === undefined ||
          (compare(row.key, start.key) || compare(row.product.id, start.id)) >= 0
      );

    const next = rows[query.limit];
    return {
      products: rows.slice(0, query.limit).map((row) => row.product),
      bookmark: next === undefined ? null : encodeBookmark({ key: next.key, id: next.product.id }),
    };
  }
}
