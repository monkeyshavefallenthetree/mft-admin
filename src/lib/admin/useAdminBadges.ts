"use client";

import { useEffect, useRef, useState } from "react";
import { collection, doc, getDoc, onSnapshot, query, serverTimestamp, setDoc, where } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { subscribeAdminChatNotifications, type ChatNotification, type StoredPushSubscription } from "@/lib/chatNotifications";
import {
  getAdminNotificationCreatedMs,
  subscribeAdminNotifications,
  type AdminNotificationDoc,
} from "@/lib/adminNotifications";
import {
  FILTERED_LINKS,
  navigateTo,
  resolveAdminRole,
  resolveHrefForRole,
  type AdminRole,
  type BadgeKey,
} from "@/lib/admin/nav";
import { toast } from "@/lib/admin/feedback";
import { initSoundUnlock, playAdminSound } from "@/lib/admin/sound";
import { resolveTaskAssigner } from "@/lib/admin/taskAttribution";
import { isStaffSelfDecisionNotification } from "@/lib/admin/staffSelfServiceLogic";

export interface PendingApprovalTaskPreview {
  id: string;
  title: string;
  assignedByName: string | null;
  href: string;
}

export type AdminBadges = Record<BadgeKey, number> & {
  chatNotifications: ChatNotification[];
  adminNotifications: AdminNotificationDoc[];
  unreadAdminNotifs: number;
  pendingApprovalTasksSummary?: PendingApprovalTaskPreview[];
};

function formatAdminNotificationBodyWithAssigner(item: AdminNotificationDoc): string {
  const baseBody = (item.body || "").trim();
  const titleLower = (item.title || "").toLowerCase();
  const bodyLower = baseBody.toLowerCase();
  const assigner = typeof item.assignedByName === "string" ? item.assignedByName.trim() : "";
  if (assigner) {
    const lower = assigner.toLowerCase();
    if (!titleLower.includes(lower) && !bodyLower.includes(lower)) {
      return baseBody ? `${baseBody} · Assigned by ${assigner}` : `Assigned by ${assigner}`;
    }
    return baseBody;
  }
  if (item.category === "task" || item.category === "project") {
    const actor = typeof item.actorName === "string" ? item.actorName.trim() : "";
    if (actor) {
      const lower = actor.toLowerCase();
      if (!titleLower.includes(lower) && !bodyLower.includes(lower)) {
        return baseBody ? `${baseBody} · By ${actor}` : `By ${actor}`;
      }
    }
  }
  return baseBody;
}

const DEFAULT_VAPID_PUBLIC_KEY =
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
  "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM";

const ADMIN_LOCAL_SUB_KEY = "mft.admin.webPush.sub";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function subscriptionKeyMatches(sub: PushSubscription, expectedVapidKey: Uint8Array): boolean {
  try {
    const existing = sub.options?.applicationServerKey;
    if (!existing) return true; // Some browsers omit applicationServerKey on older subs
    return uint8ArraysEqual(new Uint8Array(existing), expectedVapidKey);
  } catch {
    return false;
  }
}

const EMPTY: AdminBadges = {
  unreadChats: 0,
  pendingWorkers: 0,
  pendingExceptions: 0,
  pendingApprovals: 0,
  newSubmissions: 0,
  pendingReimbursements: 0,
  chatNotifications: [],
  adminNotifications: [],
  unreadAdminNotifs: 0,
  pendingApprovalTasksSummary: [],
};

const DESKTOP_KEY = "mft.desktopNotify";

export function desktopNotifySupported() {
  return typeof window !== "undefined" && "Notification" in window;
}

export function desktopNotifyEnabled() {
  return (
    desktopNotifySupported() &&
    Notification.permission === "granted" &&
    localStorage.getItem(DESKTOP_KEY) !== "0"
  );
}

