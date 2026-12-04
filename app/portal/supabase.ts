import { createClient } from "@supabase/supabase-js";

const supabaseUrl = "https://coohutrnqcxjhkxprama.supabase.co";
const publishableKey = "sb_publishable_WwvZpvMkiHM3YOLhwty85g_wGZKQ84e";

type PortalKind = "admin" | "staff";

const documentSessions = new Map<string, string>();
const memoryStorage = {
  getItem: (key: string) => documentSessions.get(key) ?? null,
  setItem: (key: string, value: string) => { documentSessions.set(key, value); },
  removeItem: (key: string) => { documentSessions.delete(key); },
};

const portalAuthKey = (portal: PortalKind) => `laundry-loop-${portal}-auth-v2`;

function portalAuthStorage(portal: PortalKind) {
  if (typeof window === "undefined") return undefined;
  const isAndroidPos = /LaundryLoopPOS/i.test(window.navigator.userAgent)
    || new URLSearchParams(window.location.search).get("app") === "1";
  return portal === "admin" || isAndroidPos ? memoryStorage : window.sessionStorage;
}

export function forgetPortalSession(portal: PortalKind) {
  const key = portalAuthKey(portal);
  for (const suffix of ["", "-user"]) {
    memoryStorage.removeItem(key + suffix);
    window.localStorage.removeItem(key + suffix);
    window.sessionStorage.removeItem(key + suffix);
  }
}

export function createPortalSupabase(portal: PortalKind) {
  const storage = portalAuthStorage(portal);
  if (storage === memoryStorage) {
    // Clear tokens left by earlier builds without touching the active document session.
    const key = portalAuthKey(portal);
    for (const suffix of ["", "-user"]) {
      window.localStorage.removeItem(key + suffix);
      window.sessionStorage.removeItem(key + suffix);
    }
  }
  return createClient(supabaseUrl, publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: portalAuthKey(portal),
      storage,
    },
  });
}

type AttendanceMode = "in" | "out";

type ApiError = {
  error_description?: string;
  message?: string;
  msg?: string;
};

async function readApiError(response: Response) {
  const body = await response.json().catch(() => ({})) as ApiError;
  return body.error_description || body.message || body.msg || "The attendance request could not be completed.";
}

export async function runAttendanceAction(email: string, password: string, mode: AttendanceMode) {
  const loginResponse = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: publishableKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (!loginResponse.ok) throw new Error("Password is incorrect.");
  const login = await loginResponse.json() as { access_token?: string };
  if (!login.access_token) throw new Error("Attendance authentication did not return a valid session.");

  try {
    const rpcResponse = await fetch(`${supabaseUrl}/rest/v1/rpc/${mode === "in" ? "staff_check_in" : "staff_check_out"}`, {
      method: "POST",
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${login.access_token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    if (!rpcResponse.ok) throw new Error(await readApiError(rpcResponse));
  } finally {
    await fetch(`${supabaseUrl}/auth/v1/logout`, {
      method: "POST",
      headers: { apikey: publishableKey, Authorization: `Bearer ${login.access_token}` },
    }).catch(() => undefined);
  }
}
