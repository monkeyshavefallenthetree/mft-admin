/**
 * Server-only Supabase Postgres client & safe query helpers (`mft-admin`).
 *
 * Security invariants:
 * - Strictly server-side: ONLY imports inside Next.js API routes / server helpers.
 * - Uses `SUPABASE_SERVICE_ROLE_KEY` (NEVER `NEXT_PUBLIC_` and explicitly rejects `sb_publishable_*`).
 * - Returns `null` when Supabase env vars are missing so callers gracefully fall back to Firestore.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type SupabaseServerEnv = Record<string, string | undefined>;

export interface SupabaseServerConfig {
  url: string;
  serviceRoleKey: string;
}

export interface SupabaseServerOptions {
  env?: SupabaseServerEnv;
  fetchImpl?: typeof fetch;
  /** Allows tests to inject a mock Supabase client OR explicitly pass `null` to disable Supabase. */
  clientOverride?: SupabaseClient | null;
}

export interface ClientVaultIndexRow {
  id: string;
  project_id: string;
  project_name: string;
  client_name: string | null;
  title: string;
  url: string;
  platform: string;
  platform_label: string | null;
  category: string;
  category_label: string;
  month_key: string;
  month_label: string;
  description: string | null;
  tags: string[];
  created_by_name: string;
  updated_by_name: string;
  updated_at: string;
}

let cachedDefaultClient: { cacheKey: string; client: SupabaseClient } | null = null;

/**
 * Resolves `SUPABASE_URL` + server-only `SUPABASE_SERVICE_ROLE_KEY`.
 * Rejects empty values, non-HTTP URLs, and browser publishable keys (`sb_publishable_*`).
 */
export function resolveSupabaseServerConfig(
  env: SupabaseServerEnv = process.env,
): SupabaseServerConfig | null {
  const url = String(env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceRoleKey = String(
    env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || "",
  ).trim();

  if (!url || !serviceRoleKey) return null;
  if (!/^https?:\/\/.+/i.test(url)) return null;
  if (/^sb_publishable_/i.test(serviceRoleKey)) return null;

  return { url, serviceRoleKey };
}

export function isSupabaseServerConfigured(env: SupabaseServerEnv = process.env): boolean {
  return resolveSupabaseServerConfig(env) !== null;
}

/**
 * Returns a stateless server-side Supabase client (`service_role`), or `null`
 * if unconfigured (triggering automatic Firestore/local fallback).
 */
export function getSupabaseServerClient(
  opts: SupabaseServerOptions = {},
): SupabaseClient | null {
  if (opts.clientOverride !== undefined) {
    return opts.clientOverride;
  }

  const cfg = resolveSupabaseServerConfig(opts.env ?? process.env);
  if (!cfg) return null;

  const canCache = opts.env === undefined && opts.fetchImpl === undefined;
  const cacheKey = `${cfg.url}|${cfg.serviceRoleKey}`;
  if (canCache && cachedDefaultClient && cachedDefaultClient.cacheKey === cacheKey) {
    return cachedDefaultClient.client;
  }

  const client = createClient(cfg.url, cfg.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    ...(opts.fetchImpl ? { global: { fetch: opts.fetchImpl } } : {}),
  });

  if (canCache) {
    cachedDefaultClient = { cacheKey, client };
  }
  return client;
}

/** Builds normalized whitespace-collapsed bilingual (Arabic + English) searchable text. */
export function buildBilingualSearchText(
  parts: Array<string | null | undefined>,
  maxChars = 6_000,
): string {
  const merged = parts
    .map((p) => (typeof p === "string" ? p.replace(/\s+/g, " ").trim() : ""))
    .filter(Boolean)
    .join(" ");
  if (merged.length <= maxChars) return merged;
  return merged.slice(0, maxChars).trim();
}

