import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleSolapiWebhook } from './handler.ts';

// Server-to-server endpoint for SOLAPI delivery reports. No browser origin, no JWT: requests are
// authenticated by the SOLAPI signature only. Disabled (503) until SOLAPI_WEBHOOK_SECRET is set.
const url = Deno.env.get('SUPABASE_URL')!;
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

Deno.serve(async (request) => {
  const service = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return handleSolapiWebhook(request, {
    env: { SOLAPI_WEBHOOK_SECRET: Deno.env.get('SOLAPI_WEBHOOK_SECRET') },
    nowSeconds: () => Math.floor(Date.now() / 1000),
    rpc: async (name, args) => {
      const { data, error } = await service.rpc(name, args);
      return { data, error };
    },
  });
});