async function persistAdminPushSubscription(entry: StoredPushSubscription): Promise<boolean> {
  try {
    localStorage.setItem(ADMIN_LOCAL_SUB_KEY, JSON.stringify(entry));
  } catch {
    /* ignore */
  }

  const u = auth.currentUser;
  if (!u) return false;

  const tokenResult = await u.getIdTokenResult().catch(() => null);
  const role = resolveAdminRole(u.email, tokenResult?.claims);
  if (!role) return false;
  const fallbackRef = doc(db, "alerts", `admin_push_${u.uid}`);
  const primaryRef = doc(db, "adminPushSubscriptions", u.uid);
  const existingPrimary = await getDoc(primaryRef).catch(() => null);
  const existingFallback = await getDoc(fallbackRef).catch(() => null);
  const existingList: StoredPushSubscription[] = Array.isArray(existingPrimary?.data()?.subscriptions)
    ? existingPrimary!.data()!.subscriptions
    : Array.isArray(existingFallback?.data()?.subscriptions)
      ? existingFallback!.data()!.subscriptions
      : [];
  const filtered = existingList.filter(
    (s) => s && typeof s.endpoint === "string" && s.endpoint !== entry.endpoint,
  );
  const subscriptions = [entry, ...filtered].slice(0, 5);

  const docData = {
    uid: u.uid,
    email: u.email ?? "",
    role,
    subscription: entry,
    subscriptions,
    updatedAt: serverTimestamp(),
  };

  const [primaryRes, fallbackRes] = await Promise.allSettled([
    setDoc(primaryRef, docData, { merge: true }),
    setDoc(
      fallbackRef,
      {
        ...docData,
        type: "admin_push_sub",
        isRead: true,
        hasPenalty: false,
      },
      { merge: true },
    ),
  ]);

  if (primaryRes.status === "rejected" && fallbackRes.status === "rejected") {
    console.error("[AdminWebPush] Failed to persist subscription to Firestore:", primaryRes.reason, fallbackRes.reason);
    return false;
  }
  return true;
}

export async function syncAdminWebPush(): Promise<boolean> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    void reg.update().catch(() => {});
    await navigator.serviceWorker.ready;
    if (!("PushManager" in window) || Notification.permission !== "granted") return false;

    const appServerKey = urlBase64ToUint8Array(DEFAULT_VAPID_PUBLIC_KEY);
    let sub = await reg.pushManager.getSubscription();

    // Unsubscribe and re-subscribe if VAPID key rotated or subscription expired
    if (sub) {
      const expired = typeof sub.expirationTime === "number" && sub.expirationTime > 0 && sub.expirationTime <= Date.now();
      const keyMatches = subscriptionKeyMatches(sub, appServerKey);
      if (expired || !keyMatches) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }

    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey.buffer as ArrayBuffer,
      });
    }

    const subJson = sub.toJSON();
    if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
      return false;
    }

    const entry: StoredPushSubscription = {
      endpoint: subJson.endpoint,
      expirationTime: subJson.expirationTime ?? null,
      keys: { p256dh: subJson.keys.p256dh, auth: subJson.keys.auth },
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 160) : "",
      platform: typeof navigator !== "undefined" ? (navigator.platform || "").slice(0, 40) : "",
      createdAt: new Date().toISOString(),
    };

    const saved = await persistAdminPushSubscription(entry);
    return auth.currentUser ? saved : true;
  } catch (err) {
    console.warn("[AdminWebPush] sync failed:", err);
    return false;
  }
}

