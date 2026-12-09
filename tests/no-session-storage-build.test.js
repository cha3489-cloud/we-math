import { describe, expect, it } from 'vitest';
import { noSessionStorage } from '../scripts/no-session-storage.js';

const plugin = noSessionStorage();

describe('production browser storage boundary', () => {
  it('rewrites Supabase Realtime and Phoenix storage probes to memory-only storage', () => {
    for (const id of [
      '/node_modules/@supabase/realtime-js/dist/module/RealtimeClient.js',
      '/node_modules/@supabase/phoenix/assets/js/phoenix/socket.js',
    ]) {
      const source = 'const value = globalThis.sessionStorage; result.sessionStorage = options.sessionStorage;';
      const transformed = plugin.transform(source, id)?.code;
      expect(transformed).not.toContain('sessionStorage');
      expect(transformed).toContain('memorySessionStore');
    }
  });

  it('does not rewrite application or unrelated dependency code', () => {
    expect(plugin.transform('const sessionStorageValue = 1;', '/src/example.js')).toBeNull();
  });
});
