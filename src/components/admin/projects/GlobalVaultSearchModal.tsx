"use client";

import { useEffect, useMemo, useState } from "react";
import { collectionGroup, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { AdminRole } from "@/lib/admin/nav";
import { toast } from "@/lib/admin/feedback";
import { cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { parseDate, sanitizeHttpUrl, type Project } from "./types";
import {
  VAULT_CATEGORY_PRESETS,
  VAULT_PLATFORMS,
  formatVaultMonthLabel,
  getVaultPlatformDisplayLabel,
  getVaultPlatformMeta,
  sanitizeVaultEditHistory,
  smartSearchVaultItems,
  sortVaultItemsNewest,
  type ProjectVaultItem,
  type VaultEditHistoryEntry,
  type VaultPlatform,
} from "@/lib/admin/projectVault";

interface Props {
  projects: Project[];
  callerRole?: AdminRole;
  onClose: () => void;
  onOpenProjectVault: (projectId: string) => void;
}

function formatCairoStamp(raw: unknown): string {
  const d = parseDate(raw);
  if (!d) return "—";
  return `${cairoYmd(d)} · ${formatCairoTime(d)}`;
}

export default function GlobalVaultSearchModal({
  projects,
  callerRole = "ops_admin",
  onClose,
  onOpenProjectVault,
}: Props) {
  const isSherif = callerRole === "super_admin";
  const [items, setItems] = useState<ProjectVaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [platformFilter, setPlatformFilter] = useState<VaultPlatform | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [mode, setMode] = useState<"search" | "audit">("search");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  useEffect(() => {
    const unsub = onSnapshot(
      collectionGroup(db, "vaultItems"),
      (snap) => {
        const list: ProjectVaultItem[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data() as Omit<ProjectVaultItem, "id">;
          const parentProjId = docSnap.ref.parent.parent?.id || data.projectId || "";
          const proj = parentProjId ? projectMap.get(parentProjId) : undefined;
          list.push({
            ...data,
            id: docSnap.id,
            projectId: data.projectId || parentProjId,
            projectName: data.projectName || proj?.name || "Studio Project",
            clientName: data.clientName ?? proj?.clientName ?? null,
          });
        });
        setItems(sortVaultItemsNewest(list));
        setLoading(false);
      },
      (err) => {
        console.error("Global vault search subscription error:", err);
        setLoading(false);
      },
    );
    return () => unsub();
  }, [projectMap]);

  const results = useMemo(
    () =>
      smartSearchVaultItems(items, query, {
        projectId: projectFilter,
        platform: platformFilter,
        category: categoryFilter,
      }),
    [items, query, projectFilter, platformFilter, categoryFilter],
  );

  const recentStudioAudit = useMemo(() => {
    const rows: Array<{
      key: string;
      projectId: string;
      projectName: string;
      itemTitle: string;
      categoryLabel: string;
      entry: VaultEditHistoryEntry;
      ms: number;
    }> = [];
    for (const item of items) {
      const hist = sanitizeVaultEditHistory(item.editHistory);
      if (hist.length > 0) {
        hist.forEach((entry, idx) => {
          rows.push({
            key: `${item.projectId}_${item.id}_${idx}`,
            projectId: item.projectId,
            projectName: item.projectName,
            itemTitle: item.title,
            categoryLabel: item.categoryLabel,
            entry,
            ms: parseDate(entry.at)?.getTime() ?? 0,
          });
        });
      }
    }
    return rows.sort((a, b) => b.ms - a.ms).slice(0, 60);
  }, [items]);

  const handleCopy = async (item: ProjectVaultItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedId(item.id);
      toast.success("Link copied", { description: item.title });
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1600);
    } catch {
      toast.error("Could not copy link");
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Global Smart Vault Search"
        className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-zinc-950/55 p-4 backdrop-blur-xs animate-fade-in"
        onMouseDown={(ev) => {
          if (ev.target === ev.currentTarget) onClose();
        }}
      >
        <div className="my-auto flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl animate-scale-in dark:border-zinc-800 dark:bg-zinc-950">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 px-5 py-4 dark:border-zinc-800">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold text-zinc-950 dark:text-white">
                🔍 Global Smart Vault Search
              </h2>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-code text-[10px] font-bold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                {items.length} total links
              </span>
            </div>
            <p className="mt-0.5 text-xs text-zinc-500">
              Search Canva, Google Drive, Figma, Strategy, Calendars &amp; Mood Boards across all studio projects (EN, Arabic &amp; typo-tolerant).
            </p>
          </div>
          <div className="flex items-center gap-2">
            {isSherif && (
              <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5 dark:border-zinc-700 dark:bg-zinc-900">
                <button
                  type="button"
                  onClick={() => setMode("search")}
                  className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold ${
                    mode === "search"
                      ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-500 hover:text-zinc-900"
                  }`}
                >
                  Search
                </button>
                <button
                  type="button"
                  onClick={() => setMode("audit")}
                  className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold ${
                    mode === "audit"
                      ? "bg-amber-600 text-white shadow-2xs"
                      : "text-amber-800 hover:text-amber-950 dark:text-amber-300"
                  }`}
                >
                  🛡️ Sherif Audit
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close vault search"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900"
            >
              ✕
            </button>
          </div>
        </div>

        {mode === "search" ? (
          <>
            {/* Search & Filters */}
            <div className="space-y-3 border-b border-zinc-100 bg-zinc-50/60 px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900/40">
              <div className="relative">
                <svg
                  className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  type="search"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder='Try: "stratgey silk medow nov", "canva moad boadrs", "كالندر نوفمبر", "drive ref"...'
                  aria-label="Search all studio client vault links"
                  className="w-full rounded-xl border border-zinc-200 bg-white py-2.5 pl-10 pr-20 text-xs font-medium text-zinc-950 shadow-2xs focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer rounded-lg bg-zinc-100 px-2 py-0.5 text-[10.5px] font-semibold text-zinc-600 hover:bg-zinc-200"
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPlatformFilter("all")}
                    className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                      platformFilter === "all"
                        ? "border-zinc-900 bg-zinc-900 text-white"
                        : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100"
                    }`}
                  >
                    All Platforms
                  </button>
                  {VAULT_PLATFORMS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setPlatformFilter(platformFilter === p.id ? "all" : p.id)}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                        platformFilter === p.id
                          ? p.pillActiveClass
                          : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100"
                      }`}
                    >
                      <span>{p.icon}</span>
                      <span>{p.shortLabel}</span>
                    </button>
                  ))}
                </div>

                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  aria-label="Filter by category"
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                >
                  <option value="all">All Categories</option>
                  {VAULT_CATEGORY_PRESETS.map((c) => (
                    <option key={c.slug} value={c.slug}>
                      {c.icon} {c.label}
                    </option>
                  ))}
                </select>

                <select
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                  aria-label="Filter by project"
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                >
                  <option value="all">All Projects ({projects.length})</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Results List */}
            <div className="flex-1 overflow-y-auto p-5">
              {loading ? (
                <div className="space-y-2.5">
                  {[1, 2, 3, 4].map((n) => (
                    <div key={n} className="h-20 rounded-xl mft-skeleton" />
                  ))}
                </div>
              ) : results.length === 0 ? (
                <div className="py-14 text-center">
                  <p className="text-sm font-bold text-zinc-800 dark:text-zinc-200">
                    {items.length === 0
                      ? "No client vault links saved across projects yet."
                      : "No matching links found."}
                  </p>
                  <p className="mt-1 text-xs text-zinc-500">
                    Open any project → <strong>Client Data</strong> tab to add Canva, Google Drive, Strategy, Calendar, or Mood Board links.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {results.slice(0, 60).map((res, idx) => {
                    const item = res.item;
                    const plat = getVaultPlatformMeta(item.platform);
                    const platLabel = getVaultPlatformDisplayLabel(item.platform, item.platformLabel);
                    const safeHref = sanitizeHttpUrl(item.url);
                    return (
                      <div
                        key={`${item.projectId}_${item.id}`}
                        className="flex flex-col gap-3 rounded-xl border border-zinc-200/90 bg-white p-3.5 transition-all hover:border-zinc-300 hover:shadow-xs sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800 dark:bg-zinc-900/60"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {idx === 0 && query.trim() && (
                              <span className="rounded-full bg-red-600 px-2 py-0.5 font-code text-[9.5px] font-bold uppercase text-white">
                                #1 Match
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onOpenProjectVault(item.projectId);
                              }}
                              className="cursor-pointer rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[10.5px] font-bold text-red-700 hover:bg-red-100"
                            >
                              {item.projectName}
                            </button>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${plat.badgeClass}`}
                            >
                              {plat.icon} {platLabel}
                            </span>
                            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                              {item.categoryLabel}
                            </span>
                            <span className="rounded-full border border-sky-200/80 bg-sky-50 px-2 py-0.5 font-code text-[10px] font-semibold text-sky-800">
                              {item.monthLabel || formatVaultMonthLabel(item.monthKey)}
                            </span>
                          </div>
                          <p className="mt-1.5 truncate text-sm font-bold text-zinc-950 dark:text-white">
                            {item.title}
                          </p>
                          {item.description && (
                            <p className="mt-0.5 line-clamp-1 text-xs text-zinc-500">
                              {item.description}
                            </p>
                          )}
                          <p className="mt-1 text-[10.5px] text-zinc-400">
                            Added by <strong className="text-zinc-600 dark:text-zinc-300">{item.createdByName}</strong>
                            {item.updatedByName && item.updatedByUid !== item.createdByUid && (
                              <> · Edited by <strong className="text-amber-700 dark:text-amber-300">{item.updatedByName}</strong></>
                            )}
                          </p>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {safeHref && (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 rounded-xl bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600"
                            >
                              Open ↗
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopy(item)}
                            className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                          >
                            {copiedId === item.id ? "Copied ✓" : "Copy"}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onOpenProjectVault(item.projectId);
                            }}
                            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100"
                          >
                            Open Vault →
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          /* Sherif Studio-Wide Audit Trail */
          <div className="flex-1 overflow-y-auto p-5">
            <p className="mb-3 text-xs text-zinc-500">
              Chronological record of every Client Data Vault addition &amp; edit across all studio projects.
            </p>
            {recentStudioAudit.length === 0 ? (
              <p className="py-12 text-center text-xs text-zinc-400">No vault activity recorded yet.</p>
            ) : (
              <div className="space-y-2">
                {recentStudioAudit.map((row) => (
                  <div
                    key={row.key}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-amber-200/80 bg-amber-50/40 px-3.5 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full px-2 py-0.5 font-code text-[9.5px] font-bold uppercase ${
                            row.entry.action === "created"
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-amber-100 text-amber-900"
                          }`}
                        >
                          {row.entry.action === "created" ? "Added" : "Edited"}
                        </span>
                        <strong className="text-zinc-950 dark:text-white">{row.entry.byName}</strong>
                        <span className="text-zinc-400">→</span>
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenProjectVault(row.projectId);
                          }}
                          className="cursor-pointer font-semibold text-red-700 hover:underline"
                        >
                          {row.projectName}
                        </button>
                        <span className="text-zinc-400">/</span>
                        <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                          {row.itemTitle}
                        </span>
                      </div>
                      {row.entry.summary && (
                        <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                          {row.entry.summary}
                        </p>
                      )}
                    </div>
                    <span className="shrink-0 font-code text-[10px] text-zinc-400">
                      {formatCairoStamp(row.entry.at)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        </div>
      </div>
    </ModalPortal>
  );
}
