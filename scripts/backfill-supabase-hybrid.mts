/**
 * Idempotent CLI backfill script migrating historical Firestore records into Supabase Postgres:
 * - `projects/{projectId}/vaultItems/{itemId}` (collectionGroup) -> `public.client_vault_index`
 * - `activityLog` -> `public.activity_logs`
 * - `aiChatSessions` (admin + worker, stripping telemetry from worker messages) -> `public.ai_chat_sessions`
 *
 * Usage:
 *   node scripts/backfill-supabase-hybrid.mts --dry-run
 *   node scripts/backfill-supabase-hybrid.mts --only=vault
 *   node scripts/backfill-supabase-hybrid.mts --only=activity,sessions --batch-size=100
 */

import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FirestoreDocRecord } from "../src/lib/server/firestoreRest";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");
const HOOK_KEY = Symbol.for("mft.admin.aliasHook");

if (!(globalThis as Record<symbol, unknown>)[HOOK_KEY]) {
  (globalThis as Record<symbol, unknown>)[HOOK_KEY] = true;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const base = path.join(srcDir, specifier.slice(2));
        for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
          const candidate = base + ext;
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const base = path.resolve(parentDir, specifier);
        for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
          const candidate = base + ext;
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const { sanitizeHttpUrl } = await import("../src/components/admin/projects/types.ts");
const {
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  getVaultPlatformDisplayLabel,
  normalizeVaultMonthKey,
  resolveVaultCategory,
  sanitizeVaultTags,
} = await import("../src/lib/admin/projectVault.ts");
const {
  buildBilingualSearchText,
  getSupabaseServerClient,
} = await import("../src/lib/server/supabaseServer.ts");
const {
  createFirestoreRestClient,
  resolveServerFirestoreBearerToken,
} = await import("../src/lib/server/firestoreRest.ts");
const { toMillisSafe } = await import("../src/lib/admin/shiftLifecycle.ts");

export type BackfillTarget = "vault" | "activity" | "sessions";

export interface BackfillCliOptions {
  dryRun: boolean;
  targets: Set<BackfillTarget>;
  batchSize: number;
}

const VALID_PLATFORMS = new Set([
  "canva",
  "drive",
  "figma",
  "notion",
  "loom",
  "social",
  "other",
]);

function cleanDisplayName(raw: unknown, fallback = "Team"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().slice(0, 80);
  if (!trimmed || trimmed.includes("@")) return fallback;
  return trimmed;
}

function toIsoSafe(raw: unknown, fallbackIso?: string): string {
  const ms = toMillisSafe(raw as never);
  if (ms && Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (fallbackIso) {
    const parsedFallback = Date.parse(fallbackIso);
    if (Number.isFinite(parsedFallback)) return new Date(parsedFallback).toISOString();
  }
  return new Date().toISOString();
}

function toEpochMsSafe(raw: unknown, fallbackMs = Date.now()): number {
  const ms = toMillisSafe(raw as never);
  if (ms && Number.isFinite(ms)) return ms;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

export function loadEnvLocalIntoProcess(envPath = path.join(rootDir, ".env.local")): void {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key || process.env[key] !== undefined) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

export function parseBackfillCliArgs(argv: string[]): BackfillCliOptions {
  let dryRun = false;
  let batchSize = 100;
  const targets = new Set<BackfillTarget>();

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("--only=")) {
      const val = arg.slice("--only=".length).trim().toLowerCase();
      for (const part of val.split(",")) {
        const clean = part.trim();
        if (clean === "vault" || clean === "activity" || clean === "sessions") {
          targets.add(clean);
        } else if (clean) {
          throw new Error(`Invalid --only value "${clean}". Use vault, activity, or sessions.`);
        }
      }
    } else if (arg.startsWith("--batch-size=")) {
      const n = Number(arg.slice("--batch-size=".length));
      if (!Number.isFinite(n) || n < 1) {
        throw new Error(`Invalid --batch-size "${arg}".`);
      }
      batchSize = Math.min(500, Math.max(1, Math.round(n)));
    }
  }

  if (targets.size === 0) {
    targets.add("vault");
    targets.add("activity");
    targets.add("sessions");
  }

  return { dryRun, targets, batchSize };
}

export function sanitizeWorkerMessagesForBackfill(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw.slice(-50)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    const content = typeof rec.content === "string" ? rec.content.slice(0, 10_000) : "";
    if (!role || !content.trim()) continue;

    const clean: Record<string, unknown> = {
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 96) : `wmsg_${out.length}`,
      role,
      content,
      createdAt: toEpochMsSafe(rec.createdAt),
    };
    if (rec.mode === "llm" || rec.mode === "local" || rec.mode === "guardrail") {
      clean.mode = rec.mode;
    }
    if (typeof rec.blocked === "boolean") clean.blocked = rec.blocked;
    if (Array.isArray(rec.actions)) clean.actions = rec.actions;
    if (rec.inputSource === "text" || rec.inputSource === "voice") {
      clean.inputSource = rec.inputSource;
    }
    if (rec.feedback === "up" || rec.feedback === "down") clean.feedback = rec.feedback;
    if (typeof rec.feedbackNote === "string" && rec.feedbackNote.trim()) {
      clean.feedbackNote = rec.feedbackNote.trim().slice(0, 800);
    }
    out.push(clean);
  }
  return out;
}

