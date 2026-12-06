// Public (publishable) project configuration only. Importing this module creates no client and touches
// no storage, so token-bearing pages such as /report/ can build an isolated anonymous client.
export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || 'https://tcpitbsrfouwmfkkdqhg.supabase.co';
export const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_-i657_vcEQefJ-SO6eIVPQ_fZLXYwdb';
