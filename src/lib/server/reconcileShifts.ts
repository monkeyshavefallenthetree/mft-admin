import { cairoYmd, formatCairoTime, parseYmdParts } from "@/lib/admin/cairoTime";
import {
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  evaluateShiftLifecycle,
  isMissionSession,
  toMillisSafe,
  type ShiftSessionInput,
} from "@/lib/admin/shiftLifecycle";
import {
  isStaffShiftRole,
  isVerifiedAdminStaffSession,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";
import type { Policy2026SettingsFields } from "@/lib/admin/hrPolicy2026";
import type { FirestoreDocRecord, ServerFirestoreClient } from "@/lib/server/firestoreRest";
import {
  isValidExpoPushToken,
  sendExpoPushBatch,
  sendWebPushBatch,
  type ExpoPushBatchResult,
  type ExpoPushInputMessage,
  type StoredPushSubscription,
  type WebPushBatchResult,
  type WebPushPayload,
} from "@/lib/server/pushTransport";

export interface ReconcileActionDetail {
  sessionId: string;
  workerId: string;
  workerName: string;
  action: string;
  reason?: string | null;
  notified: boolean;
  cappedHours?: number;
}

export interface ReconcileShiftsSummary {
  ok: boolean;
  nowMs: number;
  todayCairoYmd: string;
  scanned: number;
  silentlyClosedGhosts: number;
  autoClockedOut: number;
  shiftCompleteNotified: number;
  shiftWarningNotified: number;
  checkInNotified: number;
  markedIdle: number;
  pushSent: number;
  pushFailed: number;
  cleanedEndpoints: number;
  cleanedTokens: number;
  details: ReconcileActionDetail[];
  errors: string[];
}

export interface ReconcileDeps {
  firestore: ServerFirestoreClient;
  nowMs?: number;
  env?: Record<string, string | undefined>;
  sendWebPush?: (subs: StoredPushSubscription[], payload: WebPushPayload) => Promise<WebPushBatchResult>;
  sendExpoPush?: (messages: ExpoPushInputMessage[]) => Promise<ExpoPushBatchResult>;
}

function calendarDaysBetweenYmd(olderYmd: string, newerYmd: string): number {
  const a = parseYmdParts(olderYmd);
  const b = parseYmdParts(newerYmd);
  if (!a || !b) return 0;
  const aUtc = Date.UTC(a.year, a.month - 1, a.day, 12, 0, 0);
  const bUtc = Date.UTC(b.year, b.month - 1, b.day, 12, 0, 0);
  return Math.round((bUtc - aUtc) / 86_400_000);
}

function extractWorkerChannels(workerData: Record<string, unknown> | undefined): {
  webSubs: StoredPushSubscription[];
  expoToken: string | null;
} {
  const webMap = new Map<string, StoredPushSubscription>();
  let expoToken: string | null = null;
  if (!workerData) return { webSubs: [], expoToken: null };

  const rawExpo = workerData.expoPushToken;
  if (typeof rawExpo === "string" && rawExpo.startsWith("webp:")) {
    try {
      const parsed = JSON.parse(rawExpo.slice(5));
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const s of arr) {
        if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
          webMap.set(s.endpoint, s as StoredPushSubscription);
        }
      }
    } catch {
      /* ignore malformed legacy JSON */
    }
  } else if (isValidExpoPushToken(rawExpo)) {
    expoToken = rawExpo.trim();
  }

  if (Array.isArray(workerData.webPushSubscriptions)) {
    for (const s of workerData.webPushSubscriptions) {
      if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
        webMap.set(s.endpoint, s as StoredPushSubscription);
      }
    }
  }

  return { webSubs: Array.from(webMap.values()), expoToken };
}

