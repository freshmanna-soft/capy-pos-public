/**
 * Server-side catalogue search: name prefix + category browse, in pages.
 *
 * `ScanProductSearch` is the in-memory implementation (tests, `POS_API_STORE=memory`).
 * It defines the behaviour every implementation must show; the Cloudant one runs the
 * same contract in `cloudant-product-search.test.mjs`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { InvalidCursorError, MemoryStore } from '../../shared/src/document-store.ts';
import { foldSearchKey, ScanProductSearch, MAX_SEARCH_TERM } from './product-search.ts';

export const product = (id, name, category = 'feed', extra = {}) => ({
  id,
  name,
  price: 2,
  category,
  stock: 5,
  description: '',
  createdAt: '2026-10-05T12:00:00.000Z',
  updatedAt: '2026-10-05T12:00:00.000Z',
  ...extra,
});

describe('foldSearchKey', () => {
  it('lower-cases, strips accents and collapses whitespace', () => {
    assert.equal(foldSearchKey('  Café   CON  Leche '), 'cafe con leche');
  });

  it('leaves digits and punctuation alone', () => {
    assert.equal(foldSearchKey('Pienso 25kg (Adulto)'), 'pienso 25kg (adulto)');
  });

  it('is empty for blank input', () => {
    assert.equal(foldSearchKey('   '), '');
  });
});

/**
 * The contract every ProductSearch implementation runs. `make(products)` returns a
 * search over a catalogue holding exactly those products.
 */
export function describeProductSearchContract(name, make) {
  describe(`${name} — ProductSearch contract`, () => {
    const catalogue = [
      product('1', 'Café molido', 'drinks'),
      product('2', 'Cafetera', 'home'),
      product('3', 'Cacao puro', 'drinks'),
      product('4', 'Té verde', 'drinks'),
      product('5', 'CAFÉ instantáneo', 'drinks'),
      product('6', 'Arroz', 'grocery'),
    ];

    it('matches a name prefix, ignoring case and accents', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: foldSearchKey('cafe'), limit: 50 });

      assert.deepEqual(page.products.map((p) => p.id).sort(), ['1', '2', '5']);
    });

    it('returns results in folded-name order', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: 'ca', limit: 50 });

      assert.deepEqual(
        page.products.map((p) => p.name),
        ['Cacao puro', 'CAFÉ instantáneo', 'Café molido', 'Cafetera']
      );
    });

    it('does not match the middle of a name', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: 'molido', limit: 50 });

      assert.deepEqual(page.products, []);
    });

    it('narrows by category', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: 'caf', category: 'drinks', limit: 50 });

      assert.deepEqual(page.products.map((p) => p.id).sort(), ['1', '5']);
    });

    it('browses a whole category when there is no prefix', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: '', category: 'drinks', limit: 50 });

      assert.deepEqual(page.products.map((p) => p.id).sort(), ['1', '3', '4', '5']);
    });

    it('pages with a bookmark and reports the end', async () => {
      const search = await make(catalogue);
      const seen = [];
      let bookmark;
      let guard = 0;
      do {
        const page = await search.search({ prefix: '', category: 'drinks', limit: 3, bookmark });
        assert.ok(page.products.length <= 3);
        seen.push(...page.products.map((p) => p.id));
        bookmark = page.bookmark ?? undefined;
        guard += 1;
      } while (bookmark !== undefined && guard < 10);

      assert.deepEqual(seen.sort(), ['1', '3', '4', '5']);
    });

    it('has no bookmark when the page is not full', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: 'arr', limit: 50 });

      assert.equal(page.bookmark, null);
    });

    it('refuses a bookmark it did not issue', async () => {
      const search = await make(catalogue);

      await assert.rejects(
        () => search.search({ prefix: 'caf', limit: 2, bookmark: 'not-a-bookmark!' }),
        InvalidCursorError
      );
    });

    it('returns nothing for an unknown category', async () => {
      const search = await make(catalogue);
      const page = await search.search({ prefix: '', category: 'nope', limit: 50 });

      assert.deepEqual(page.products, []);
      assert.equal(page.bookmark, null);
    });
  });
}

describeProductSearchContract(
  'ScanProductSearch',
  (products) => new ScanProductSearch(new MemoryStore(products))
);

describe('ScanProductSearch', () => {
  it('finds products that were stored without a searchKey', async () => {
    // Everything written before this feature has no stored key; the scan folds on the fly.
    const search = new ScanProductSearch(new MemoryStore([product('1', 'Café')]));

    const page = await search.search({ prefix: 'caf', limit: 10 });

    assert.equal(page.products.length, 1);
  });

  it('exposes the longest term it will fold', () => {
    assert.equal(MAX_SEARCH_TERM, 64);
  });
});
