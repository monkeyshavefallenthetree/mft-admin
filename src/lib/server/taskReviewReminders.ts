/**
 * Automated 15-Minute "Review by Sherif" Task Reminder Engine.
 *
 * Scans tasks currently in `status == "pending-approval"` (single equality query,
 * zero composite indexes required) and sends idempotent bell + Web Push reminders
 * to Sherif (`super_admin`) every 15 minutes until reviewed.
 *
 * Invoked unconditionally from `/api/cron/reconcile-shifts` (both Vercel Cron and
 * the Admin Dashboard watchdog), NEVER gated behind `activeSessions.length > 0`.
 */

import { toMillisSafe, type ShiftDateLike } from "@/lib/admin/shiftLifecycle";
import { resolveTaskAssigner } from "@/lib/admin/taskAttribution";
import type { FirestoreDocRecord, ServerFirestoreClient } from "@/lib/server/firestoreRest";
import {
  sendWebPushBatch,
  type StoredPushSubscription,
  type WebPushBatchResult,
  type WebPushPayload,
} from "@/lib/server/pushTransport";

export const SHERIF_REVIEW_REMINDER_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
export const SHERIF_REVIEW_REMINDER_MIN_GAP_MS = 14 * 60 * 1000; // 14 min anti-skew guard

export function formatSherifWaitingLabel(elapsedMs: number): string {
  const totalMinutes = Math.max(15, Math.floor(elapsedMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const remMins = totalMinutes % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

export interface SherifTaskReminderDetail {
  taskId: string;
  taskTitle: string;
  slot: number;
  minutesWaiting: number;
  hoursWaiting: number;
  dedupeId: string;
  notified: boolean;
}

export interface ReconcileSherifRemindersSummary {
  ok: boolean;
  nowMs: number;
  scanned: number;
  remindersSent: number;
  skippedTooRecent: number;
  skippedAlreadyDeduped: number;
  pushSent: number;
  pushFailed: number;
  details: SherifTaskReminderDetail[];
  errors: string[];
}

export interface ReconcileSherifRemindersDeps {
  firestore: ServerFirestoreClient;
  nowMs?: number;
  sendWebPush?: (
    subs: StoredPushSubscription[],
    payload: WebPushPayload,
  ) => Promise<WebPushBatchResult>;
}

function strTrim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseWorkerNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => strTrim(x)).filter(Boolean);
  }
  const s = strTrim(raw);
  if (!s || s.toLowerCase() === "unassigned") return [];
  return s
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
}

function collectSuperAdminPushSubscriptions(docs: FirestoreDocRecord[]): StoredPushSubscription[] {
  const subMap = new Map<string, StoredPushSubscription>();
  for (const d of docs) {
    const role = typeof d.data.role === "string" ? d.data.role : undefined;
    if (role && role !== "super_admin") continue;

    const addSub = (s: StoredPushSubscription) => {
      if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
        subMap.set(s.endpoint, s);
      }
    };

    if (Array.isArray(d.data.subscriptions)) {
      for (const s of d.data.subscriptions) {
        addSub(s as StoredPushSubscription);
      }
    } else if (d.data.subscription && typeof d.data.subscription === "object") {
      addSub(d.data.subscription as StoredPushSubscription);
    }
  }
  return Array.from(subMap.values());
}

export function buildSherifReminderDedupeId(
  taskId: string,
  reviewSinceMs: number,
  slot: number,
): string {
  const anchorSec = Math.floor(reviewSinceMs / 1000);
  return `sherif_review_rem_${taskId}_${anchorSec}_${slot}`
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 140);
}

