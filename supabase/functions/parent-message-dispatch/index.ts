import { createClient } from 'npm:@supabase/supabase-js@2';
import { isAllowedOrigin, productionOrigin } from '../_shared/origin.ts';
import { runDispatch } from './domain.ts';

// Runs the parent-message outbox. Callable by an authenticated admin (manual "발송 처리")
// or by a scheduler presenting the service role key. Provider defaults to dry-run; the live
// SOLAPI provider is enabled only when every server-side gate in loadSolapiConfig passes.
const url = Deno.env.get('SUPABASE_URL')!;
const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const json = (body: unknown, status: number, origin: string) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'access-control-allow-origin': origin, 'vary': 'Origin' },
});

Deno.serve(async (request) => {
  const origin = request.headers.get('origin') ?? productionOrigin;
  if (!isAllowedOrigin(origin)) return new Response(JSON.stringify({ error: 'origin denied' }), { status: 403, headers: { 'content-type': 'application/json', 'vary': 'Origin' } });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, apikey, content-type', 'access-control-allow-methods': 'POST', 'vary': 'Origin' } });
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, origin);

  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  if (!token) return json({ error: 'unauthorized' }, 401, origin);
  if (token !== serviceKey) {
    const userClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: 'Bearer ' + token } } });
    const { data: isAdmin, error } = await userClient.rpc('is_admin');
    if (error || isAdmin !== true) return json({ error: 'forbidden' }, 403, origin);
  }

  const service = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const result = await runDispatch({
    // Server-side secrets only. Values are never logged or returned.
    env: Deno.env.toObject(),
    rpc: async (name, args) => {
      const { data, error } = await service.rpc(name, args);
      return { data, error };
    },
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  });
  return json(result.body, result.status, origin);
});