/** Escapes special LIKE / PostgREST `.or(...)` characters before interpolating into `.ilike`. */
export function sanitizeIlikeQuery(raw: string): string {
  return String(raw || "")
    .replace(/[,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/[\\%_]/g, "\\$&");
}

/**
 * Queries `public.client_vault_index` with optional equality filters.
 * Returns `{ configured: false, rows: null }` if Supabase is unconfigured or errors
 * so callers seamlessly fall back to Firestore.
 */
export async function queryClientVaultIndex(opts: {
  projectId?: string;
  platform?: string;
  category?: string;
  monthKey?: string;
  limit?: number;
  supabase?: SupabaseClient | null;
  env?: SupabaseServerEnv;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ configured: boolean; rows: ClientVaultIndexRow[] | null }> {
  const sb = getSupabaseServerClient({
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    clientOverride: opts.supabase,
  });
  if (!sb) {
    return { configured: false, rows: null };
  }

  try {
    let q = sb
      .from("client_vault_index")
      .select(
        "id, project_id, project_name, client_name, title, url, platform, platform_label, category, category_label, month_key, month_label, description, tags, created_by_name, updated_by_name, updated_at",
      );

    const projectId = opts.projectId?.trim();
    if (projectId) q = q.eq("project_id", projectId);

    const platform = opts.platform?.trim().toLowerCase();
    if (platform && platform !== "all") q = q.eq("platform", platform);

    const category = opts.category?.trim().toLowerCase();
    if (category && category !== "all") q = q.eq("category", category);

    const monthKey = opts.monthKey?.trim().toLowerCase();
    if (monthKey && monthKey !== "all") q = q.eq("month_key", monthKey);

    const maxRows = Math.min(500, Math.max(1, Math.round(opts.limit ?? 300)));
    const { data, error } = await q.order("updated_at", { ascending: false }).limit(maxRows);

    if (error || !Array.isArray(data)) {
      if (error) {
        console.warn("[supabaseServer] queryClientVaultIndex error:", error.message);
      }
      return { configured: true, rows: null };
    }

    return {
      configured: true,
      rows: data as ClientVaultIndexRow[],
    };
  } catch (err) {
    console.warn(
      "[supabaseServer] queryClientVaultIndex failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { configured: true, rows: null };
  }
}

export interface ActivityLogSearchRow {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  label: string;
  detail: string | null;
  actor_email: string;
  actor_uid: string | null;
  actor_role: string | null;
  created_at: string;
}

/**
 * Queries `public.activity_logs` for Super Admin AI audit investigations (0 Firestore reads on hit).
 */
export async function queryActivityLogsFromSupabase(opts: {
  q?: string;
  entityType?: string;
  action?: string;
  actorEmail?: string;
  fromIso?: string;
  toIso?: string;
  limit?: number;
  supabase?: SupabaseClient | null;
  env?: SupabaseServerEnv;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ configured: boolean; source: "supabase" | "fallback"; rows: ActivityLogSearchRow[] }> {
  const sb = getSupabaseServerClient({
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    clientOverride: opts.supabase,
  });
  if (!sb) {
    return { configured: false, source: "fallback", rows: [] };
  }

  try {
    let q = sb
      .from("activity_logs")
      .select("id, action, entity_type, entity_id, label, detail, actor_email, actor_uid, actor_role, created_at");

    const entityType = opts.entityType?.trim();
    if (entityType && entityType !== "all") q = q.eq("entity_type", entityType);

    const action = opts.action?.trim();
    if (action && action !== "all") q = q.eq("action", action);

    const actorEmail = opts.actorEmail?.trim().toLowerCase();
    if (actorEmail) q = q.eq("actor_email", actorEmail);

    if (opts.fromIso) q = q.gte("created_at", opts.fromIso);

    const rawQ = opts.q?.trim();
    if (rawQ) {
      const safe = sanitizeIlikeQuery(rawQ);
      if (safe) {
        q = q.or(`label.ilike.%${safe}%,detail.ilike.%${safe}%,actor_email.ilike.%${safe}%`);
      }
    }

    const maxRows = Math.min(100, Math.max(1, Math.round(opts.limit ?? 40)));
    const { data, error } = await q.order("created_at", { ascending: false }).limit(maxRows);
    if (error || !Array.isArray(data)) {
      return { configured: true, source: "fallback", rows: [] };
    }

    let rows = data as ActivityLogSearchRow[];
    if (opts.toIso) {
      rows = rows.filter((r) => !r.created_at || r.created_at <= opts.toIso!);
    }
    return { configured: true, source: "supabase", rows };
  } catch {
    return { configured: true, source: "fallback", rows: [] };
  }
}
