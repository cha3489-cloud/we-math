const TARGETS = ['/@supabase/phoenix/', '/@supabase/realtime-js/'];

/**
 * Supabase Realtime defaults to probing browser sessionStorage for a Phoenix
 * connection marker. Sequence runs in restricted browsers where that storage
 * is unavailable, so keep the same API flow but force the dependency onto its
 * built-in in-memory fallback. This transform is deliberately limited to the
 * two upstream packages and leaves application identifiers untouched.
 */
export function noSessionStorage() {
  return {
    name: 'sequence-no-session-storage',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replaceAll('\\', '/');
      if (!TARGETS.some((target) => normalized.includes(target))) return null;
      if (!code.includes('sessionStorage')) return null;
      return {
        code: code.replaceAll('sessionStorage', 'memorySessionStore'),
        map: null,
      };
    },
  };
}
