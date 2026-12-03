/**
 * Server HTTP handlers for `/api/admin/vault-sync` (Supabase Postgres search index mirror).
 *
 * Security & RBAC invariants:
 * - Authenticates strictly via Firebase ID token (`verifyAdminAiRequest`).
 * - Restricted to `super_admin` and `ops_admin` (`403` for `hr_admin`).
 * - Validates `http://` / `https://` URLs via `sanitizeHttpUrl`.
 * - Never writes internal/admin email addresses to `client_vault_index`.
 * - Gracefully returns `{ configured: false, source: "fallback" }` when Supabase isn't configured.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { sanitizeHttpUrl } from "@/components/admin/projects/types";
import {
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  getVaultPlatformDisplayLabel,
  normalizeVaultMonthKey,
  resolveVaultCategory,
  sanitizeVaultTags,
  type VaultPlatform,
} from "@/lib/admin/projectVault";
import { verifyAdminAiRequest, type AdminAiAuthDeps } from "@/lib/server/adminAiAuth";
import { buildBilingualSearchText, getSupabaseServerClient } from "@/lib/server/supabaseServer";

export interface AdminVaultSyncDeps extends AdminAiAuthDeps {
  supabase?: SupabaseClient | null;
  nowMs?: number;
}

export interface VaultSyncOutcome {
  status: number;
  body: Record<string, unknown>;
}

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const VALID_PLATFORMS = new Set<VaultPlatform>([
  "canva",
  "drive",
  "figma",
  "notion",
  "loom",
  "social",
  "other",
]);

function normalizeId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : "";
}

function cleanDisplayName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().slice(0, 80);
  if (!trimmed || trimmed.includes("@")) return fallback;
  return trimmed;
}

export async function handleAdminVaultSyncPost(params: {
  authHeader: string | null | undefined;
  body: unknown;
  deps?: AdminVaultSyncDeps;
}): Promise<VaultSyncOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }
  if (auth.role !== "super_admin" && auth.role !== "ops_admin") {
    return {
      status: 403,
      body: { error: "Forbidden: Client Vault sync is restricted to Super Admin and Operations Admin." },
    };
  }

  if (!params.body || typeof params.body !== "object") {
    return { status: 400, body: { error: "Invalid JSON payload." } };
  }

  const rec = params.body as Record<string, unknown>;
  const id = normalizeId(rec.id);
  const projectId = normalizeId(rec.projectId);
  const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 140) : "";
  const safeUrl = sanitizeHttpUrl(rec.url);

  if (!id || !projectId || !title) {
    return { status: 400, body: { error: "Valid id, projectId, and title are required." } };
  }
  if (!safeUrl) {
    return { status: 400, body: { error: "A valid http:// or https:// url is required." } };
  }

  const projectName =
    typeof rec.projectName === "string" ? rec.projectName.trim().slice(0, 120) : "";
  const clientName =
    typeof rec.clientName === "string" && rec.clientName.trim()
      ? rec.clientName.trim().slice(0, 120)
      : null;

  const rawPlatform = typeof rec.platform === "string" ? rec.platform.trim().toLowerCase() : "";
  const platform: VaultPlatform = VALID_PLATFORMS.has(rawPlatform as VaultPlatform)
    ? (rawPlatform as VaultPlatform)
    : detectVaultPlatformFromUrl(safeUrl);
  const customPlatformLabel =
    typeof rec.platformLabel === "string" && rec.platformLabel.trim()
      ? rec.platformLabel.trim().slice(0, 40)
      : null;
  const platformLabel = getVaultPlatformDisplayLabel(platform, customPlatformLabel);

  const resolvedCat = resolveVaultCategory(
    typeof rec.category === "string" ? rec.category : "assets",
    typeof rec.categoryLabel === "string" ? rec.categoryLabel : null,
  );
  const monthKey = normalizeVaultMonthKey(
    typeof rec.monthKey === "string" ? rec.monthKey : undefined,
  );
  const monthLabel =
    typeof rec.monthLabel === "string" && rec.monthLabel.trim()
      ? rec.monthLabel.trim().slice(0, 40)
      : formatVaultMonthLabel(monthKey);
  const description =
    typeof rec.description === "string" && rec.description.trim()
      ? rec.description.trim().slice(0, 1_200)
      : null;
  const tags = sanitizeVaultTags(
    Array.isArray(rec.tags)
      ? (rec.tags.filter((t): t is string => typeof t === "string"))
      : typeof rec.tags === "string"
        ? rec.tags
        : [],
  );

  const fallbackActorName = auth.role === "super_admin" ? "Super Admin" : "Operations Admin";
  const createdByName = cleanDisplayName(rec.createdByName, fallbackActorName);
  const updatedByName = cleanDisplayName(rec.updatedByName, fallbackActorName);

  const parsedUpdatedAt =
    typeof rec.updatedAt === "string" && rec.updatedAt.trim() ? Date.parse(rec.updatedAt) : NaN;
  const updatedAtIso = new Date(
    Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : (params.deps?.nowMs ?? Date.now()),
  ).toISOString();

  const searchText = buildBilingualSearchText([
    projectName,
    clientName,
    title,
    platform,
    platformLabel,
    resolvedCat.category,
    resolvedCat.categoryLabel,
    monthKey,
    monthLabel,
    description,
    ...tags,
    safeUrl,
  ]);

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  try {
    const { error } = await sb.from("client_vault_index").upsert(
      {
        id,
        project_id: projectId,
        project_name: projectName,
        client_name: clientName,
        title,
        url: safeUrl,
        platform,
        platform_label: platformLabel,
        category: resolvedCat.category,
        category_label: resolvedCat.categoryLabel,
        month_key: monthKey,
        month_label: monthLabel,
        description,
        tags,
        created_by_name: createdByName,
        updated_by_name: updatedByName,
        updated_at: updatedAtIso,
        search_text: searchText,
      },
      { onConflict: "id" },
    );

    if (error) {
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", id, error: error.message },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        id,
        error: err instanceof Error ? err.message : "Vault upsert failed.",
      },
    };
  }
}

export async function handleAdminVaultSyncDelete(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  body?: unknown;
  deps?: AdminVaultSyncDeps;
}): Promise<VaultSyncOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }
  if (auth.role !== "super_admin" && auth.role !== "ops_admin") {
    return {
      status: 403,
      body: { error: "Forbidden: Client Vault sync is restricted to Super Admin and Operations Admin." },
    };
  }

  const bodyRec =
    params.body && typeof params.body === "object"
      ? (params.body as Record<string, unknown>)
      : {};
  const id = normalizeId(params.searchParams.get("id") ?? bodyRec.id);
  const projectId = normalizeId(params.searchParams.get("projectId") ?? bodyRec.projectId);

  if (!id) {
    return { status: 400, body: { error: "Valid vault item id is required." } };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  try {
    let q = sb.from("client_vault_index").delete().eq("id", id);
    if (projectId) {
      q = q.eq("project_id", projectId);
    }
    const { error } = await q;

    if (error) {
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", id, error: error.message },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        id,
        error: err instanceof Error ? err.message : "Vault delete failed.",
      },
    };
  }
}