export async function testAdminLockScreenPush(): Promise<boolean> {
  const synced = await setDesktopNotify(true);
  if (!synced) return false;

  const subs: StoredPushSubscription[] = [];
  try {
    const raw = localStorage.getItem(ADMIN_LOCAL_SUB_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredPushSubscription;
      if (parsed?.endpoint && parsed?.keys?.p256dh && parsed?.keys?.auth) {
        subs.push(parsed);
      }
    }
  } catch {
    /* ignore */
  }
  if (subs.length === 0) return false;
  try {
    const res = await fetch("/api/web-push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        subscriptions: subs,
        delayMs: 4000,
        payload: {
          title: "MFT Admin Lock Screen Alert 🔔",
          body: "Lock-screen & background push notifications are active on your device!",
          url: "/admin",
          tag: "mft-admin-test",
          dedupe: true,
          urgent: true,
          requireInteraction: true,
        },
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { sent?: number; goneEndpoints?: string[] };
    if (Array.isArray(data.goneEndpoints) && data.goneEndpoints.length > 0) {
      try {
        localStorage.removeItem(ADMIN_LOCAL_SUB_KEY);
      } catch {
        /* ignore */
      }
      void syncAdminWebPush();
      return false;
    }
    return (data.sent ?? 0) > 0;
  } catch {
    return false;
  }
}

/** Ask for permission, subscribe to Web Push, and remember the preference. Returns the final state. */
export async function setDesktopNotify(on: boolean): Promise<boolean> {
  if (!desktopNotifySupported()) return false;
  if (!on) {
    localStorage.setItem(DESKTOP_KEY, "0");
    return false;
  }
  const perm = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  const ok = perm === "granted";
  localStorage.setItem(DESKTOP_KEY, ok ? "1" : "0");
  if (!ok) return false;
  if ("serviceWorker" in navigator && "PushManager" in window) {
    return await syncAdminWebPush();
  }
  return true;
}

const ALERT_COPY: Partial<Record<BadgeKey, { title: string; body: (n: number) => string; href: string }>> = {
  pendingWorkers: { title: "New worker registration", body: (n) => `${n} worker${n === 1 ? "" : "s"} awaiting approval`, href: FILTERED_LINKS.pendingWorkers },
  pendingExceptions: { title: "New exception request", body: (n) => `${n} late/absence request${n === 1 ? "" : "s"} pending`, href: FILTERED_LINKS.pendingExceptions },
  pendingApprovals: { title: "Task submitted for approval", body: (n) => `${n} task${n === 1 ? "" : "s"} waiting for review`, href: FILTERED_LINKS.pendingApprovals },
  newSubmissions: { title: "New client submission", body: (n) => `${n} new lead${n === 1 ? "" : "s"} in the inbox`, href: FILTERED_LINKS.newSubmissions },
  unreadChats: { title: "New message", body: (n) => `${n} unread message${n === 1 ? "" : "s"}`, href: FILTERED_LINKS.unreadChats },
  pendingReimbursements: { title: "Reimbursement claim", body: (n) => `${n} claim${n === 1 ? "" : "s"} awaiting review`, href: FILTERED_LINKS.pendingReimbursements },
};

async function showSwOrDesktopNotification(
  title: string,
  body: string,
  tag: string,
  href: string,
  dedupe = true,
) {
  const effectiveTag = dedupe ? tag : `${tag}-${Date.now()}`;
  try {
    const reg = await navigator.serviceWorker?.getRegistration("/");
    if (reg && typeof reg.showNotification === "function") {
      try {
        await reg.showNotification(title, {
          body,
          icon: "/icons/icon-192.png",
          badge: "/icons/icon-192.png",
          tag: effectiveTag,
          requireInteraction: true,
          silent: false,
          data: { url: href },
        });
        return;
      } catch {
        await reg.showNotification(title, {
          body,
          icon: "/icons/icon-192.png",
          tag: effectiveTag,
          data: { url: href },
        });
        return;
      }
    }
    if (reg?.active) {
      reg.active.postMessage({
        type: "SHOW_LOCAL_NOTIFICATION",
        payload: { title, body, tag: effectiveTag, dedupe, url: href, requireInteraction: true },
      });
      return;
    }
  } catch {
    /* fallback below */
  }
  try {
    const n = new Notification(title, { body, tag: effectiveTag, icon: "/icons/icon-192.png" });
    n.onclick = () => {
      window.focus();
      navigateTo(href);
      n.close();
    };
  } catch {
    /* ignore */
  }
}

function hasStoredWebPushSub(): boolean {
  try {
    return Boolean(localStorage.getItem(ADMIN_LOCAL_SUB_KEY));
  } catch {
    return false;
  }
}

function isTabHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function notifyIncrease(key: BadgeKey, count: number) {
  const copy = ALERT_COPY[key];
  if (!copy) return;
  toast.info(copy.title, {
    description: copy.body(count),
    action: { label: "View", onClick: () => navigateTo(copy.href) },
  });
  // Only show local fallback OS notification when the tab is hidden AND Web Push
  // is not already subscribed on this device (avoids duplicate OS banners).
  if (desktopNotifyEnabled() && isTabHidden() && !hasStoredWebPushSub()) {
    void showSwOrDesktopNotification(`MFT · ${copy.title}`, copy.body(count), `mft-${key}`, copy.href, true);
  }
}

/** Live counters + role-scoped event feed that power sidebar badges + the notification bell. */
export function useAdminBadges(enabled: boolean, role: AdminRole = "super_admin"): AdminBadges {
  const scopeKey = enabled ? role : "__disabled__";
  const [scopedBadges, setScopedBadges] = useState<{ scope: string; data: AdminBadges }>({
    scope: scopeKey,
    data: EMPTY,
  });
  const badges = scopedBadges.scope === scopeKey ? scopedBadges.data : EMPTY;
  const prev = useRef<Partial<Record<BadgeKey, number>>>({});
  const seenNotifIds = useRef<Set<string> | null>(null);

  useEffect(() => {
    prev.current = {};
    seenNotifIds.current = null;
    if (!enabled) return;

    initSoundUnlock();
    void syncAdminWebPush();

    const onSwMessage = (ev: MessageEvent) => {
      if (ev.data?.type === "MFT_NOTIFICATION_CLICK" && typeof ev.data.url === "string") {
        navigateTo(ev.data.url);
      } else if (ev.data?.type === "MFT_PUSH_SUBSCRIPTION_CHANGED" && ev.data.subscription) {
        const subJson = ev.data.subscription as {
          endpoint?: string;
          expirationTime?: number | null;
          keys?: { p256dh?: string; auth?: string };
        };
        if (subJson.endpoint && subJson.keys?.p256dh && subJson.keys?.auth) {
          void persistAdminPushSubscription({
            endpoint: subJson.endpoint,
            expirationTime: subJson.expirationTime ?? null,
            keys: { p256dh: subJson.keys.p256dh, auth: subJson.keys.auth },
            userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 160) : "",
            platform: typeof navigator !== "undefined" ? (navigator.platform || "").slice(0, 40) : "",
            createdAt: new Date().toISOString(),
          });
        }
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);

    const isSuper = role === "super_admin";
    const isOpsOnly = role === "ops_admin";
    const canHr = role === "super_admin" || role === "hr_admin";
    const currentEmail = (auth.currentUser?.email || "").trim().toLowerCase();

    const set = (patch: Partial<AdminBadges>) =>
      setScopedBadges((cur) => ({
        scope: scopeKey,
        data: { ...(cur.scope === scopeKey ? cur.data : EMPTY), ...patch },
      }));
    const unsubs: Array<() => void> = [
      () => navigator.serviceWorker?.removeEventListener("message", onSwMessage),
    ];

    const mountedAtMs = Date.now();
    const ALERT_RECENCY_WINDOW_MS = 120_000;

    /**
     * Update a counter for sidebar badges & bell queues. Only fire toast/sound/OS
     * alerts on settled server increments when `alertOnIncrease` is true (used for
     * queues not already emitted into `adminNotifications`, preventing duplicate alerts).
     */
    const track = (
      key: BadgeKey,
      count: number,
      extra?: Partial<AdminBadges>,
      fromCache = false,
      alertOnIncrease = false,
    ) => {
      const before = prev.current[key];
      if (!fromCache) {
        if (alertOnIncrease && before !== undefined && count > before) {
          playAdminSound();
          notifyIncrease(key, count);
        }
        prev.current[key] = count;
      }
      set({ [key]: count, ...extra } as Partial<AdminBadges>);
    };

    const safe = (fn: () => () => void) => {
      try {
        unsubs.push(fn());
      } catch {
        /* ignore */
      }
    };

    // Ownership caches used to strictly isolate `ops_admin` badges & notifications to their own workspace
    const ownedAccountIds = new Set<string>();
    const ownedProjectIds = new Set<string>();
    const ownedTaskIds = new Set<string>();
    let accountsReady = false;
    let projectsReady = false;
    let tasksReady = false;
    let latestRawAdminNotifs: AdminNotificationDoc[] = [];
    let latestAdminNotifMeta = { ready: false, fromCache: true };
    let latestRawChats: ChatNotification[] = [];
    let latestChatsFromCache = true;
    let latestTasksSnapDocs: Array<{
      id: string;
      title: string;
      status: string;
      projectId: string;
      accountId: string;
      createdByEmail: string;
      assignedByEmail: string;
      assignedByName: string | null;
    }> = [];
    let latestProjectsSnapDocs: Array<{
      id: string;
      ownerEmails: string[];
      accountIds: string[];
    }> = [];
    let latestTasksFromCache = true;

    const taskOwnedByAm = (t: {
      projectId: string;
      accountId: string;
      createdByEmail: string;
      assignedByEmail: string;
    }) =>
      Boolean(
        (t.projectId && ownedProjectIds.has(t.projectId)) ||
          (t.accountId && ownedAccountIds.has(t.accountId)) ||
          (currentEmail && t.createdByEmail === currentEmail) ||
          (currentEmail && t.assignedByEmail === currentEmail),
      );

    const recomputeOpsScopedStreams = () => {
      if (!isOpsOnly) return;

      // Mirror firestore.rules `isOwnedProject`: `accountManagerEmail`, `accountManagerEmails`, `accountId`, or `accountIds`
      ownedProjectIds.clear();
      for (const p of latestProjectsSnapDocs) {
        if (
          (currentEmail && p.ownerEmails.includes(currentEmail)) ||
          p.accountIds.some((aid) => ownedAccountIds.has(aid))
        ) {
          ownedProjectIds.add(p.id);
        }
      }

      ownedTaskIds.clear();
      let pendingApprovalsCount = 0;
      const pendingSummary: PendingApprovalTaskPreview[] = [];
      for (const t of latestTasksSnapDocs) {
        if (taskOwnedByAm(t)) {
          ownedTaskIds.add(t.id);
          if (t.status === "edit") {
            pendingApprovalsCount += 1;
            if (pendingSummary.length < 5) {
              pendingSummary.push({
                id: t.id,
                title: t.title || "Untitled task",
                assignedByName: t.assignedByName,
                href: `/admin/workspace?tab=tasks&task=${encodeURIComponent(t.id)}`,
              });
            }
          }
        }
      }
      track(
        "pendingApprovals",
        pendingApprovalsCount,
        { pendingApprovalTasksSummary: pendingSummary },
        latestTasksFromCache,
      );

      const scopedChats = latestRawChats.filter((n) => {
        const nAny = n as ChatNotification & { projectId?: string };
        const projId =
          nAny.projectId ||
          (typeof n.taskId === "string" && n.taskId.startsWith("project:")
            ? n.taskId.slice("project:".length)
            : null);
        if (projId) return ownedProjectIds.has(projId);
        if (n.taskId) return ownedTaskIds.has(n.taskId);
        return false;
      });
      track("unreadChats", scopedChats.length, { chatNotifications: scopedChats }, latestChatsFromCache);

      const currentUid = auth.currentUser?.uid || currentEmail || "admin";
      const scopedAdminNotifs = latestRawAdminNotifs
        .filter((ev) => {
          if (isStaffSelfDecisionNotification(ev, currentEmail)) return true;
          if (ev.category === "client" || ev.category === "hr") return false;
          if (Array.isArray(ev.targetEmails) && ev.targetEmails.length > 0) {
            const allowed = ev.targetEmails.map((e) => e.trim().toLowerCase());
            if (!currentEmail || !allowed.includes(currentEmail)) return false;
          }
          if (ev.projectId) return ownedProjectIds.has(ev.projectId);
          if (ev.taskId) return ownedTaskIds.has(ev.taskId);
          if (ev.actorUid && auth.currentUser?.uid && ev.actorUid === auth.currentUser.uid) return true;
          return false;
        })
        .map((ev) => ({ ...ev, href: resolveHrefForRole(ev.href || "/admin/workspace", role) }));

      const unread = scopedAdminNotifs.filter(
        (n) => !Array.isArray(n.readBy) || !n.readBy.includes(currentUid),
      );
      // Wait for ALL ownership sets (accounts, projects, tasks) + settled server adminNotifications
      // before locking the initial baseline so out-of-order hydration never fires a false toast burst.
      const opsOwnershipReady = accountsReady && projectsReady && tasksReady;
      if (seenNotifIds.current === null) {
        if (opsOwnershipReady && latestAdminNotifMeta.ready && !latestAdminNotifMeta.fromCache) {
          seenNotifIds.current = new Set(scopedAdminNotifs.map((i) => i.id));
        }
      } else if (opsOwnershipReady && !latestAdminNotifMeta.fromCache) {
        for (const item of scopedAdminNotifs) {
          if (!seenNotifIds.current.has(item.id)) {
            seenNotifIds.current.add(item.id);
            const alreadyRead = Array.isArray(item.readBy) && item.readBy.includes(currentUid);
            const createdMs = getAdminNotificationCreatedMs(item);
            const isFresh = createdMs !== null && createdMs >= mountedAtMs - ALERT_RECENCY_WINDOW_MS;
            if (item.actorUid !== auth.currentUser?.uid && !alreadyRead && isFresh) {
              const toastBody = formatAdminNotificationBodyWithAssigner(item);
              playAdminSound();
              toast.info(item.title, {
                description: toastBody,
                action: { label: "View", onClick: () => navigateTo(item.href) },
              });
              if (desktopNotifyEnabled() && isTabHidden() && !hasStoredWebPushSub()) {
                void showSwOrDesktopNotification(item.title, toastBody, `mft-ev-${item.id}`, item.href, true);
              }
            }
          }
        }
      }
      set({
        adminNotifications: scopedAdminNotifs,
        unreadAdminNotifs: unread.length,
      });
    };

    // Role-scoped real-time event stream (messages, projects, tasks started/claimed/submitted, new hires, excuses, HR events)
    safe(() =>
      subscribeAdminNotifications(db, role, (items, meta) => {
        if (isOpsOnly) {
          latestRawAdminNotifs = items;
          latestAdminNotifMeta = meta;
          recomputeOpsScopedStreams();
          return;
        }

        const currentUid = auth.currentUser?.uid || auth.currentUser?.email || "admin";
        const unread = items.filter((n) => !Array.isArray(n.readBy) || !n.readBy.includes(currentUid));

        if (seenNotifIds.current === null) {
          // Wait for the first settled server snapshot before recording the baseline
          // so stale cache hydration never triggers false alerts.
          if (meta.ready && !meta.fromCache) {
            seenNotifIds.current = new Set(items.map((i) => i.id));
          }
        } else if (!meta.fromCache) {
          for (const item of items) {
            if (!seenNotifIds.current.has(item.id)) {
              seenNotifIds.current.add(item.id);
              const alreadyRead = Array.isArray(item.readBy) && item.readBy.includes(currentUid);
              const createdMs = getAdminNotificationCreatedMs(item);
              const isFresh = createdMs !== null && createdMs >= mountedAtMs - ALERT_RECENCY_WINDOW_MS;
              if (item.actorUid !== auth.currentUser?.uid && !alreadyRead && isFresh) {
                const toastBody = formatAdminNotificationBodyWithAssigner(item);
                playAdminSound();
                toast.info(item.title, {
                  description: toastBody,
                  action: { label: "View", onClick: () => navigateTo(item.href) },
                });
                // Skip local SW/desktop fallback when tab is visible (in-page toast is shown)
                // or when Web Push is already subscribed on this device (avoids duplicate OS alerts).
                if (desktopNotifyEnabled() && isTabHidden() && !hasStoredWebPushSub()) {
                  void showSwOrDesktopNotification(item.title, toastBody, `mft-ev-${item.id}`, item.href, true);
                }
              }
            }
          }
        }

        set({
          adminNotifications: items,
          unreadAdminNotifs: unread.length,
        });
      }),
    );

    if (isSuper) {
      unsubs.push(
        subscribeAdminChatNotifications(db, (notifs, meta) => {
          track("unreadChats", notifs.length, { chatNotifications: notifs }, Boolean(meta?.fromCache));
        }),
      );
      safe(() =>
        onSnapshot(
          query(collection(db, "tasks"), where("status", "==", "pending-approval")),
          (s) => {
            const pendingSummary: PendingApprovalTaskPreview[] = s.docs.slice(0, 5).map((d) => {
              const data = d.data();
              const resolved = resolveTaskAssigner({
                assignedByName: typeof data.assignedByName === "string" ? data.assignedByName : null,
                assignedByEmail: typeof data.assignedByEmail === "string" ? data.assignedByEmail : null,
                assignedBy: typeof data.assignedBy === "string" ? data.assignedBy : null,
                assignedByRole: typeof data.assignedByRole === "string" ? data.assignedByRole : null,
                createdByName: typeof data.createdByName === "string" ? data.createdByName : null,
                createdByEmail: typeof data.createdByEmail === "string" ? data.createdByEmail : null,
                createdBy: typeof data.createdBy === "string" ? data.createdBy : null,
                createdByRole: typeof data.createdByRole === "string" ? data.createdByRole : null,
              });
              return {
                id: d.id,
                title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : "Untitled task",
                assignedByName: resolved.isLegacy ? null : resolved.label,
                href: `/admin/tasks?task=${encodeURIComponent(d.id)}`,
              };
            });
            track(
              "pendingApprovals",
              s.size,
              { pendingApprovalTasksSummary: pendingSummary },
              s.metadata.fromCache,
            );
          },
          () => {},
        ),
      );
      safe(() =>
        onSnapshot(
          collection(db, "submissions"),
          { includeMetadataChanges: true },
          (s) => {
            let n = 0;
            s.forEach((d) => {
              const st = d.data().status;
              if (!st || st === "new") n += 1;
            });
            track("newSubmissions", n, undefined, s.metadata.fromCache, true);
          },
          () => {},
        ),
      );
    } else if (isOpsOnly && currentEmail) {
      // Strictly scoped AM listeners (NEVER subscribes to `submissions`)
      safe(() =>
        onSnapshot(
          query(collection(db, "workspaceAccounts"), where("ownerEmail", "==", currentEmail)),
          (s) => {
            ownedAccountIds.clear();
            s.forEach((d) => ownedAccountIds.add(d.id));
            accountsReady = true;
            recomputeOpsScopedStreams();
          },
          () => {
            accountsReady = true;
            recomputeOpsScopedStreams();
          },
        ),
      );
      safe(() =>
        onSnapshot(
          collection(db, "projects"),
          (s) => {
            latestProjectsSnapDocs = s.docs.map((d) => {
              const data = d.data();
              const emailSet = new Set<string>();
              const legacyEmail = String(data.accountManagerEmail || "").trim().toLowerCase();
              if (legacyEmail) emailSet.add(legacyEmail);
              if (Array.isArray(data.accountManagerEmails)) {
                for (const item of data.accountManagerEmails) {
                  const clean = String(item || "").trim().toLowerCase();
                  if (clean) emailSet.add(clean);
                }
              }
              const accIdSet = new Set<string>();
              const legacyAccId = String(data.accountId || "").trim();
              if (legacyAccId) accIdSet.add(legacyAccId);
              if (Array.isArray(data.accountIds)) {
                for (const item of data.accountIds) {
                  const clean = String(item || "").trim();
                  if (clean) accIdSet.add(clean);
                }
              }
              return {
                id: d.id,
                ownerEmails: Array.from(emailSet),
                accountIds: Array.from(accIdSet),
              };
            });
            projectsReady = true;
            recomputeOpsScopedStreams();
          },
          () => {
            projectsReady = true;
            recomputeOpsScopedStreams();
          },
        ),
      );
      safe(() =>
        onSnapshot(
          collection(db, "tasks"),
          (s) => {
            latestTasksFromCache = s.metadata.fromCache;
            latestTasksSnapDocs = s.docs.map((d) => {
              const data = d.data();
              const resolved = resolveTaskAssigner({
                assignedByName: typeof data.assignedByName === "string" ? data.assignedByName : null,
                assignedByEmail: typeof data.assignedByEmail === "string" ? data.assignedByEmail : null,
                assignedBy: typeof data.assignedBy === "string" ? data.assignedBy : null,
                assignedByRole: typeof data.assignedByRole === "string" ? data.assignedByRole : null,
                createdByName: typeof data.createdByName === "string" ? data.createdByName : null,
                createdByEmail: typeof data.createdByEmail === "string" ? data.createdByEmail : null,
                createdBy: typeof data.createdBy === "string" ? data.createdBy : null,
                createdByRole: typeof data.createdByRole === "string" ? data.createdByRole : null,
              });
              return {
                id: d.id,
                title: typeof data.title === "string" ? data.title : "",
                status: String(data.status || ""),
                projectId: String(data.projectId || ""),
                accountId: String(data.accountId || ""),
                createdByEmail: String(data.createdByEmail || "").trim().toLowerCase(),
                assignedByEmail: String(data.assignedByEmail || "").trim().toLowerCase(),
                assignedByName: resolved.isLegacy ? null : resolved.label,
              };
            });
            tasksReady = true;
            recomputeOpsScopedStreams();
          },
          () => {
            tasksReady = true;
            recomputeOpsScopedStreams();
          },
        ),
      );
      unsubs.push(
        subscribeAdminChatNotifications(db, (notifs, meta) => {
          latestRawChats = notifs;
          latestChatsFromCache = Boolean(meta?.fromCache);
          recomputeOpsScopedStreams();
        }),
      );
    }

    if (canHr) {
      safe(() =>
        onSnapshot(
          query(collection(db, "workers"), where("status", "==", "pending")),
          (s) => track("pendingWorkers", s.size, undefined, s.metadata.fromCache),
          () => {},
        ),
      );
      safe(() =>
        onSnapshot(
          query(collection(db, "exceptionRequests"), where("status", "==", "pending")),
          (s) => track("pendingExceptions", s.size, undefined, s.metadata.fromCache),
          () => {},
        ),
      );
      safe(() =>
        onSnapshot(
          query(collection(db, "reimbursements"), where("stage", "in", ["pre_approval", "review"])),
          (s) => track("pendingReimbursements", s.size, undefined, s.metadata.fromCache),
          () => {},
        ),
      );

      // Live Admin Fallback Shift Watchdog: triggers server-side shift reconciliation every 2 min
      // using the signed-in HR/Super Admin's Firebase ID token (throttled across tabs via localStorage)
      const RECONCILE_THROTTLE_KEY = "mft.admin.lastShiftReconcileMs";
      const runReconcile = async () => {
        try {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          const now = Date.now();
          try {
            const last = Number(localStorage.getItem(RECONCILE_THROTTLE_KEY) || "0");
            if (now - last < 100_000) return;
            localStorage.setItem(RECONCILE_THROTTLE_KEY, String(now));
          } catch {
            /* ignore storage errors */
          }
          const user = auth.currentUser;
          if (!user) return;
          const idToken = await user.getIdToken();
          await fetch("/api/cron/reconcile-shifts", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${idToken}`,
            },
          });
        } catch {
          /* non-fatal background reconciliation */
        }
      };
      const initialTimer = window.setTimeout(() => void runReconcile(), 5_000);
      const intervalId = window.setInterval(() => void runReconcile(), 120_000);
      unsubs.push(() => {
        window.clearTimeout(initialTimer);
        window.clearInterval(intervalId);
      });
    }

    return () => unsubs.forEach((u) => u());
  }, [enabled, role, scopeKey]);

  return badges;
}
