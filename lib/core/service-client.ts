// Adapted from LifePath lib/supabase/service.ts @ f664ba8
// Server only. Null until the owner adds a Supabase secret key to the host; callers turn their feature off.
import { createClient } from "@supabase/supabase-js";
export function serviceClient() {
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY, url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  return key && url ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
}