export function mapVaultDocToIndexRow(
  doc: FirestoreDocRecord,
  projectMap: Map<string, { name: string; clientName: string | null }>,
): Record<string, unknown> | null {
  const d = doc.data || {};
  const pathMatch = /^projects\/([^/]+)\/vaultItems\//.exec(
    String(doc.path || "").replace(/^\/+/, ""),
  );
  const projectId =
    (typeof d.projectId === "string" && d.projectId.trim()) ||
    (pathMatch ? pathMatch[1]! : "");
  const safeUrl = sanitizeHttpUrl(d.url);
  if (!doc.id || !projectId || !safeUrl) return null;

  const projMeta = projectMap.get(projectId);
  const projectName =
    (typeof d.projectName === "string" && d.projectName.trim()) ||
    projMeta?.name ||
    projectId;
  const clientName =
    typeof d.clientName === "string" && d.clientName.trim()
      ? d.clientName.trim().slice(0, 120)
      : projMeta?.clientName ?? null;

  const rawPlat = typeof d.platform === "string" ? d.platform.trim().toLowerCase() : "";
  const platform = VALID_PLATFORMS.has(rawPlat)
    ? (rawPlat as Parameters<typeof getVaultPlatformDisplayLabel>[0])
    : detectVaultPlatformFromUrl(safeUrl);
  const platformLabel = getVaultPlatformDisplayLabel(
    platform,
    typeof d.platformLabel === "string" ? d.platformLabel : null,
  );
  const resolvedCat = resolveVaultCategory(
    typeof d.category === "string" ? d.category : "assets",
    typeof d.categoryLabel === "string" ? d.categoryLabel : null,
  );
  const monthKey = normalizeVaultMonthKey(
    typeof d.monthKey === "string" ? d.monthKey : undefined,
  );
  const monthLabel =
    typeof d.monthLabel === "string" && d.monthLabel.trim()
      ? d.monthLabel.trim().slice(0, 40)
      : formatVaultMonthLabel(monthKey);
  const title =
    typeof d.title === "string" && d.title.trim()
      ? d.title.trim().slice(0, 140)
      : "Vault Link";
  const description =
    typeof d.description === "string" && d.description.trim()
      ? d.description.trim().slice(0, 1_200)
      : null;
  const tags = sanitizeVaultTags(
    Array.isArray(d.tags)
      ? d.tags.filter((t): t is string => typeof t === "string")
      : typeof d.tags === "string"
        ? d.tags
        : [],
  );

  const createdByName = cleanDisplayName(d.createdByName, "Team");
  const updatedByName = cleanDisplayName(d.updatedByName, createdByName);
  const updatedAt = toIsoSafe(d.updatedAt ?? d.createdAt, doc.updateTime);

  return {
    id: doc.id,
    project_id: projectId,
    project_name: projectName.slice(0, 120),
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
    updated_at: updatedAt,
    search_text: buildBilingualSearchText([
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
    ]),
  };
}

