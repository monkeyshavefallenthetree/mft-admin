"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { db } from "@/lib/firebase";
import { CAIRO_TZ, addDaysToYmd, cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import {
  getAdminNotificationCreatedMs,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  type AdminNotificationDoc,
} from "@/lib/adminNotifications";
import type { ChatNotification } from "@/lib/chatNotifications";
import type { AdminBadges } from "@/lib/admin/useAdminBadges";
import { resolveHrefForRole, type AdminRole } from "@/lib/admin/nav";
import TaskCheckpointNotificationCard from "@/components/admin/TaskCheckpointNotificationCard";

export interface NotificationAlertRow {
  key: string;
  count: number;
  label: string;
  href: string;
  tone: "amber" | "blue" | "orange" | "emerald" | "red";
  icon: string;
}

interface Props {
  open: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onNavigate: (href: string) => void;
  role?: AdminRole;
  roleLabel: string;
  defaultHref: string;
  readerKey: string;
  totalAlerts: number;
  badges: AdminBadges;
  alertRows: NotificationAlertRow[];
  desktopOn: boolean;
  soundOn: boolean;
  iosNeedsInstall?: boolean;
  onToggleDesktop: () => Promise<void> | void;
  onTestLockScreenPush: () => Promise<void> | void;
  onToggleSound: () => void;
  onPlaySound: () => void;
}

type FilterTab = "all" | "unread" | "actions" | "messages" | "system";
type TimeGroupKey = "today" | "yesterday" | "earlier";

const TIME_GROUP_LABELS: Record<TimeGroupKey, string> = {
  today: "Today",
  yesterday: "Yesterday",
  earlier: "Earlier",
};

const ARABIC_RE = /[\u0600-\u06FF]/;

function isRtlText(text?: string | null): boolean {
  return Boolean(text && ARABIC_RE.test(text));
}

function Svg({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

function formatCompactTime(ms: number | null, nowMs: number): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (cairoYmd(d) === cairoYmd(nowMs)) {
    if (diffSec < 60) return "now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
    return `${Math.floor(diffSec / 3600)}h`;
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    month: "short",
    day: "numeric",
  }).format(d);
}

function formatFullCairoTooltip(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const datePart = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(d);
  return `${datePart} · ${formatCairoTime(d)} Cairo`;
}

function resolveTimeGroup(ms: number | null, todayYmd: string, yesterdayYmd: string): TimeGroupKey {
  if (ms == null || !Number.isFinite(ms)) return "earlier";
  const ymd = cairoYmd(ms);
  if (ymd === todayYmd) return "today";
  if (ymd === yesterdayYmd) return "yesterday";
  return "earlier";
}

function groupByCairoDay<T>(
  items: T[],
  getMs: (item: T) => number | null,
  todayYmd: string,
  yesterdayYmd: string,
): Array<{ key: TimeGroupKey; label: string; items: T[] }> {
  const buckets: Record<TimeGroupKey, T[]> = { today: [], yesterday: [], earlier: [] };
  for (const item of items) {
    buckets[resolveTimeGroup(getMs(item), todayYmd, yesterdayYmd)].push(item);
  }
  return (["today", "yesterday", "earlier"] as TimeGroupKey[])
    .filter((k) => buckets[k].length > 0)
    .map((k) => ({ key: k, label: TIME_GROUP_LABELS[k], items: buckets[k] }));
}

function resolveChatHref(n: ChatNotification, role: AdminRole = "super_admin"): string {
  const nAny = n as ChatNotification & { projectId?: string };
  const projId =
    nAny.projectId ||
    (typeof n.taskId === "string" && n.taskId.startsWith("project:")
      ? n.taskId.slice("project:".length)
      : null);
  const baseHref = projId
    ? `/admin/projects?project=${encodeURIComponent(projId)}&view=chat`
    : n.taskId
      ? `/admin/tasks?task=${encodeURIComponent(n.taskId)}`
      : "/admin/tasks";
  return resolveHrefForRole(baseHref, role);
}

function categoryMeta(ev: AdminNotificationDoc): { icon: string; bg: string; label: string } {
  const cat = String(ev.category || "hr");
  const et = String(ev.eventType || "");
  if (et.includes("clock") || et.includes("checkin") || et.includes("shift")) {
    return {
      icon: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
      bg: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/25",
      label: "Shift",
    };
  }
  if (cat === "hr") {
    return {
      icon: "M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z",
      bg: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/25",
      label: "HR",
    };
  }
  if (cat === "project") {
    return {
      icon: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
      bg: "bg-sky-50 text-sky-700 ring-1 ring-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:ring-sky-500/25",
      label: "Project",
    };
  }
  if (cat === "task") {
    return {
      icon: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4",
      bg: "bg-amber-50 text-amber-700 ring-1 ring-amber-200/80 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/25",
      label: "Task",
    };
  }
  if (cat === "client") {
    return {
      icon: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
      bg: "bg-violet-50 text-violet-700 ring-1 ring-violet-200/80 dark:bg-violet-500/15 dark:text-violet-300 dark:ring-violet-500/25",
      label: "Client",
    };
  }
  return {
    icon: "M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z",
    bg: "bg-red-50 text-red-700 ring-1 ring-red-200/80 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/25",
    label: "Chat",
  };
}

const ACTION_TONE: Record<NotificationAlertRow["tone"], string> = {
  amber: "bg-amber-50 text-amber-700 ring-1 ring-amber-200/80 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/25",
  blue: "bg-sky-50 text-sky-700 ring-1 ring-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:ring-sky-500/25",
  orange: "bg-orange-50 text-orange-700 ring-1 ring-orange-200/80 dark:bg-orange-500/15 dark:text-orange-300 dark:ring-orange-500/25",
  emerald: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/25",
  red: "bg-red-50 text-red-700 ring-1 ring-red-200/80 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/25",
};

function EmptyState({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-zinc-200/80 bg-zinc-50 text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500">
        <Svg d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" className="h-5 w-5" />
      </div>
      <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{title}</p>
      <p className="mt-1 max-w-[260px] text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
        {subtitle}
      </p>
    </div>
  );
}

export default function NotificationCenter({
  open,
  onToggleOpen,
  onClose,
  onNavigate,
  role = "super_admin",
  roleLabel,
  defaultHref,
  readerKey,
  totalAlerts,
  badges,
  alertRows,
  desktopOn,
  soundOn,
  iosNeedsInstall = false,
  onToggleDesktop,
  onTestLockScreenPush,
  onToggleSound,
  onPlaySound,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<Partial<Record<FilterTab, HTMLButtonElement | null>>>({});

  const [activeTab, setActiveTab] = useState<FilterTab>("all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number }>({ top: 64, right: 16 });

  const measureAnchor = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setAnchorPos({
      top: Math.max(8, Math.round(rect.bottom + 8)),
      right: Math.max(12, Math.round(window.innerWidth - rect.right)),
    });
  };

  // Keep relative timestamps fresh while panel is open
  useEffect(() => {
    if (!open) return;
    const tick = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, [open]);

  // Reposition desktop popover relative to bell trigger on open, resize, and scroll
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(measureAnchor);
    window.addEventListener("resize", measureAnchor);
    window.addEventListener("scroll", measureAnchor, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", measureAnchor);
      window.removeEventListener("scroll", measureAnchor, true);
    };
  }, [open]);

  // Outside-click dismissal (checks trigger + portaled panel) + Escape dismissal restoring focus
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (settingsOpen) {
          setSettingsOpen(false);
        } else {
          onClose();
          triggerRef.current?.focus();
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, settingsOpen, onClose]);

  const todayYmd = cairoYmd(nowMs);
  const yesterdayYmd = addDaysToYmd(todayYmd, -1);

  const isUnreadEvent = (ev: AdminNotificationDoc) =>
    !Array.isArray(ev.readBy) || !ev.readBy.includes(readerKey);

  const unreadSystemEvents = useMemo(
    () => badges.adminNotifications.filter((ev) => !Array.isArray(ev.readBy) || !ev.readBy.includes(readerKey)),
    [badges.adminNotifications, readerKey],
  );

  const actionsTotalCount = useMemo(
    () => alertRows.reduce((sum, r) => sum + r.count, 0),
    [alertRows],
  );

  const unreadCombinedCount = unreadSystemEvents.length + badges.chatNotifications.length;

  const tabs: Array<{ id: FilterTab; label: string; count: number }> = [
    { id: "all", label: "All", count: totalAlerts },
    { id: "unread", label: "Unread", count: unreadCombinedCount },
    { id: "actions", label: "Actions", count: actionsTotalCount },
    { id: "messages", label: "Messages", count: badges.chatNotifications.length },
    { id: "system", label: "System", count: badges.unreadAdminNotifs },
  ];

  const selectTab = (tabId: FilterTab) => {
    setActiveTab(tabId);
    setSettingsOpen(false);
    tabRefs.current[tabId]?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    let nextIdx = idx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    const nextTab = tabs[nextIdx].id;
    selectTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const handleMarkAllRead = async () => {
    if (markingAll || unreadSystemEvents.length === 0) return;
    setMarkingAll(true);
    try {
      await markAllAdminNotificationsRead(db, badges.adminNotifications, readerKey);
    } finally {
      setMarkingAll(false);
    }
  };

  const handleTestPush = async () => {
    if (testingPush) return;
    setTestingPush(true);
    try {
      await onTestLockScreenPush();
    } finally {
      setTestingPush(false);
    }
  };

  const systemFeedItems = activeTab === "unread" ? unreadSystemEvents : badges.adminNotifications;
  const groupedSystemEvents = useMemo(
    () =>
      groupByCairoDay(
        systemFeedItems.slice(0, 30),
        (ev) => getAdminNotificationCreatedMs(ev),
        todayYmd,
        yesterdayYmd,
      ),
    [systemFeedItems, todayYmd, yesterdayYmd],
  );

  const groupedChats = useMemo(
    () =>
      groupByCairoDay(
        badges.chatNotifications.slice(0, 15),
        (n) => n.createdAt?.toDate?.()?.getTime() ?? null,
        todayYmd,
        yesterdayYmd,
      ),
    [badges.chatNotifications, todayYmd, yesterdayYmd],
  );

  const renderChatRow = (n: ChatNotification) => {
    const chatHref = resolveChatHref(n, role);
    const ms = n.createdAt?.toDate?.()?.getTime() ?? null;
    const rtl = isRtlText(n.messagePreview) || isRtlText(n.taskTitle);
    return (
      <Link
        key={n.id}
        href={chatHref}
        onClick={(e) => {
          e.preventDefault();
          onClose();
          onNavigate(chatHref);
        }}
        className="group relative flex items-start gap-3 border-b border-zinc-100/90 bg-red-50/40 px-4 py-3 transition-colors hover:bg-zinc-50 dark:border-zinc-800/80 dark:bg-red-500/[0.06] dark:hover:bg-zinc-800/50"
      >
        <span className="relative mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-50 font-code text-[11px] font-bold text-red-700 ring-1 ring-red-200/80 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/25">
          {(n.senderName || "?").slice(0, 2).toUpperCase()}
          <span
            className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-white dark:ring-[#141419]"
            aria-label="Unread message"
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-2">
            <span className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
              {n.senderName}
            </span>
            <span
              title={formatFullCairoTooltip(ms)}
              className="shrink-0 font-code text-[10px] font-medium text-zinc-400 dark:text-zinc-500"
            >
              {formatCompactTime(ms, nowMs)}
            </span>
          </span>
          <span className="mt-0.5 block truncate text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
            on {n.taskTitle}
          </span>
          <span
            dir={rtl ? "rtl" : "ltr"}
            className="mt-1 block line-clamp-2 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300"
          >
            {n.messagePreview}
          </span>
        </span>
      </Link>
    );
  };

  const renderSystemRow = (ev: AdminNotificationDoc) => {
    const unread = isUnreadEvent(ev);
    const ms = getAdminNotificationCreatedMs(ev);

    // Render designed Visual 5-Stage Checkpoint Notification Card for all task lifecycle notifications
    if (ev.category === "task" || Boolean(ev.taskId)) {
      const targetHref = (() => {
        const rawHref = (ev.href || "").trim();
        if (ev.taskId && !rawHref.includes("task=")) {
          return resolveHrefForRole(`/admin/tasks?task=${encodeURIComponent(ev.taskId)}`, role);
        }
        return resolveHrefForRole(rawHref || defaultHref, role);
      })();

      return (
        <TaskCheckpointNotificationCard
          key={ev.id}
          ev={ev}
          unread={unread}
          timeLabel={formatCompactTime(ms, nowMs)}
          timeTooltip={formatFullCairoTooltip(ms)}
          onOpen={() => {
            if (unread) void markAdminNotificationRead(db, ev.id, readerKey);
            onClose();
            onNavigate(targetHref);
          }}
          onMarkRead={() => {
            void markAdminNotificationRead(db, ev.id, readerKey);
          }}
        />
      );
    }

    const meta = categoryMeta(ev);
    const rtl = isRtlText(ev.title) || isRtlText(ev.body);
    const isTaskOrProject = ev.category === "project";
    const explicitAssigner = typeof ev.assignedByName === "string" ? ev.assignedByName.trim() : "";
    const actorName = typeof ev.actorName === "string" ? ev.actorName.trim() : "";
    const assignerLabel = explicitAssigner;
    const showDistinctActor =
      isTaskOrProject &&
      Boolean(actorName) &&
      (!assignerLabel || actorName.toLowerCase() !== assignerLabel.toLowerCase());

    return (
      <div
        key={ev.id}
        className={`group flex items-start border-b border-zinc-100/90 transition-colors dark:border-zinc-800/80 ${
          unread
            ? "bg-red-50/40 hover:bg-red-50/65 dark:bg-red-500/[0.06] dark:hover:bg-red-500/[0.1]"
            : "bg-white hover:bg-zinc-50/90 dark:bg-transparent dark:hover:bg-zinc-800/40"
        }`}
      >
        <button
          type="button"
          onClick={() => {
            if (unread) void markAdminNotificationRead(db, ev.id, readerKey);
            onClose();
            onNavigate(resolveHrefForRole(ev.href || defaultHref, role));
          }}
          className={`flex min-w-0 flex-1 items-start gap-3 py-3 pl-4 text-left cursor-pointer ${
            unread ? "pr-2" : "pr-4"
          }`}
        >
          <span className={`relative mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${meta.bg}`}>
            <Svg d={meta.icon} className="h-4 w-4" />
            {unread && (
              <span
                className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-white dark:ring-[#141419]"
                aria-label="Unread notification"
              />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-start justify-between gap-2">
              <span
                dir={rtl ? "rtl" : "ltr"}
                className={`line-clamp-1 text-[12.5px] leading-snug ${
                  unread
                    ? "font-semibold text-zinc-950 dark:text-white"
                    : "font-medium text-zinc-700 dark:text-zinc-300"
                }`}
              >
                {ev.title}
              </span>
              <span
                title={formatFullCairoTooltip(ms)}
                className="shrink-0 pt-0.5 font-code text-[10px] font-medium text-zinc-400 dark:text-zinc-500"
              >
                {formatCompactTime(ms, nowMs)}
              </span>
            </span>
            <span
              dir={rtl ? "rtl" : "ltr"}
              className="mt-0.5 block line-clamp-2 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-400"
            >
              {ev.body}
            </span>
            {isTaskOrProject && (assignerLabel || showDistinctActor) && (
              <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {assignerLabel && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-200/90 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                    Assigned by {assignerLabel}
                  </span>
                )}
                {showDistinctActor && (
                  <span className="inline-flex items-center rounded-full border border-zinc-200/80 bg-zinc-100/80 px-2 py-0.5 text-[10px] font-medium text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300">
                    By {actorName}
                  </span>
                )}
              </span>
            )}
          </span>
        </button>

        {/* Inline Mark Read micro-action (touch-visible on mobile, hover/focus reveal on desktop, never overlaps timestamp) */}
        {unread && (
          <div className="flex shrink-0 items-start pr-2.5 pt-2.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void markAdminNotificationRead(db, ev.id, readerKey);
              }}
              title="Mark as read"
              aria-label={`Mark "${ev.title}" as read`}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-zinc-200/80 bg-white/95 text-zinc-500 opacity-100 shadow-xs transition-all hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:border-emerald-500/40 dark:hover:text-emerald-300 cursor-pointer"
            >
              <Svg d="M5 13l4 4L19 7" className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="relative" ref={containerRef}>
      {/* Header Bell Trigger */}
      <button
        ref={triggerRef}
        type="button"
        id="notifications-bell"
        onClick={() => {
          setNowMs(Date.now());
          if (open) {
            onClose();
          } else {
            measureAnchor();
            setSettingsOpen(false);
            onToggleOpen();
          }
        }}
        aria-label={`Notifications${totalAlerts > 0 ? ` (${totalAlerts} open)` : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="admin-notifications-panel"
        className={`relative flex h-9 w-9 items-center justify-center rounded-xl border transition-all cursor-pointer ${
          open
            ? "border-zinc-900 bg-zinc-900 text-white shadow-xs dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950"
            : "border-zinc-200/80 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
        }`}
      >
        <Svg
          d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
          className="h-4.5 w-4.5"
        />
        {totalAlerts > 0 && (
          <span className="absolute -right-1 -top-1 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-red-600 px-1 font-code text-[9.5px] font-bold leading-none text-white ring-2 ring-white dark:ring-[#141419]">
            {totalAlerts > 99 ? "99+" : totalAlerts}
          </span>
        )}
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            {/* Mobile Backdrop (< sm) */}
            <div
              className="fixed inset-0 z-[55] bg-zinc-950/45 backdrop-blur-[2px] sm:hidden animate-fade-in"
              onClick={onClose}
              aria-hidden="true"
            />

            {/* Responsive Popover (Desktop) / Full-Width Sheet (Mobile), portaled outside header backdrop-blur */}
            <section
              ref={panelRef}
              id="admin-notifications-panel"
              role="dialog"
              aria-modal="false"
              aria-labelledby="admin-notif-title"
              className="fixed left-2 right-2 top-16 bottom-3 z-[60] flex flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white shadow-2xl overscroll-contain animate-scale-in sm:left-auto sm:bottom-auto sm:top-[var(--notif-top)] sm:right-[var(--notif-right)] sm:max-h-[min(calc(100vh-var(--notif-top)-16px),640px)] sm:w-[420px] sm:max-w-[calc(100vw-2rem)] dark:border-zinc-800 dark:bg-[#141419]"
              style={
                {
                  boxShadow: "var(--mft-shadow-lg)",
                  "--notif-top": `${anchorPos.top}px`,
                  "--notif-right": `${anchorPos.right}px`,
                } as CSSProperties
              }
            >
            {/* Header Bar */}
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-100 px-4 py-3 dark:border-zinc-800/90">
              <div className="flex min-w-0 items-center gap-2">
                {settingsOpen && (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(false)}
                    aria-label="Back to notifications"
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 cursor-pointer"
                  >
                    <Svg d="M15 19l-7-7 7-7" className="h-4 w-4" />
                  </button>
                )}
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2
                      id="admin-notif-title"
                      className="truncate text-[14px] font-bold tracking-tight text-zinc-950 dark:text-white"
                    >
                      {settingsOpen ? "Notification Settings" : "Notifications"}
                    </h2>
                    {!settingsOpen && totalAlerts > 0 && (
                      <span className="rounded-full bg-red-50 px-2 py-0.5 font-code text-[10px] font-bold text-red-700 ring-1 ring-red-200/70 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/25">
                        {totalAlerts}
                      </span>
                    )}
                  </div>
                  <p className="truncate text-[10.5px] font-medium text-zinc-500 dark:text-zinc-400">
                    {settingsOpen ? "Push alerts, lock-screen & chime preferences" : roleLabel}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {!settingsOpen && unreadSystemEvents.length > 0 && (
                  <button
                    type="button"
                    disabled={markingAll}
                    onClick={() => void handleMarkAllRead()}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-950 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white cursor-pointer"
                  >
                    <Svg d="M5 13l4 4L19 7" className="h-3.5 w-3.5 text-red-600" />
                    <span>{markingAll ? "Marking…" : "Mark all read"}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setSettingsOpen((s) => !s)}
                  aria-label={settingsOpen ? "Close notification settings" : "Open notification settings"}
                  aria-pressed={settingsOpen}
                  title="Notification settings"
                  className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${
                    settingsOpen
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950"
                      : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                  }`}
                >
                  <Svg
                    d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                    className="h-4 w-4"
                  />
                  {!desktopOn && !settingsOpen && (
                    <span
                      title="Push notifications are paused"
                      className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white dark:ring-[#141419]"
                    />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    triggerRef.current?.focus();
                  }}
                  aria-label="Close notifications"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:hidden dark:hover:bg-zinc-800 dark:hover:text-zinc-100 cursor-pointer"
                >
                  <Svg d="M6 18L18 6M6 6l12 12" className="h-4 w-4" />
                </button>
              </div>
            </header>

            {settingsOpen ? (
              /* Dedicated Notification Settings Sub-View */
              <div className="flex-1 space-y-3 overflow-y-auto p-4 overscroll-contain">
                {/* Push Notifications Card */}
                <div className="rounded-xl border border-zinc-200/85 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-zinc-700 ring-1 ring-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-200 dark:ring-zinc-700">
                        <Svg d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" className="h-4 w-4" />
                      </span>
                      <div>
                        <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                          Lock Screen &amp; Mobile Push
                        </p>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                          Receive instant shift, exception, and task alerts even when this tab is closed.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={desktopOn}
                      aria-label="Toggle push notifications"
                      onClick={() => void onToggleDesktop()}
                      className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors cursor-pointer ${
                        desktopOn ? "bg-red-600" : "bg-zinc-300 dark:bg-zinc-700"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-4 w-4 rounded-full bg-[#ffffff] shadow transition-all ${
                          desktopOn ? "left-[18px]" : "left-0.5"
                        }`}
                      />
                    </button>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-zinc-200/70 pt-2.5 dark:border-zinc-800">
                    <span className="inline-flex items-center gap-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      <span className={`h-1.5 w-1.5 rounded-full ${desktopOn ? "bg-emerald-500" : "bg-amber-500"}`} />
                      {desktopOn ? "Active on this device" : "Paused"}
                    </span>
                    <button
                      type="button"
                      disabled={testingPush}
                      onClick={() => void handleTestPush()}
                      className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                    >
                      {testingPush ? "Scheduling…" : "Test Push (4s)"}
                    </button>
                  </div>
                </div>

                {/* Sound Card */}
                <div className="rounded-xl border border-zinc-200/85 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-zinc-700 ring-1 ring-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-200 dark:ring-zinc-700">
                        <Svg d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" className="h-4 w-4" />
                      </span>
                      <div>
                        <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                          Notification Chime
                        </p>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                          Play a subtle audio chime when new real-time events arrive while this tab is open.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={soundOn}
                      aria-label="Toggle notification sound"
                      onClick={onToggleSound}
                      className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors cursor-pointer ${
                        soundOn ? "bg-red-600" : "bg-zinc-300 dark:bg-zinc-700"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-4 w-4 rounded-full bg-[#ffffff] shadow transition-all ${
                          soundOn ? "left-[18px]" : "left-0.5"
                        }`}
                      />
                    </button>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-zinc-200/70 pt-2.5 dark:border-zinc-800">
                    <span className="font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      {soundOn ? "Chime active" : "Muted"}
                    </span>
                    <button
                      type="button"
                      onClick={onPlaySound}
                      className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                    >
                      Test Sound
                    </button>
                  </div>
                </div>

                {/* Compact iOS Safari Home Screen Guide */}
                {iosNeedsInstall && (
                  <div className="rounded-xl border border-amber-200/80 bg-amber-50/70 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    <p className="font-semibold">iPhone / iPad Lock-Screen Push</p>
                    <p className="mt-1 text-[11px] leading-relaxed opacity-90">
                      In Safari, tap <strong>Share</strong> → <strong>Add to Home Screen</strong>, then open
                      MFT Studio from the installed Home Screen icon and enable push above.
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <>
                {/* Accessible Single-Row Filter Tablist */}
                <div
                  role="tablist"
                  aria-label="Filter notifications"
                  className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-zinc-100 px-3 dark:border-zinc-800/90"
                  style={{ scrollbarWidth: "none" }}
                >
                  {tabs.map((tab, idx) => {
                    const selected = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        ref={(el) => {
                          tabRefs.current[tab.id] = el;
                        }}
                        type="button"
                        role="tab"
                        id={`notif-tab-${tab.id}`}
                        aria-selected={selected}
                        aria-controls="admin-notif-tabpanel"
                        tabIndex={selected ? 0 : -1}
                        onClick={() => selectTab(tab.id)}
                        onKeyDown={(e) => handleTabKeyDown(e, idx)}
                        className={`mft-tab-btn inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 py-2.5 text-xs font-semibold transition-colors cursor-pointer ${
                          selected
                            ? "text-zinc-950 dark:text-white"
                            : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                        }`}
                      >
                        <span>{tab.label}</span>
                        {tab.count > 0 && (
                          <span
                            className={`rounded-full px-1.5 py-[1px] font-code text-[9.5px] font-bold leading-4 ${
                              selected
                                ? "bg-red-600 text-white"
                                : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                            }`}
                          >
                            {tab.count > 99 ? "99+" : tab.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Scrollable Time-Grouped Feed */}
                <div
                  id="admin-notif-tabpanel"
                  role="tabpanel"
                  aria-labelledby={`notif-tab-${activeTab}`}
                  className="flex-1 overflow-y-auto overscroll-contain"
                >
                  {/* ACTIONS TAB or Compact Action Strip in ALL */}
                  {activeTab === "actions" && (
                    alertRows.length === 0 ? (
                      <EmptyState
                        title="No pending actions"
                        subtitle="All task approvals, worker onboarding, exceptions, and leads are up to date."
                      />
                    ) : (
                      <div>
                        {alertRows.map((r) => {
                          const pendingPreviews =
                            r.key === "pendingApprovals"
                              ? (badges.pendingApprovalTasksSummary ?? []).slice(0, 3)
                              : [];
                          return (
                            <div
                              key={r.key}
                              className="border-b border-zinc-100/90 dark:border-zinc-800/80"
                            >
                              <Link
                                href={r.href}
                                onClick={(e) => {
                                  e.preventDefault();
                                  onClose();
                                  onNavigate(r.href);
                                }}
                                className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                              >
                                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${ACTION_TONE[r.tone]}`}>
                                  <Svg d={r.icon} className="h-4 w-4" />
                                </span>
                                <span className="min-w-0 flex-1 text-[13px] font-medium text-zinc-800 dark:text-zinc-200">
                                  {r.label}
                                </span>
                                <span className="rounded-full bg-zinc-900 px-2 py-0.5 font-code text-[10.5px] font-bold text-white dark:bg-zinc-100 dark:text-zinc-950">
                                  {r.count}
                                </span>
                                <Svg d="M9 5l7 7-7 7" className="h-3.5 w-3.5 text-zinc-400" />
                              </Link>
                              {pendingPreviews.length > 0 && (
                                <div className="space-y-1 bg-zinc-50/60 px-4 pb-2.5 pt-0.5 dark:bg-zinc-900/40">
                                  {pendingPreviews.map((t) => (
                                    <Link
                                      key={t.id}
                                      href={t.href}
                                      onClick={(e) => {
                                        e.preventDefault();
                                        onClose();
                                        onNavigate(t.href);
                                      }}
                                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px] text-zinc-700 transition-colors hover:bg-white dark:text-zinc-300 dark:hover:bg-zinc-800"
                                    >
                                      <span className="truncate font-medium">{t.title}</span>
                                      {t.assignedByName && (
                                        <span className="shrink-0 rounded-full border border-sky-200/90 bg-sky-50 px-2 py-0.5 text-[9.5px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                                          Assigned by {t.assignedByName}
                                        </span>
                                      )}
                                    </Link>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )
                  )}

                  {/* MESSAGES TAB */}
                  {activeTab === "messages" && (
                    groupedChats.length === 0 ? (
                      <EmptyState
                        title="No unread messages"
                        subtitle="Task and project chat messages will appear here as soon as team members reply."
                      />
                    ) : (
                      groupedChats.map((grp) => (
                        <div key={`chat-grp-${grp.key}`}>
                          <div className="sticky top-0 z-10 border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                            {grp.label}
                          </div>
                          {grp.items.map(renderChatRow)}
                        </div>
                      ))
                    )
                  )}

                  {/* SYSTEM TAB */}
                  {activeTab === "system" && (
                    groupedSystemEvents.length === 0 ? (
                      <EmptyState
                        title="No system activity yet"
                        subtitle="Live shift clock-ins, check-ins, exceptions, and workspace events appear here."
                      />
                    ) : (
                      groupedSystemEvents.map((grp) => (
                        <div key={`sys-grp-${grp.key}`}>
                          <div className="sticky top-0 z-10 border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                            {grp.label}
                          </div>
                          {grp.items.map(renderSystemRow)}
                        </div>
                      ))
                    )
                  )}

                  {/* UNREAD TAB */}
                  {activeTab === "unread" && (
                    badges.chatNotifications.length === 0 && groupedSystemEvents.length === 0 ? (
                      <EmptyState
                        title="No unread notifications"
                        subtitle="You've read everything in your inbox. Nice work."
                      />
                    ) : (
                      <>
                        {badges.chatNotifications.length > 0 && (
                          <div>
                            <div className="sticky top-0 z-10 border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                              Unread Messages ({badges.chatNotifications.length})
                            </div>
                            {badges.chatNotifications.slice(0, 8).map(renderChatRow)}
                          </div>
                        )}
                        {groupedSystemEvents.map((grp) => (
                          <div key={`unread-grp-${grp.key}`}>
                            <div className="sticky top-0 z-10 border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                              {grp.label}
                            </div>
                            {grp.items.map(renderSystemRow)}
                          </div>
                        ))}
                      </>
                    )
                  )}

                  {/* ALL TAB */}
                  {activeTab === "all" && (
                    alertRows.length === 0 &&
                    badges.chatNotifications.length === 0 &&
                    groupedSystemEvents.length === 0 ? (
                      <EmptyState
                        title="You're all caught up"
                        subtitle="Nothing needs your attention right now."
                      />
                    ) : (
                      <>
                        {alertRows.length > 0 && (
                          <div className="border-b border-zinc-100 bg-zinc-50/60 px-3.5 py-2.5 dark:border-zinc-800/90 dark:bg-zinc-900/40">
                            <p className="mb-2 px-0.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                              Needs Action
                            </p>
                            <div className="flex flex-wrap gap-1.5">
                              {alertRows.map((r) => (
                                <Link
                                  key={r.key}
                                  href={r.href}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    onClose();
                                    onNavigate(r.href);
                                  }}
                                  className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200/85 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-800 shadow-2xs transition-all hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-700"
                                >
                                  <span className={`flex h-5 w-5 items-center justify-center rounded-md ${ACTION_TONE[r.tone]}`}>
                                    <Svg d={r.icon} className="h-3 w-3" />
                                  </span>
                                  <span>{r.label}</span>
                                  <span className="rounded-full bg-zinc-900 px-1.5 py-[1px] font-code text-[10px] font-bold text-white dark:bg-zinc-100 dark:text-zinc-950">
                                    {r.count}
                                  </span>
                                </Link>
                              ))}
                            </div>
                          </div>
                        )}

                        {badges.chatNotifications.length > 0 && (
                          <div>
                            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                              <span>Unread Messages ({badges.chatNotifications.length})</span>
                              {badges.chatNotifications.length > 6 && (
                                <button
                                  type="button"
                                  onClick={() => selectTab("messages")}
                                  className="font-sans text-[10.5px] font-semibold normal-case tracking-normal text-red-600 hover:text-red-700 cursor-pointer"
                                >
                                  View all
                                </button>
                              )}
                            </div>
                            {badges.chatNotifications.slice(0, 6).map(renderChatRow)}
                          </div>
                        )}

                        {groupedSystemEvents.map((grp) => (
                          <div key={`all-grp-${grp.key}`}>
                            <div className="sticky top-0 z-10 border-b border-zinc-100 bg-zinc-50/95 px-4 py-1.5 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-500 backdrop-blur-xs dark:border-zinc-800/90 dark:bg-[#18181f]/95 dark:text-zinc-400">
                              {grp.label}
                            </div>
                            {grp.items.map(renderSystemRow)}
                          </div>
                        ))}
                      </>
                    )
                  )}
                </div>
              </>
            )}
            </section>
          </>,
          document.body,
        )}
    </div>
  );
}
