// Complete unique-id keyset collection for Home destinations (open questions inbox and the legacy
// Home question count). Every row must be reachable, and any page that cannot prove it advanced the
// scan makes the whole result unprovable.
import { describe, expect, it } from 'vitest';
import { AdminPopulationError, collectIdKeyset, orderByCreatedAt } from '../src/portal/admin-population.js';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rowsOf = (count) => Array.from({ length: count }, (_, index) => ({ id: uuid(index + 1), created_at: '2026-12-01T00:00:00+00:00' }));
// A server double: rows ordered by id, gt(cursor), limit(pageSize). Records each request.
function server(rows) {
  const calls = [];
  const fetchPage = async (cursor, pageSize) => {
    calls.push(cursor);
    return rows.filter((row) => cursor === null || row.id > cursor).slice(0, pageSize).map((row) => ({ ...row }));
  };
  return { calls, fetchPage };
}

describe('collectIdKeyset — complete scan', () => {
  for (const [label, count, requests] of [
    ['no rows', 0, 1],
    ['a short page', 2, 2],
    ['exactly one full page', 3, 2],
    ['a full final page followed by an empty page', 6, 3],
    ['several pages with a short last page', 7, 4],
  ]) {
    it(`returns every row for ${label}`, async () => {
      const rows = rowsOf(count);
      const { calls, fetchPage } = server(rows);
      const result = await collectIdKeyset(fetchPage, 3);
      expect(result.map((row) => row.id)).toEqual(rows.map((row) => row.id));
      // The scan ends only on an empty page: a server row cap below pageSize can never truncate it.
      expect(calls).toHaveLength(requests);
      expect(calls[0]).toBe(null);
      if (count) expect(calls.at(-1)).toBe(rows.at(-1).id);
    });
  }

  it('keeps reading after a page shorter than requested (server-side row cap)', async () => {
    const rows = rowsOf(5);
    const capped = async (cursor) => rows.filter((row) => cursor === null || row.id > cursor).slice(0, 2);
    expect((await collectIdKeyset(capped, 3)).map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });

  it('passes a fetch error through unchanged (permission, network)', async () => {
    const denied = { code: '42501', message: 'permission denied' };
    await expect(collectIdKeyset(async () => { throw denied; }, 3)).rejects.toBe(denied);
  });
});

describe('collectIdKeyset — fails closed on an unprovable page', () => {
  const broken = {
    'a page that is not an array': [null],
    'an object page': [{ id: uuid(1) }],
    'a primitive row': [[uuid(1)]],
    'a row without an id': [[{ created_at: 'x' }]],
    'a non-UUID id': [[{ id: 'q-1' }]],
    'an uppercase UUID': [[{ id: '00000000-0000-4000-8000-00000000000A' }]],
    'a page larger than requested': [rowsOf(4)],
    'ids not strictly increasing inside a page': [[rowsOf(3)[1], rowsOf(3)[0]]],
    'a duplicate id inside a page': [[rowsOf(1)[0], rowsOf(1)[0]]],
    'a page that does not advance past the cursor': [rowsOf(3), rowsOf(3)],
    'a later page that repeats an earlier row': [rowsOf(3), [rowsOf(3)[2], ...rowsOf(5).slice(3)]],
  };
  for (const [label, pages] of Object.entries(broken)) {
    it(label, async () => {
      let index = 0;
      const fetchPage = async () => (index < pages.length ? pages[index++] : []);
      await expect(collectIdKeyset(fetchPage, 3)).rejects.toBeInstanceOf(AdminPopulationError);
    });
  }
});

describe('orderByCreatedAt — deterministic display order', () => {
  const at = (id, created_at) => ({ id: uuid(id), created_at });
  it('orders oldest first and breaks an exact created_at tie by id, whatever the input order', () => {
    const rows = [at(3, '2026-12-01T00:00:00+00:00'), at(1, '2026-12-01T00:00:00Z'), at(2, '2026-11-30T23:00:00Z'), at(4, '2026-12-01T09:00:00+09:00')];
    expect(orderByCreatedAt(rows, 'asc').map((row) => row.id)).toEqual([uuid(2), uuid(1), uuid(3), uuid(4)]);
    expect(orderByCreatedAt([...rows].reverse(), 'asc').map((row) => row.id)).toEqual([uuid(2), uuid(1), uuid(3), uuid(4)]);
  });
  it('orders newest first for the answered history, ties still by id descending', () => {
    const rows = [at(1, '2026-12-01T00:00:00Z'), at(2, '2026-12-01T00:00:00Z'), at(3, '2026-11-01T00:00:00Z')];
    expect(orderByCreatedAt(rows, 'desc').map((row) => row.id)).toEqual([uuid(2), uuid(1), uuid(3)]);
  });
  for (const bad of [null, '', 'yesterday', '2026-13-01T00:00:00Z', '2026-12-01', 1733011200000]) {
    it(`rejects an unprovable created_at (${JSON.stringify(bad)})`, () => {
      expect(() => orderByCreatedAt([at(1, '2026-12-01T00:00:00Z'), at(2, bad)], 'asc')).toThrow(AdminPopulationError);
    });
  }
});