function collectAdminSubscriptions(
  docs: FirestoreDocRecord[],
  targetRoles: string[],
  excludeUid?: string | null,
): {
  subs: StoredPushSubscription[];
  docsByEndpoint: Map<string, FirestoreDocRecord[]>;
} {
  const subMap = new Map<string, StoredPushSubscription>();
  const docsByEndpoint = new Map<string, FirestoreDocRecord[]>();

  for (const d of docs) {
    if (
      excludeUid &&
      (d.data.uid === excludeUid ||
        d.id === excludeUid ||
        d.id === `admin_push_${excludeUid}`)
    ) {
      continue;
    }
    const role = typeof d.data.role === "string" ? d.data.role : undefined;
    if (role && !targetRoles.includes(role)) continue;

    const addSub = (s: StoredPushSubscription) => {
      subMap.set(s.endpoint, s);
      const list = docsByEndpoint.get(s.endpoint) ?? [];
      list.push(d);
      docsByEndpoint.set(s.endpoint, list);
    };

    if (Array.isArray(d.data.subscriptions)) {
      for (const s of d.data.subscriptions) {
        if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
          addSub(s as StoredPushSubscription);
        }
      }
    } else if (
      d.data.subscription &&
      typeof (d.data.subscription as StoredPushSubscription).endpoint === "string" &&
      (d.data.subscription as StoredPushSubscription).keys?.p256dh &&
      (d.data.subscription as StoredPushSubscription).keys?.auth
    ) {
      addSub(d.data.subscription as StoredPushSubscription);
    }
  }

  return { subs: Array.from(subMap.values()), docsByEndpoint };
}

/**
 * Scans all active `workSessions` (`isActive == true`):
 *  - Silently cleans ghost/corrupt/unapproved/deleted-worker/mission active docs (zero notifications)
 *  - Counts STRICTLY admin-approved (`status === "approved"`) overtime requests only
 *  - Uses optimistic `updateTime` preconditions + deterministic `adminNotifications` IDs so
 *    concurrent worker/admin/cron runs never emit duplicate or false notifications
 *  - Auto clocks out overdue/past-day shifts at exact capped shift end, dispatches persistent
 *    Android/iOS Web Push & Expo Push, and cleans expired 404/410 & DeviceNotRegistered tokens
 */
