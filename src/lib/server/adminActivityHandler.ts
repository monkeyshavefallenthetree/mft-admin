/**
 * Server HTTP handlers for `/api/admin/activity` (Supabase Postgres offload).
 *
 * Security & RBAC invariants:
 * - Authenticates via Firebase ID token (`verifyAdminAiRequest`).
 * - `POST`: allowed for any authenticated admin (`super_admin`, `ops_admin`, `hr_admin`);
 *   stamps authoritative `actor_email`, `actor_uid`, and `actor_role`.
 * - `GET`: strictly `super_admin` only (`403` for `ops_admin` and `hr_admin`).
 * - Gracefully returns `{ configured: false, source: "fallback" }` when Supabase isn't configured.
 */

import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { verifyAdminAiRequest, type AdminAiAuthDeps } from "@/lib/server/adminAiAuth";
import { getSupabaseServerClient, sanitizeIlikeQuery } from "@/lib/server/supabaseServer";

export interface AdminActivityDeps extends AdminAiAuthDeps {
  supabase?: SupabaseClient | null;
  nowMs?: number;
}

export interface ActivityHandlerOutcome {
  status: number;
  body: Record<string, unknown>;
}

interface DbActivityRow {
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

export async function handleAdminActivityPost(params: {
  authHeader: string | null | undefined;
  body: unknown;
  deps?: AdminActivityDeps;
}): Promise<ActivityHandlerOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  if (!params.body || typeof params.body !== "object") {
    return { status: 400, body: { error: "Invalid JSON payload." } };
  }
  const rec = params.body as Record<string, unknown>;
  const action = typeof rec.action === "string" ? rec.action.trim().slice(0, 64) : "";
  const entity = typeof rec.entity === "string" ? rec.entity.trim().slice(0, 64) : "";
  const label = typeof rec.label === "string" ? rec.label.trim().slice(0, 300) : "";
  const entityId =
    typeof rec.entityId === "string" && rec.entityId.trim()
      ? rec.entityId.trim().slice(0, 160)
      : null;
  const detail =
    typeof rec.detail === "string" && rec.detail.trim()
      ? rec.detail.trim().slice(0, 1_000)
      : null;

  if (!action || !entity || !label) {
    return { status: 400, body: { error: "action, entity, and label are required." } };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback" },
    };
  }

  const nowMs = params.deps?.nowMs ?? Date.now();
  const id = `act_${nowMs}_${crypto.randomUUID().slice(0, 8)}`;

  try {
    const { error } = await sb.from("activity_logs").insert({
      id,
      action,
      entity_type: entity,
      entity_id: entityId,
      label,
      detail,
      actor_email: auth.email,
      actor_uid: auth.uid,
      actor_role: auth.role,
      created_at: new Date(nowMs).toISOString(),
    });

    if (error) {
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", error: error.message },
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
        error: err instanceof Error ? err.message : "Insert failed.",
      },
    };
  }
}

export async function handleAdminActivityGet(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  deps?: AdminActivityDeps;
}): Promise<ActivityHandlerOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }
  if (auth.role !== "super_admin") {
    return {
      status: 403,
      body: { error: "Forbidden: Activity log audit view is restricted to Super Admin." },
    };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", items: [], total: 0 },
    };
  }

  const rawQ = String(params.searchParams.get("q") || "").trim();
  const entity = String(params.searchParams.get("entity") || "").trim().slice(0, 64);
  const actor = String(params.searchParams.get("actor") || "").trim().toLowerCase().slice(0, 120);
  const daysRaw = String(params.searchParams.get("days") || params.searchParams.get("range") || "30").trim();
  const rawLimit = Number(params.searchParams.get("limit"));
  const limitNum = Math.min(500, Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : 250));
  const rawOffset = Number(params.searchParams.get("offset"));
  const offsetNum = Math.max(0, Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0);

  try {
    let q = sb
      .from("activity_logs")
      .select(
        "id, action, entity_type, entity_id, label, detail, actor_email, actor_uid, actor_role, created_at",
        { count: "exact" },
      );

    if (daysRaw && daysRaw !== "all") {
      const daysNum = Number(daysRaw);
      if (Number.isFinite(daysNum) && daysNum > 0) {
        const nowMs = params.deps?.nowMs ?? Date.now();
        const sinceIso = new Date(nowMs - daysNum * 86_400_000).toISOString();
        q = q.gte("created_at", sinceIso);
      }
    }
    if (entity) q = q.eq("entity_type", entity);
    if (actor) q = q.eq("actor_email", actor);
    if (rawQ) {
      const safe = sanitizeIlikeQuery(rawQ);
      if (safe) {
        q = q.or(
          `label.ilike.%${safe}%,detail.ilike.%${safe}%,actor_email.ilike.%${safe}%,action.ilike.%${safe}%`,
        );
      }
    }

    const { data, count, error } = await q
      .order("created_at", { ascending: false })
      .range(offsetNum, offsetNum + limitNum - 1);

    if (error || !Array.isArray(data)) {
      return {
        status: 200,
        body: {
          ok: true,
          configured: true,
          source: "fallback",
          error: error?.message || "Failed loading activity logs.",
          items: [],
          total: 0,
        },
      };
    }

    const items = (data as DbActivityRow[]).map((r) => {
      const ms = Date.parse(r.created_at);
      return {
        id: r.id,
        action: r.action,
        entity: r.entity_type,
        entityId: r.entity_id,
        label: r.label,
        detail: r.detail,
        actorEmail: r.actor_email,
        actorUid: r.actor_uid,
        actorRole: r.actor_role,
        createdAt: r.created_at,
        createdAtMs: Number.isFinite(ms) ? ms : Date.now(),
      };
    });

    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "supabase",
        items,
        total: typeof count === "number" ? count : items.length,
      },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: err instanceof Error ? err.message : "Query failed.",
        items: [],
        total: 0,
      },
    };
  }
}
