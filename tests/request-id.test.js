import { describe, expect, it } from 'vitest';
import { requestIdFor } from '../src/request-id.js';

describe('idempotent request id reuse', () => {
  it('reuses a pending id only while the request content is identical', () => {
    let n = 0;
    const newId = () => `id-${++n}`;
    const first = requestIdFor(null, { name: '학생', phone: '01012345678' }, newId);
    expect(first.id).toBe('id-1');
    expect(requestIdFor(first, { name: '학생', phone: '01012345678' }, newId)).toBe(first);
    const changed = requestIdFor(first, { name: '학생', phone: '01012340000' }, newId);
    expect(changed.id).toBe('id-2');
    expect(requestIdFor(changed, { name: '학생', phone: '01012345678' }, newId).id).toBe('id-3');
  });

  it('adopts a stored id whose content is unknown only once, then binds it to that content', () => {
    let n = 0;
    const newId = () => `id-${++n}`;
    const restored = { id: 'stored', fingerprint: null };
    const bound = requestIdFor(restored, { a: 1 }, newId);
    expect(bound.id).toBe('stored');
    expect(requestIdFor(bound, { a: 2 }, newId).id).toBe('id-1');
  });
});