export async function reconcileSherifTaskReminders(
  deps: ReconcileSherifRemindersDeps,
): Promise<ReconcileSherifRemindersSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const sendWeb =
    deps.sendWebPush ?? ((subs, payload) => sendWebPushBatch(subs, payload, { nowMs }));

  const summary: ReconcileSherifRemindersSummary = {
    ok: true,
    nowMs,
    scanned: 0,
    remindersSent: 0,
    skippedTooRecent: 0,
    skippedAlreadyDeduped: 0,
    pushSent: 0,
    pushFailed: 0,
    details: [],
    errors: [],
  };

  let pendingTasks: FirestoreDocRecord[] = [];
  try {
    pendingTasks = await deps.firestore.queryCollection("tasks", [
      { field: "status", op: "EQUAL", value: "pending-approval" },
    ]);
  } catch (err) {
    summary.ok = false;
    summary.errors.push(
      `tasks query error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return summary;
  }

  summary.scanned = pendingTasks.length;
  if (pendingTasks.length === 0) return summary;

  let cachedSuperAdminSubs: StoredPushSubscription[] | null = null;
  const loadSuperAdminSubs = async (): Promise<StoredPushSubscription[]> => {
    if (cachedSuperAdminSubs !== null) return cachedSuperAdminSubs;
    const docs: FirestoreDocRecord[] = [];
    try {
      const primary = await deps.firestore.queryCollection("adminPushSubscriptions", []);
      docs.push(...primary);
    } catch (err) {
      summary.errors.push(
        `adminPushSubscriptions warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      const fallback = await deps.firestore.queryCollection("alerts", [
        { field: "type", op: "EQUAL", value: "admin_push_sub" },
      ]);
      docs.push(...fallback);
    } catch {
      /* fallback optional */
    }
    cachedSuperAdminSubs = collectSuperAdminPushSubscriptions(docs);
    return cachedSuperAdminSubs;
  };

  for (const taskDoc of pendingTasks) {
    const t = taskDoc.data;
    const reviewSinceMs =
      toMillisSafe(t.sentToSherifReviewAt as ShiftDateLike) ??
      toMillisSafe(t.submittedForApprovalAt as ShiftDateLike) ??
      toMillisSafe(t.updatedAt as ShiftDateLike) ??
      toMillisSafe(t.createdAt as ShiftDateLike);

    if (reviewSinceMs === null) continue;

    const elapsedMs = nowMs - reviewSinceMs;
    if (elapsedMs < SHERIF_REVIEW_REMINDER_INTERVAL_MS) continue;

    const lastRemMs = toMillisSafe(t.lastSherifReminderAt as ShiftDateLike);
    if (lastRemMs !== null && nowMs - lastRemMs < SHERIF_REVIEW_REMINDER_MIN_GAP_MS) {
      summary.skippedTooRecent += 1;
      continue;
    }

    const slot = Math.floor(elapsedMs / SHERIF_REVIEW_REMINDER_INTERVAL_MS);
    if (slot < 1) continue;

    const dedupeId = buildSherifReminderDedupeId(taskDoc.id, reviewSinceMs, slot);
    const taskTitle = strTrim(t.title) || "Untitled Task";
    const projectId = strTrim(t.projectId) || null;
    const projectName = strTrim(t.projectName);
    const assigner = resolveTaskAssigner(t as Record<string, unknown>);
    const assignedByName = assigner.isLegacy ? null : assigner.label;
    const assignedByEmail = assigner.email;
    const workerNames = parseWorkerNames(t.assignedWorkerName);
    const finishedMs =
      toMillisSafe(t.finishedAt as ShiftDateLike) ??
      toMillisSafe(t.submittedForEditAt as ShiftDateLike) ??
      reviewSinceMs;
    const finishedAtIso = finishedMs ? new Date(finishedMs).toISOString() : null;
    const minutesWaiting = Math.max(15, Math.floor(elapsedMs / 60_000));
    const hoursWaiting = Number((minutesWaiting / 60).toFixed(2));
    const waitingLabel = formatSherifWaitingLabel(elapsedMs);
    const href = `/admin/tasks?task=${encodeURIComponent(taskDoc.id)}`;

    const metaBits = [
      projectName ? `Project: ${projectName}` : "",
      assignedByName ? `AM: ${assignedByName}` : "",
      workerNames.length > 0 ? `Team: ${workerNames.join(", ")}` : "",
    ].filter(Boolean);

    const title = `⏰ Review by Sherif (${waitingLabel} waiting): ${taskTitle}`;
    const body = `${metaBits.length > 0 ? `${metaBits.join(" · ")} — ` : ""}Waiting for Sherif's final approval. Tap to open task.`;

    try {
      const { created } = await deps.firestore.createDocumentIfAbsent(
        "adminNotifications",
        dedupeId,
        {
          targetRoles: ["super_admin"],
          targetEmails: null,
          category: "task",
          eventType: "sherif_review_reminder",
          taskStage: "pending-approval",
          title,
          body,
          href,
          actorUid: null,
          actorName: "Sherif Review Reminder",
          assignedByName,
          assignedByEmail,
          workerNames,
          finishedAtIso,
          editsCount: null,
          editsPreview: null,
          returnedBySherif: false,
          entityId: taskDoc.id,
          projectId,
          taskId: taskDoc.id,
          readBy: [],
          createdAt: new Date(nowMs),
        },
      );

      if (!created) {
        summary.skippedAlreadyDeduped += 1;
        continue;
      }

      summary.remindersSent += 1;
      summary.details.push({
        taskId: taskDoc.id,
        taskTitle,
        slot,
        minutesWaiting,
        hoursWaiting,
        dedupeId,
        notified: true,
      });

      const subs = await loadSuperAdminSubs();
      if (subs.length > 0) {
        const pushRes = await sendWeb(subs, {
          title,
          body,
          url: href,
          taskId: taskDoc.id,
          tag: `mft-sherif-rem-${taskDoc.id}`,
          urgent: true,
          requireInteraction: true,
        });
        summary.pushSent += pushRes.sent;
        summary.pushFailed += pushRes.failed;
      }

      await deps.firestore
        .patchDocument(`tasks/${taskDoc.id}`, {
          lastSherifReminderAt: new Date(nowMs),
        })
        .catch((err) => {
          summary.errors.push(
            `patch lastSherifReminderAt(${taskDoc.id}) warning: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } catch (err) {
      summary.errors.push(
        `reminder(${taskDoc.id}) error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return summary;
}
