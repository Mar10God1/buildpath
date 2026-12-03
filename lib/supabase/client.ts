import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { DEMO_STORAGE_KEY, isDemoWindow } from "@/lib/core/demo";

export function createClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  if (!url || !key) {
    throw new Error("BuildPath Supabase environment variables are not configured.");
  }

  if (!isDemoWindow()) return createSupabaseClient(url, key);
  // The demo window has its own sign-in, and signing out ends only this window's: the account is shared.
  const demo = createSupabaseClient(url, key, { auth: { storage: window.sessionStorage, storageKey: DEMO_STORAGE_KEY, detectSessionInUrl: false } });
  const signOut = demo.auth.signOut.bind(demo.auth);
  demo.auth.signOut = () => signOut({ scope: "local" });
  return demo;
}