export function mapActivityDocToRow(doc: FirestoreDocRecord): Record<string, unknown> | null {
  const d = doc.data || {};
  const action = typeof d.action === "string" ? d.action.trim().slice(0, 64) : "";
  const entityType = typeof d.entity === "string" ? d.entity.trim().slice(0, 64) : "";
  const label = typeof d.label === "string" ? d.label.trim().slice(0, 300) : "";
  if (!doc.id || !action || !entityType || !label) return null;

  return {
    id: doc.id,
    action,
    entity_type: entityType,
    entity_id:
      typeof d.entityId === "string" && d.entityId.trim() ? d.entityId.trim().slice(0, 160) : null,
    label,
    detail: typeof d.detail === "string" && d.detail.trim() ? d.detail.trim().slice(0, 1_000) : null,
    actor_email:
      typeof d.actorEmail === "string" && d.actorEmail.trim()
        ? d.actorEmail.trim().toLowerCase().slice(0, 160)
        : "unknown",
    actor_uid:
      typeof d.actorUid === "string" && d.actorUid.trim() ? d.actorUid.trim().slice(0, 128) : null,
    actor_role:
      typeof d.actorRole === "string" && d.actorRole.trim()
        ? d.actorRole.trim().slice(0, 64)
        : null,
    created_at: toIsoSafe(d.createdAt, doc.updateTime),
  };
}

export function mapSessionDocToRow(doc: FirestoreDocRecord): Record<string, unknown> | null {
  const d = doc.data || {};
  const ownerUid = typeof d.ownerUid === "string" ? d.ownerUid.trim() : "";
  if (!doc.id || !ownerUid) return null;

  const app = d.app === "worker" ? "worker" : "admin";
  const messages =
    app === "worker"
      ? sanitizeWorkerMessagesForBackfill(d.messages)
      : Array.isArray(d.messages)
        ? d.messages
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
            .slice(-80)
        : [];
  if (messages.length === 0) return null;

  const firstMsg = messages[0];
  const lastMsg = messages[messages.length - 1];
  const createdAtMs = toEpochMsSafe(d.createdAt, toEpochMsSafe(firstMsg?.createdAt));
  const updatedAtMs = Math.max(
    createdAtMs,
    toEpochMsSafe(d.updatedAt, toEpochMsSafe(lastMsg?.createdAt, createdAtMs)),
  );
  const flaggedCount = messages.filter((m) => m.feedback === "down").length;
  const lastContent = typeof lastMsg?.content === "string" ? lastMsg.content : "";
  const lastPreview =
    typeof d.lastPreview === "string" && d.lastPreview.trim()
      ? d.lastPreview.trim().slice(0, 120)
      : lastContent.replace(/\s+/g, " ").trim().slice(0, 120);
  const firstUser = messages.find(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.trim().length > 0,
  );
  const title =
    typeof d.title === "string" && d.title.trim()
      ? d.title.trim().slice(0, 120)
      : firstUser && typeof firstUser.content === "string"
        ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 64)
        : app === "worker"
          ? "Worker Chat"
          : "AI Session";

  const ownerEmail =
    typeof d.ownerEmail === "string" && d.ownerEmail.trim()
      ? d.ownerEmail.trim().toLowerCase().slice(0, 160)
      : null;
  const ownerName =
    typeof d.ownerName === "string" && d.ownerName.trim()
      ? d.ownerName.trim().slice(0, 120)
      : null;

  return {
    id: doc.id,
    app,
    owner_uid: ownerUid,
    owner_email: ownerEmail,
    owner_name: ownerName,
    role: typeof d.role === "string" && d.role.trim() ? d.role.trim().slice(0, 64) : "member",
    title,
    message_count:
      typeof d.messageCount === "number" && Number.isFinite(d.messageCount)
        ? Math.max(messages.length, Math.round(d.messageCount))
        : messages.length,
    flagged_count: flaggedCount,
    last_preview: lastPreview,
    messages,
    search_text: buildBilingualSearchText([
      title,
      lastPreview,
      ownerName,
      ownerEmail,
      ...messages.map((m) => `${String(m.content || "")} ${String(m.feedbackNote || "")}`),
    ]),
    created_at: new Date(createdAtMs).toISOString(),
    updated_at: new Date(updatedAtMs).toISOString(),
  };
}

