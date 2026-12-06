import './guardian-report.css';
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from './supabase-config.js';
import { mountGuardianReport } from './guardian-report.js';

// Anonymous, storage-free client: no session is read, persisted or refreshed on this page, and the
// address bar is never parsed for auth parameters.
const memoryStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storage: memoryStorage },
});

const api = {
  async read(token) {
    const { data, error } = await anon.rpc('read_shared_daily_report', { p_token: token });
    if (error) throw error;
    return data;
  },
};

mountGuardianReport(document, {
  hash: window.location.hash,
  replaceState: () => window.history.replaceState(null, '', window.location.pathname),
  api,
});