export async function reconcileActiveShifts(deps: ReconcileDeps): Promise<ReconcileShiftsSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const todayCairoYmd = cairoYmd(nowMs);
  const sendWeb = deps.sendWebPush ?? ((subs, payload) => sendWebPushBatch(subs, payload, { nowMs }));
  const sendExpo = deps.sendExpoPush ?? ((msgs) => sendExpoPushBatch(msgs));

  const summary: ReconcileShiftsSummary = {
    ok: true,
    nowMs,
    todayCairoYmd,
    scanned: 0,
    silentlyClosedGhosts: 0,
    autoClockedOut: 0,
    shiftCompleteNotified: 0,
    shiftWarningNotified: 0,
    checkInNotified: 0,
    markedIdle: 0,
    pushSent: 0,
    pushFailed: 0,
    cleanedEndpoints: 0,
    cleanedTokens: 0,
    details: [],
    errors: [],
  };

  // 1. Read HR settings
  let hrSettingsData: Record<string, unknown> = {};
  try {
    const settingsDoc = await deps.firestore.getDocument("settings/hr");
    if (settingsDoc?.data) hrSettingsData = settingsDoc.data;
  } catch (err) {
    summary.errors.push(`settings/hr read warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  const standardHours =
    typeof hrSettingsData.standardHours === "number" && hrSettingsData.standardHours > 0
      ? hrSettingsData.standardHours
      : 8;
  const graceMinutes =
    typeof hrSettingsData.autoClockOutGraceMinutes === "number" && hrSettingsData.autoClockOutGraceMinutes >= 0
      ? hrSettingsData.autoClockOutGraceMinutes
      : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS / 60_000;
  const autoClockOutGraceMs = Math.round(graceMinutes * 60_000);
  const policySettings = hrSettingsData as Policy2026SettingsFields;

  // 2. Query all active workSessions
  const activeSessions = await deps.firestore.queryCollection("workSessions", [
    { field: "isActive", op: "EQUAL", value: true },
  ]);
  summary.scanned = activeSessions.length;
  if (activeSessions.length === 0) return summary;

  // 3. Query overtime exceptionRequests — strictly count ONLY admin-approved (`status === "approved"`)
  const approvedOtByKey = new Map<string, number>();
  try {
    const otDocs = await deps.firestore.queryCollection("exceptionRequests", [
      { field: "type", op: "EQUAL", value: "overtime" },
    ]);
    for (const req of otDocs) {
      if (String(req.data.status || "") !== "approved") continue;
      const workerId = typeof req.data.workerId === "string" ? req.data.workerId : "";
      const dateStr =
        typeof req.data.exceptionDate === "string"
          ? req.data.exceptionDate.slice(0, 10)
          : typeof req.data.date === "string"
            ? req.data.date.slice(0, 10)
            : "";
      if (!workerId || !dateStr) continue;
      const mins = Number(req.data.lateMinutes ?? req.data.overtimeMinutes ?? 0) || 0;
      if (mins > 0) {
        const key = `${workerId}|${dateStr}`;
        approvedOtByKey.set(key, (approvedOtByKey.get(key) ?? 0) + mins);
      }
    }
  } catch (err) {
    summary.errors.push(`exceptionRequests query warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Lazy caches for worker docs and admin push docs
  const workerCache = new Map<string, FirestoreDocRecord | null>();
  const getWorker = async (workerId: string): Promise<FirestoreDocRecord | null> => {
    if (workerCache.has(workerId)) return workerCache.get(workerId) ?? null;
    const rec = await deps.firestore.getDocument(`workers/${workerId}`).catch(() => null);
    workerCache.set(workerId, rec);
    return rec;
  };

  let adminPushDocsPromise: Promise<FirestoreDocRecord[]> | null = null;
  const getAdminPushDocs = (): Promise<FirestoreDocRecord[]> => {
    if (!adminPushDocsPromise) {
      adminPushDocsPromise = (async () => {
        const [primary, fallback] = await Promise.all([
          deps.firestore.queryCollection("adminPushSubscriptions", []).catch(() => []),
          deps.firestore
            .queryCollection("alerts", [{ field: "type", op: "EQUAL", value: "admin_push_sub" }])
            .catch(() => []),
        ]);
        return [...primary, ...fallback];
      })();
    }
    return adminPushDocsPromise;
  };

  const pushToWorkerAndCleanup = async (
    workerId: string,
    payload: WebPushPayload,
    channelId: string,
    staffRole?: StaffShiftRole | null,
  ): Promise<boolean> => {
    const workerDoc = await getWorker(workerId);
    if (!workerDoc) {
      // Verified HR Admin & Account Manager staff have no `workers/{uid}` doc — fall back to
      // their `adminPushSubscriptions/{uid}` (and legacy `alerts/admin_push_{uid}`) push subscriptions.
      if (!staffRole) return false;
      const [primarySub, fallbackSub] = await Promise.all([
        deps.firestore.getDocument(`adminPushSubscriptions/${workerId}`).catch(() => null),
        deps.firestore.getDocument(`alerts/admin_push_${workerId}`).catch(() => null),
      ]);
      const staffPushDocs = [primarySub, fallbackSub].filter(
        (d): d is FirestoreDocRecord => d !== null,
      );
      if (staffPushDocs.length === 0) return false;

      const subMap = new Map<string, StoredPushSubscription>();
      const docsByEndpoint = new Map<string, FirestoreDocRecord[]>();
      for (const d of staffPushDocs) {
        const addSub = (s: StoredPushSubscription) => {
          subMap.set(s.endpoint, s);
          const list = docsByEndpoint.get(s.endpoint) ?? [];
          list.push(d);
          docsByEndpoint.set(s.endpoint, list);
        };
        if (Array.isArray(d.data.subscriptions)) {
          for (const s of d.data.subscriptions) {
            if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
              addSub(s as StoredPushSubscription);
            }
          }
        } else if (
          d.data.subscription &&
          typeof (d.data.subscription as StoredPushSubscription).endpoint === "string" &&
          (d.data.subscription as StoredPushSubscription).keys?.p256dh &&
          (d.data.subscription as StoredPushSubscription).keys?.auth
        ) {
          addSub(d.data.subscription as StoredPushSubscription);
        }
      }

      const staffSubs = Array.from(subMap.values());
      if (staffSubs.length === 0) return false;

      const staffUrl = staffRole === "hr_admin" ? "/admin/hr" : "/admin/workspace";
      const wpRes = await sendWeb(staffSubs, {
        ...payload,
        url: staffUrl,
        requireInteraction: true,
        dedupe: true,
      });
      summary.pushSent += wpRes.sent;
      summary.pushFailed += wpRes.failed;

      if (wpRes.goneEndpoints.length > 0) {
        const goneSet = new Set(wpRes.goneEndpoints);
        const touchedDocs = new Map<string, FirestoreDocRecord>();
        for (const ep of wpRes.goneEndpoints) {
          for (const d of docsByEndpoint.get(ep) ?? []) {
            touchedDocs.set(d.path, d);
          }
        }
        for (const d of touchedDocs.values()) {
          const existing: StoredPushSubscription[] = Array.isArray(d.data.subscriptions)
            ? (d.data.subscriptions as StoredPushSubscription[])
            : d.data.subscription
              ? [d.data.subscription as StoredPushSubscription]
              : [];
          const cleaned = existing.filter(
            (s) => s && typeof s.endpoint === "string" && !goneSet.has(s.endpoint),
          );
          await deps.firestore
            .patchDocument(d.path, {
              subscriptions: cleaned,
              subscription: cleaned[0] ?? null,
              updatedAt: new Date(nowMs),
            })
            .catch(() => {});
        }
        summary.cleanedEndpoints += wpRes.goneEndpoints.length;
      }

      return wpRes.sent > 0;
    }
    const { webSubs, expoToken } = extractWorkerChannels(workerDoc.data);
    let anyDelivered = false;

    if (webSubs.length > 0) {
      const wpRes = await sendWeb(webSubs, {
        ...payload,
        requireInteraction: true,
        dedupe: true,
      });
      summary.pushSent += wpRes.sent;
      summary.pushFailed += wpRes.failed;
      if (wpRes.sent > 0) anyDelivered = true;

      if (wpRes.goneEndpoints.length > 0) {
        const goneSet = new Set(wpRes.goneEndpoints);
        const patch: Record<string, unknown> = {};
        if (Array.isArray(workerDoc.data.webPushSubscriptions)) {
          const cleaned = workerDoc.data.webPushSubscriptions.filter(
            (s: unknown) =>
              s &&
              typeof (s as StoredPushSubscription).endpoint === "string" &&
              !goneSet.has((s as StoredPushSubscription).endpoint),
          );
          patch.webPushSubscriptions = cleaned;
          workerDoc.data.webPushSubscriptions = cleaned;
        }
        if (typeof workerDoc.data.expoPushToken === "string" && workerDoc.data.expoPushToken.startsWith("webp:")) {
          try {
            const parsed = JSON.parse(workerDoc.data.expoPushToken.slice(5));
            const arr = (Array.isArray(parsed) ? parsed : [parsed]).filter(
              (s: unknown) =>
                s &&
                typeof (s as StoredPushSubscription).endpoint === "string" &&
                !goneSet.has((s as StoredPushSubscription).endpoint),
            );
            const nextVal = arr.length > 0 ? `webp:${JSON.stringify(arr)}` : null;
            patch.expoPushToken = nextVal;
            workerDoc.data.expoPushToken = nextVal;
          } catch {
            /* ignore */
          }
        }
        if (Object.keys(patch).length > 0) {
          patch.webPushUpdatedAt = new Date(nowMs);
          await deps.firestore.patchDocument(`workers/${workerId}`, patch).catch(() => {});
          summary.cleanedEndpoints += wpRes.goneEndpoints.length;
        }
      }
    }

    if (expoToken) {
      const expoRes = await sendExpo([
        {
          to: expoToken,
          title: payload.title,
          body: payload.body,
          sound: "default",
          priority: "high",
          ttl: 86400,
          badge: 1,
          channelId,
          mutableContent: true,
          _displayInForeground: true,
          interruptionLevel: payload.urgent ? "time-sensitive" : "active",
          urgent: Boolean(payload.urgent),
          data: {
            url: payload.url || "/dashboard?tab=time",
            tab: payload.tab || "time",
            tag: payload.tag || "",
          },
        },
      ]);
      summary.pushSent += expoRes.sent;
      summary.pushFailed += expoRes.failed;
      if (expoRes.sent > 0) anyDelivered = true;

      if (expoRes.invalidTokens.includes(expoToken)) {
        await deps.firestore.patchDocument(`workers/${workerId}`, { expoPushToken: null }).catch(() => {});
        workerDoc.data.expoPushToken = null;
        summary.cleanedTokens += 1;
      }
    }

    return anyDelivered;
  };

  const notifyHrAdmins = async (input: {
    dedupeDocId: string;
    eventType: string;
    title: string;
    body: string;
    href: string;
    entityId: string;
    actorUid?: string | null;
    urgent?: boolean;
  }): Promise<boolean> => {
    const targetRoles = ["super_admin", "hr_admin"];
    const payload = {
      targetRoles,
      category: "hr",
      eventType: input.eventType,
      title: input.title,
      body: input.body,
      href: input.href,
      actorUid: input.actorUid ?? null,
      actorName: "Shift Watchdog",
      entityId: input.entityId,
      projectId: null,
      taskId: null,
      readBy: input.actorUid ? [input.actorUid] : [],
      createdAt: new Date(nowMs),
    };

    // Atomic create-if-absent prevents duplicate notifications across concurrent worker / admin / cron runs
    let createdId = input.dedupeDocId;
    try {
      const res = await deps.firestore.createDocumentIfAbsent("adminNotifications", input.dedupeDocId, payload);
      if (!res.created) {
        return false;
      }
      createdId = res.id;
    } catch {
      return false;
    }

    try {
      const adminDocs = await getAdminPushDocs();
      const { subs, docsByEndpoint } = collectAdminSubscriptions(
        adminDocs,
        targetRoles,
        input.actorUid,
      );
      if (subs.length === 0) return true;

      const wpRes = await sendWeb(subs, {
        title: input.title,
        body: input.body,
        url: input.href,
        tag: `mft-ev-${createdId}`,
        dedupe: true,
        urgent: Boolean(input.urgent),
        requireInteraction: true,
      });
      summary.pushSent += wpRes.sent;
      summary.pushFailed += wpRes.failed;

      if (wpRes.goneEndpoints.length > 0) {
        const goneSet = new Set(wpRes.goneEndpoints);
        const touched = new Map<string, FirestoreDocRecord>();
        for (const ep of wpRes.goneEndpoints) {
          for (const d of docsByEndpoint.get(ep) ?? []) {
            touched.set(d.path, d);
          }
        }
        for (const d of touched.values()) {
          const existing: StoredPushSubscription[] = Array.isArray(d.data.subscriptions)
            ? (d.data.subscriptions as StoredPushSubscription[])
            : d.data.subscription
              ? [d.data.subscription as StoredPushSubscription]
              : [];
          const cleaned = existing.filter((s) => s && typeof s.endpoint === "string" && !goneSet.has(s.endpoint));
          d.data.subscriptions = cleaned;
          d.data.subscription = cleaned[0] ?? null;
          await deps.firestore
            .patchDocument(d.path, {
              subscriptions: cleaned,
              subscription: cleaned[0] ?? null,
              updatedAt: new Date(nowMs),
            })
            .catch(() => {});
        }
        summary.cleanedEndpoints += wpRes.goneEndpoints.length;
      }
    } catch {
      /* ignore push delivery error after doc recorded */
    }
    return true;
  };

  // 4. Evaluate each active session
  for (const docRec of activeSessions) {
    const session = { id: docRec.id, ...(docRec.data as ShiftSessionInput) };
    const workerId = String(session.workerId || "").trim();
    const fallbackStartMs = toMillisSafe(session.startTime) ?? toMillisSafe(session.loginTime);
    const workerDoc = workerId ? await getWorker(workerId) : null;
    const isApprovedWorker = Boolean(workerDoc && String(workerDoc.data.status || "") === "approved");
    const isVerifiedStaff = isVerifiedAdminStaffSession(docRec.data, deps.env);
    const verifiedStaffRole: StaffShiftRole | null =
      isVerifiedStaff && isStaffShiftRole(docRec.data.staffRole) ? docRec.data.staffRole : null;
    const isInvalidOrGhost =
      !workerId ||
      (!isApprovedWorker && !isVerifiedStaff) ||
      isMissionSession(session) ||
      fallbackStartMs == null;

    // Valid Active Shift Entry Invariant: ghost / unapproved / deleted-worker / mission / missing-clockin docs
    // are silently closed with ZERO worker or admin notifications.
    if (isInvalidOrGhost) {
      try {
        const patched = await deps.firestore.patchDocument(
          `workSessions/${docRec.id}`,
          {
            isActive: false,
            presenceStatus: "offline",
            segmentStartAt: null,
            autoClockOutReason: "invalid_or_unapproved_cleanup",
            autoClockOutNotifiedAt: new Date(nowMs),
            lastUpdated: new Date(nowMs),
          },
          docRec.updateTime ? { updateTime: docRec.updateTime } : undefined,
        );
        if (patched) {
          if (workerDoc && workerId) {
            await deps.firestore
              .patchDocument(`workers/${workerId}`, {
                isOnline: false,
                presenceStatus: "offline",
              })
              .catch(() => {});
          }
          summary.silentlyClosedGhosts += 1;
        }
      } catch (err) {
        summary.errors.push(`ghost cleanup ${docRec.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const workerName =
      String(session.workerName || "").trim() ||
      `${String(workerDoc?.data.firstName || "")} ${String(workerDoc?.data.lastName || "")}`.trim() ||
      "Worker";

    const dateKey =
      typeof session.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(session.date)
        ? session.date.slice(0, 10)
        : cairoYmd(fallbackStartMs);
    const otLookupKey = `${workerId}|${dateKey}`;
    // Strictly approved overtime only — NEVER pass `undefined` or trust unapproved session.overtimeMinutes / allowedShiftMs
    const approvedOt = approvedOtByKey.get(otLookupKey) ?? 0;

    const lifecycle = evaluateShiftLifecycle(
      { ...session, allowedShiftMs: undefined },
      {
        nowMs,
        todayCairoYmd,
        standardHours,
        overtimeMinutes: approvedOt,
        autoClockOutGraceMs,
        policySettings,
      },
    );

    const precondition = docRec.updateTime ? { updateTime: docRec.updateTime } : undefined;
    const otFieldsOutOfSync =
      (Number(session.overtimeMinutes) || 0) !== approvedOt ||
      (Number(session.allowedShiftMs) || 0) !== lifecycle.allowedMs;

    try {
      if (lifecycle.action === "auto_clock_out") {
        const cappedLogoutMs = lifecycle.cappedLogoutMs ?? lifecycle.shiftLimitAtMs;
        const cappedTotalWorkTimeMs = lifecycle.cappedTotalWorkTimeMs ?? lifecycle.allowedMs;
        const cappedHours = Math.round((cappedTotalWorkTimeMs / 3_600_000) * 100) / 100;
        const cappedOutLabel = formatCairoTime(cappedLogoutMs);
        const isPastDay = lifecycle.autoClockOutReason === "past_day_unclosed";
        const pastDayAge = isPastDay ? calendarDaysBetweenYmd(dateKey, todayCairoYmd) : 0;
        const silentOldPastDay = isPastDay && pastDayAge > 2;

        const patched = await deps.firestore.patchDocument(
          `workSessions/${docRec.id}`,
          {
            isActive: false,
            logoutTime: new Date(cappedLogoutMs),
            endTime: new Date(cappedLogoutMs),
            segmentStartAt: null,
            bankedWorkTime: cappedTotalWorkTimeMs,
            totalWorkTime: cappedTotalWorkTimeMs,
            presenceStatus: "offline",
            standardHours: lifecycle.standardHours,
            overtimeMinutes: approvedOt,
            allowedShiftMs: lifecycle.allowedMs,
            autoClockedOut: true,
            autoClockOutReason: lifecycle.autoClockOutReason,
            autoClockedOutAt: new Date(nowMs),
            autoClockOutNotifiedAt: new Date(nowMs),
            lastUpdated: new Date(nowMs),
          },
          precondition,
        );
        if (!patched) continue;

        if (workerDoc) {
          await deps.firestore
            .patchDocument(`workers/${workerId}`, {
              isOnline: false,
              presenceStatus: "offline",
              lastLogout: new Date(cappedLogoutMs),
            })
            .catch(() => {});
        }

        let notified = false;
        // Both worker push & HR admin notification are strictly gated by `shouldSendAutoClockOutPush`
        // AND old (>2 Cairo days) stale sessions are closed silently without alarming admins.
        if (lifecycle.shouldSendAutoClockOutPush && !silentOldPastDay) {
          notified = await pushToWorkerAndCleanup(
            workerId,
            {
              title: "Auto Clocked Out ✅",
              body: isPastDay
                ? `Your unclosed shift (${dateKey}) was automatically closed at ${cappedOutLabel} Cairo (${cappedHours}h logged).`
                : `Your ${cappedHours}h shift reached its limit and was automatically clocked out at ${cappedOutLabel} Cairo.`,
              url: "/dashboard?tab=time",
              tab: "time",
              tag: `mft-auto-clockout-${docRec.id}`,
              topic: `autoout-${docRec.id.slice(-20)}`,
              dedupe: true,
              urgent: true,
              requireInteraction: true,
            },
            "alerts",
            verifiedStaffRole,
          );

          await notifyHrAdmins({
            dedupeDocId: `shift_autoclose_${docRec.id}`,
            eventType: "worker_auto_clock_out",
            title: isPastDay
              ? `⏱️ Past Shift Auto-Closed (${dateKey}): ${workerName}`
              : `⏱️ Auto Clock-Out: ${workerName}`,
            body: isPastDay
              ? `${workerName}'s unclosed shift from ${dateKey} was auto-closed at ${cappedOutLabel} Cairo · ${cappedHours}h.`
              : `${workerName} was auto-clocked-out (shift limit reached) at ${cappedOutLabel} Cairo · ${cappedHours}h.`,
            href: `/admin/work-sessions?worker=${encodeURIComponent(workerId)}`,
            entityId: docRec.id,
            actorUid: workerId,
            urgent: false,
          });
        }

        summary.autoClockedOut += 1;
        summary.details.push({
          sessionId: docRec.id,
          workerId,
          workerName,
          action: "auto_clock_out",
          reason: lifecycle.autoClockOutReason,
          notified,
          cappedHours,
        });
      } else if (lifecycle.action === "shift_complete" && lifecycle.shouldSendShiftCompletePush) {
        const patched = await deps.firestore.patchDocument(
          `workSessions/${docRec.id}`,
          {
            shiftCompleteNotifiedForMs: lifecycle.allowedMs,
            shiftCompleteNotifiedAt: new Date(nowMs),
            standardHours: lifecycle.standardHours,
            overtimeMinutes: approvedOt,
            allowedShiftMs: lifecycle.allowedMs,
            lastUpdated: new Date(nowMs),
          },
          precondition,
        );
        if (!patched) continue;

        const allowedHours = Math.round((lifecycle.allowedMs / 3_600_000) * 10) / 10;
        const notified = await pushToWorkerAndCleanup(
          workerId,
          {
            title: "Shift Complete — Clock Out Required 🏁",
            body: `You completed your ${allowedHours}h shift. Clock out now — auto clock-out runs shortly unless admin approves overtime.`,
            url: "/dashboard?tab=time",
            tab: "time",
            tag: `mft-shift-complete-${docRec.id}-${lifecycle.allowedMs}`,
            topic: `scomp-${docRec.id.slice(-20)}`,
            dedupe: true,
            urgent: true,
            requireInteraction: true,
          },
          "alerts",
          verifiedStaffRole,
        );

        summary.shiftCompleteNotified += 1;
        summary.details.push({
          sessionId: docRec.id,
          workerId,
          workerName,
          action: "shift_complete",
          notified,
        });
      } else if (lifecycle.action === "shift_warning_15m" && lifecycle.shouldSendWarningPush) {
        const patched = await deps.firestore.patchDocument(
          `workSessions/${docRec.id}`,
          {
            shiftWarningNotifiedForMs: lifecycle.allowedMs,
            shiftWarningNotifiedAt: new Date(nowMs),
            standardHours: lifecycle.standardHours,
            overtimeMinutes: approvedOt,
            allowedShiftMs: lifecycle.allowedMs,
            lastUpdated: new Date(nowMs),
          },
          precondition,
        );
        if (!patched) continue;

        const endLabel = formatCairoTime(lifecycle.shiftLimitAtMs);
        const notified = await pushToWorkerAndCleanup(
          workerId,
          {
            title: "15 Minutes Left in Your Shift ⏰",
            body: `Your shift ends at ${endLabel} Cairo. Please wrap up and clock out on time.`,
            url: "/dashboard?tab=time",
            tab: "time",
            tag: `mft-shift-15m-${docRec.id}-${lifecycle.allowedMs}`,
            topic: `swarn-${docRec.id.slice(-20)}`,
            dedupe: true,
            urgent: true,
            requireInteraction: true,
          },
          "alerts",
          verifiedStaffRole,
        );

        summary.shiftWarningNotified += 1;
        summary.details.push({
          sessionId: docRec.id,
          workerId,
          workerName,
          action: "shift_warning_15m",
          notified,
        });
      } else if (lifecycle.action === "checkin_due" && dateKey === todayCairoYmd) {
        if (lifecycle.shouldSendCheckInPush || lifecycle.shouldMarkIdle) {
          const patch: Record<string, unknown> = {
            lastUpdated: new Date(nowMs),
          };
          if (otFieldsOutOfSync) {
            patch.standardHours = lifecycle.standardHours;
            patch.overtimeMinutes = approvedOt;
            patch.allowedShiftMs = lifecycle.allowedMs;
          }
          if (lifecycle.shouldSendCheckInPush) {
            patch.checkInNotifiedForAtMs = lifecycle.lastCheckInMs;
            patch.checkInNotifiedAt = new Date(nowMs);
          }
          if (lifecycle.shouldMarkIdle) {
            patch.presenceStatus = "idle";
            patch.missedCheckInAt = new Date(nowMs);
            patch.idleNotifiedForAtMs = lifecycle.lastCheckInMs;
          }

          const patched = await deps.firestore.patchDocument(
            `workSessions/${docRec.id}`,
            patch,
            precondition,
          );
          if (!patched) continue;

          let notified = false;
          if (lifecycle.shouldSendCheckInPush) {
            notified = await pushToWorkerAndCleanup(
              workerId,
              {
                title: "🔔 موعد تأكيد الحضور الدوري — نهاية الساعتين",
                body: "أكمل تأكيد الحضور الآن خلال 10 دقائق للحفاظ على حالتك نشط (Active) في الوردية.",
                url: "/dashboard?tab=time",
                tab: "time",
                tag: `mft-checkin-${docRec.id}-${lifecycle.lastCheckInMs}`,
                topic: `chkin-${docRec.id.slice(-20)}`,
                dedupe: true,
                urgent: true,
                requireInteraction: true,
              },
              "alerts",
              verifiedStaffRole,
            );
            summary.checkInNotified += 1;
          }

          if (lifecycle.shouldMarkIdle) {
            if (workerDoc) {
              await deps.firestore
                .patchDocument(`workers/${workerId}`, {
                  presenceStatus: "idle",
                  missedCheckInAt: new Date(nowMs),
                })
                .catch(() => {});
            }

            await notifyHrAdmins({
              dedupeDocId: `shift_missed_checkin_${docRec.id}_${lifecycle.lastCheckInMs}`,
              eventType: "missed_checkin",
              title: `⚠️ Missed 2h Check-In: ${workerName}`,
              body: `${workerName} did not confirm the 2-hour presence check-in within the 10-minute window and is now marked Idle.`,
              href: `/admin/work-sessions?status=idle`,
              entityId: docRec.id,
              actorUid: workerId,
              urgent: true,
            });
            summary.markedIdle += 1;
          }

          summary.details.push({
            sessionId: docRec.id,
            workerId,
            workerName,
            action: lifecycle.shouldMarkIdle ? "checkin_idle" : "checkin_due",
            notified,
          });
        } else if (otFieldsOutOfSync) {
          await deps.firestore
            .patchDocument(
              `workSessions/${docRec.id}`,
              {
                standardHours: lifecycle.standardHours,
                overtimeMinutes: approvedOt,
                allowedShiftMs: lifecycle.allowedMs,
                lastUpdated: new Date(nowMs),
              },
              precondition,
            )
            .catch(() => {});
        }
      } else if (otFieldsOutOfSync) {
        // Sync approved overtime (including resetting legacy unapproved overtime back to 0) onto active session
        await deps.firestore
          .patchDocument(
            `workSessions/${docRec.id}`,
            {
              standardHours: lifecycle.standardHours,
              overtimeMinutes: approvedOt,
              allowedShiftMs: lifecycle.allowedMs,
              lastUpdated: new Date(nowMs),
            },
            precondition,
          )
          .catch(() => {});
      }
    } catch (err) {
      summary.errors.push(`session ${docRec.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return summary;
}