async function upsertInBatches(
  sb: NonNullable<ReturnType<typeof getSupabaseServerClient>>,
  table: string,
  rows: Array<Record<string, unknown>>,
  batchSize: number,
  dryRun: boolean,
): Promise<number> {
  if (dryRun || rows.length === 0) return 0;
  let upserted = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const { error } = await sb.from(table).upsert(chunk, { onConflict: "id" });
    if (error) {
      throw new Error(`Supabase upsert into "${table}" failed at offset ${i}: ${error.message}`);
    }
    upserted += chunk.length;
  }
  return upserted;
}

async function main() {
  loadEnvLocalIntoProcess();
  const opts = parseBackfillCliArgs(process.argv.slice(2));

  const fsAuth = await resolveServerFirestoreBearerToken(process.env.FIREBASE_ID_TOKEN || null);
  if (!fsAuth) {
    console.error(
      "[backfill] Unable to authenticate with Firestore. Configure FIREBASE_SERVICE_ACCOUNT_JSON, CRON_ADMIN_EMAIL/CRON_ADMIN_PASSWORD, or FIREBASE_ID_TOKEN.",
    );
    process.exitCode = 1;
    return;
  }

  const sb = opts.dryRun ? null : getSupabaseServerClient();
  if (!opts.dryRun && !sb) {
    console.error(
      "[backfill] SUPABASE_URL + server-only SUPABASE_SERVICE_ROLE_KEY are required unless running with --dry-run.",
    );
    process.exitCode = 1;
    return;
  }

  const firestore = createFirestoreRestClient(fsAuth.token);
  const summary: Record<string, { read: number; prepared: number; skipped: number; upserted: number }> =
    {};

  if (opts.targets.has("vault")) {
    const projectDocs = await firestore.queryCollection("projects", []);
    const projectMap = new Map<string, { name: string; clientName: string | null }>();
    for (const p of projectDocs) {
      const name = typeof p.data.name === "string" && p.data.name.trim() ? p.data.name.trim() : p.id;
      const clientName =
        typeof p.data.clientName === "string" && p.data.clientName.trim()
          ? p.data.clientName.trim()
          : null;
      projectMap.set(p.id, { name, clientName });
    }

    const vaultDocs = (await firestore.queryCollectionGroup?.("vaultItems", [])) ?? [];
    const rows: Array<Record<string, unknown>> = [];
    for (const doc of vaultDocs) {
      const row = mapVaultDocToIndexRow(doc, projectMap);
      if (row) rows.push(row);
    }
    const upserted = sb
      ? await upsertInBatches(sb, "client_vault_index", rows, opts.batchSize, opts.dryRun)
      : 0;
    summary.vault = {
      read: vaultDocs.length,
      prepared: rows.length,
      skipped: vaultDocs.length - rows.length,
      upserted,
    };
  }

  if (opts.targets.has("activity")) {
    const actDocs = await firestore.queryCollection("activityLog", []);
    const rows: Array<Record<string, unknown>> = [];
    for (const doc of actDocs) {
      const row = mapActivityDocToRow(doc);
      if (row) rows.push(row);
    }
    const upserted = sb
      ? await upsertInBatches(sb, "activity_logs", rows, opts.batchSize, opts.dryRun)
      : 0;
    summary.activity = {
      read: actDocs.length,
      prepared: rows.length,
      skipped: actDocs.length - rows.length,
      upserted,
    };
  }

  if (opts.targets.has("sessions")) {
    const sessDocs = await firestore.queryCollection("aiChatSessions", []);
    const rows: Array<Record<string, unknown>> = [];
    for (const doc of sessDocs) {
      const row = mapSessionDocToRow(doc);
      if (row) rows.push(row);
    }
    const upserted = sb
      ? await upsertInBatches(sb, "ai_chat_sessions", rows, opts.batchSize, opts.dryRun)
      : 0;
    summary.sessions = {
      read: sessDocs.length,
      prepared: rows.length,
      skipped: sessDocs.length - rows.length,
      upserted,
    };
  }

  console.log(
    JSON.stringify(
      {
        dryRun: opts.dryRun,
        authMode: fsAuth.authMode,
        batchSize: opts.batchSize,
        summary,
      },
      null,
      2,
    ),
  );
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[backfill] Failed:", err instanceof Error ? err.stack || err.message : err);
    process.exitCode = 1;
  });
}
