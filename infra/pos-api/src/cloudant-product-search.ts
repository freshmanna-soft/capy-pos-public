/**
 * `ProductSearch` over a Cloudant MapReduce view.
 *
 * A view rather than a Mango index because the key is *derived* from the name (lower
 * case, accents removed). Mango can only index stored fields, which would mean
 * stamping a `searchKey` on every product — and `replaceProduct` and the other
 * writers that rebuild the document would silently drop it. The view folds the name
 * itself, so no write path has to know about search and nothing needs a backfill.
 *
 * Cloudant's view JavaScript engine has no `String.prototype.normalize`, so the map
 * function folds accents with a lookup table (Latin-1 Supplement). `foldSearchKey`
 * uses Unicode decomposition, which folds a superset; for a letter outside the table
 * the query is folded further than the stored key and will not match. That is the
 * accepted limit of this design.
 */
import { InvalidCursorError } from '../../shared/src/document-store.ts';
import { stripMeta, type CloudantStore } from './cloudant-store.ts';
import {
  decodeBookmark,
  encodeBookmark,
  type ProductSearch,
  type ProductSearchPage,
  type ProductSearchQuery,
  type SearchableProduct,
} from './product-search.ts';

export const PRODUCT_SEARCH_DDOC = 'product-search';
export const BY_NAME_VIEW = 'by_name';
export const BY_CATEGORY_VIEW = 'by_category';

/** Sorts after every character a folded name can contain; closes a prefix range. */
const RANGE_END = '\uffff';

const FOLD_FUNCTION = `function (name) {
    var from = '\\u00e0\\u00e1\\u00e2\\u00e3\\u00e4\\u00e5\\u00e7\\u00e8\\u00e9\\u00ea\\u00eb\\u00ec\\u00ed\\u00ee\\u00ef\\u00f1\\u00f2\\u00f3\\u00f4\\u00f5\\u00f6\\u00f9\\u00fa\\u00fb\\u00fc\\u00fd\\u00ff';
    var to = 'aaaaaaceeeeiiiinooooouuuuyy';
    var lower = name.toLowerCase();
    var out = '';
    for (var i = 0; i < lower.length; i++) {
      var at = from.indexOf(lower.charAt(i));
      out += at < 0 ? lower.charAt(i) : to.charAt(at);
    }
    return out.replace(/\\s+/g, ' ').replace(/^ | $/g, '');
  }`;

function mapFunction(emitExpression: string): string {
  return `function (doc) {
  if (typeof doc.name !== 'string' || typeof doc.category !== 'string') { return; }
  var fold = ${FOLD_FUNCTION};
  var key = fold(doc.name);
  emit(${emitExpression}, null);
}`;
}

/** The design document the migration installs; the exact text is compared to detect drift. */
export const PRODUCT_SEARCH_VIEWS = Object.freeze({
  [BY_NAME_VIEW]: { map: mapFunction('key') },
  [BY_CATEGORY_VIEW]: { map: mapFunction('[doc.category, key]') },
});

interface ViewRow {
  readonly id?: unknown;
  readonly key?: unknown;
  readonly doc?: Record<string, unknown>;
}

export class CloudantProductSearch<T extends SearchableProduct> implements ProductSearch<T> {
  private readonly store: CloudantStore<T>;

  constructor(store: CloudantStore<T>) {
    this.store = store;
  }

  async search(query: ProductSearchQuery): Promise<ProductSearchPage<T>> {
    const start =
      query.bookmark === undefined ? undefined : decodeBookmark(query.bookmark, query.prefix);
    const scoped = query.category !== undefined;
    const wrap = (name: string): unknown => (scoped ? [query.category, name] : name);

    const params = new URLSearchParams({
      start_key: JSON.stringify(wrap(start?.key ?? query.prefix)),
      end_key: JSON.stringify(wrap(`${query.prefix}${RANGE_END}`)),
      limit: String(query.limit + 1),
      include_docs: 'true',
    });
    if (start !== undefined) {
      params.set('start_key_doc_id', start.id);
    }

    const view = scoped ? BY_CATEGORY_VIEW : BY_NAME_VIEW;
    const response = await this.store.databaseRequest(
      'GET',
      `/_design/${PRODUCT_SEARCH_DDOC}/_view/${view}?${params}`
    );
    if (!response.ok) {
      throw new Error(`Cloudant product search failed with ${response.status}.`);
    }
    const body = (await response.json()) as { rows?: unknown };
    if (!Array.isArray(body.rows)) {
      throw new Error('Cloudant product search response is malformed.');
    }

    const rows = (body.rows as readonly ViewRow[]).filter(
      (row) => row.doc !== undefined && typeof row.id === 'string'
    );
    const next = rows[query.limit];
    const nextName = next === undefined ? undefined : nameOf(next.key);
    if (next !== undefined && nextName === undefined) {
      throw new InvalidCursorError();
    }
    return {
      products: rows
        .slice(0, query.limit)
        .map((row) => stripMeta<T>(row.doc as Record<string, unknown>)),
      bookmark:
        next === undefined || nextName === undefined
          ? null
          : encodeBookmark({ key: nameOf(next.key) as string, id: next.id as string }),
    };
  }
}

/** The folded name from a view key: the key itself, or the second element of `[category, name]`. */
function nameOf(key: unknown): string | undefined {
  if (typeof key === 'string') return key;
  if (Array.isArray(key) && typeof key[1] === 'string') return key[1];
  return undefined;
}
