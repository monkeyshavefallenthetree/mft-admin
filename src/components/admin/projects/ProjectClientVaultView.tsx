"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, onSnapshot } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { db } from "@/lib/firebase";
import type { AdminRole } from "@/lib/admin/nav";
import { resolveTaskActor } from "@/lib/admin/taskAttribution";
import { confirmDialog, toast } from "@/lib/admin/feedback";
import { formatCairoTime, cairoYmd } from "@/lib/admin/cairoTime";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import CanvaImportModal from "./CanvaImportModal";
import { parseDate, sanitizeHttpUrl, type Project } from "./types";
import {
  VAULT_CATEGORY_PRESETS,
  VAULT_PLATFORMS,
  createProjectVaultItem,
  deleteProjectVaultItem,
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  getCurrentCairoMonthKey,
  getVaultPlatformDisplayLabel,
  getVaultPlatformMeta,
  normalizeVaultCategorySlug,
  sanitizeVaultEditHistory,
  smartSearchVaultItems,
  sortVaultItemsNewest,
  updateProjectVaultItem,
  type ProjectVaultItem,
  type VaultEditHistoryEntry,
  type VaultPlatform,
} from "@/lib/admin/projectVault";

interface Props {
  project: Project;
  callerRole?: AdminRole;
  onOpenGlobalSearch?: () => void;
}

function formatRoleBadge(role: string | null | undefined): string {
  const r = (role || "").trim().toLowerCase();
  if (r === "super_admin") return "Sherif · Super Admin";
  if (r === "ops_admin") return "Account Manager";
  if (r === "hr_admin") return "HR Admin";
  return "Team Member";
}

function formatCairoDateStamp(raw: unknown): string {
  const d = parseDate(raw);
  if (!d) return "—";
  return `${cairoYmd(d)} · ${formatCairoTime(d)}`;
}

function extractShortHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 42);
  }
}

export default function ProjectClientVaultView({
  project,
  callerRole = "ops_admin",
  onOpenGlobalSearch,
}: Props) {
  const isSherif = callerRole === "super_admin";
  const canDeleteAny = callerRole === "super_admin" || callerRole === "ops_admin";

  const [items, setItems] = useState<ProjectVaultItem[]>([]);
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const loading = loadedProjectId !== project.id;
  const [searchQuery, setSearchQuery] = useState("");
  const [platformFilter, setPlatformFilter] = useState<VaultPlatform | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [monthFilter, setMonthFilter] = useState<string>("all");
  const [showSherifAudit, setShowSherifAudit] = useState(false);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Add / Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<ProjectVaultItem | null>(null);
  const [formUrl, setFormUrl] = useState("");
  const [formTitle, setFormTitle] = useState("");
  const [formPlatform, setFormPlatform] = useState<VaultPlatform>("canva");
  const [formPlatformLabel, setFormPlatformLabel] = useState("");
  const [platformTouched, setPlatformTouched] = useState(false);
  const [formCategory, setFormCategory] = useState("strategy");
  const [useCustomCategory, setUseCustomCategory] = useState(false);
  const [customCategoryLabel, setCustomCategoryLabel] = useState("");
  const [isEvergreen, setIsEvergreen] = useState(false);
  const [formMonth, setFormMonth] = useState(() => getCurrentCairoMonthKey());
  const [formDescription, setFormDescription] = useState("");
  const [formTags, setFormTags] = useState("");
  const [saving, setSaving] = useState(false);
  const [canvaModalOpen, setCanvaModalOpen] = useState(false);
  const [canvaInitialError, setCanvaInitialError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const canvaStatus = url.searchParams.get("canva");
    const canvaError = url.searchParams.get("canva_error");
    if (!canvaStatus && !canvaError) return;

    url.searchParams.delete("canva");
    url.searchParams.delete("canva_error");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

    queueMicrotask(() => {
      if (canvaError) {
        setCanvaInitialError(canvaError);
        setCanvaModalOpen(true);
        toast.error("Canva connection error", { description: canvaError });
      } else if (canvaStatus === "connected") {
        setCanvaInitialError(null);
        setCanvaModalOpen(true);
        toast.success("Canva account connected!");
      }
    });
  }, []);

  // Live per-project listener (zero composite indexes; sorted client-side)
  useEffect(() => {
    const unsub = onSnapshot(
      collection(db, "projects", project.id, "vaultItems"),
      (snap) => {
        const list: ProjectVaultItem[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data() as Omit<ProjectVaultItem, "id">;
          list.push({
            ...data,
            id: docSnap.id,
            projectId: data.projectId || project.id,
            projectName: data.projectName || project.name,
            clientName: data.clientName ?? project.clientName ?? null,
          });
        });
        setItems(sortVaultItemsNewest(list));
        setLoadedProjectId(project.id);
      },
      (err) => {
        console.error("Vault items listener error:", err);
        setLoadedProjectId(project.id);
      },
    );
    return () => unsub();
  }, [project.id, project.name, project.clientName]);

  // Platform counts across all items in this project
  const platformCounts = useMemo(() => {
    const counts = new Map<VaultPlatform, number>();
    for (const item of items) {
      counts.set(item.platform, (counts.get(item.platform) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  // Dynamic Category Tabs = 8 presets + any custom tabs created inside this project
  const categoryTabs = useMemo(() => {
    const scopeItems =
      platformFilter === "all" ? items : items.filter((i) => i.platform === platformFilter);
    const counts = new Map<string, number>();
    const customMap = new Map<string, string>();
    const presetSlugs = new Set(VAULT_CATEGORY_PRESETS.map((c) => c.slug));

    for (const item of scopeItems) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
      if (!presetSlugs.has(item.category) && !customMap.has(item.category)) {
        customMap.set(item.category, item.categoryLabel || item.category);
      }
    }
    // Also surface any custom tabs present across all project items even when filtered
    for (const item of items) {
      if (!presetSlugs.has(item.category) && !customMap.has(item.category)) {
        customMap.set(item.category, item.categoryLabel || item.category);
      }
    }

    const tabs = [
      ...VAULT_CATEGORY_PRESETS.map((p) => ({
        slug: p.slug,
        label: p.label,
        icon: p.icon,
        count: counts.get(p.slug) ?? 0,
        isCustom: false,
      })),
      ...Array.from(customMap.entries()).map(([slug, label]) => ({
        slug,
        label,
        icon: "🏷️",
        count: counts.get(slug) ?? 0,
        isCustom: true,
      })),
    ];
    return tabs;
  }, [items, platformFilter]);

  // Available months sorted newest-first + Evergreen
  const availableMonths = useMemo(() => {
    const scopeItems = items.filter((i) => {
      if (platformFilter !== "all" && i.platform !== platformFilter) return false;
      if (categoryFilter !== "all" && i.category !== categoryFilter) return false;
      return true;
    });
    const counts = new Map<string, number>();
    for (const item of scopeItems) {
      const k = item.monthKey || "evergreen";
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const keys = Array.from(counts.keys()).sort((a, b) => {
      if (a === "evergreen") return -1;
      if (b === "evergreen") return 1;
      return b.localeCompare(a);
    });
    return keys.map((k) => ({
      key: k,
      label: formatVaultMonthLabel(k),
      count: counts.get(k) ?? 0,
    }));
  }, [items, platformFilter, categoryFilter]);

  // Typo-tolerant Smart Search results
  const searchResults = useMemo(
    () =>
      smartSearchVaultItems(items, searchQuery, {
        platform: platformFilter,
        category: categoryFilter,
        monthKey: monthFilter,
      }),
    [items, searchQuery, platformFilter, categoryFilter, monthFilter],
  );

  // Month-grouped sections when not actively searching
  const groupedByMonth = useMemo(() => {
    const groups = new Map<string, { monthKey: string; monthLabel: string; items: ProjectVaultItem[] }>();
    for (const r of searchResults) {
      const mk = r.item.monthKey || "evergreen";
      const ml = r.item.monthLabel || formatVaultMonthLabel(mk);
      const existing = groups.get(mk);
      if (existing) {
        existing.items.push(r.item);
      } else {
        groups.set(mk, { monthKey: mk, monthLabel: ml, items: [r.item] });
      }
    }
    return Array.from(groups.values()).sort((a, b) => {
      if (a.monthKey === "evergreen") return 1;
      if (b.monthKey === "evergreen") return -1;
      return b.monthKey.localeCompare(a.monthKey);
    });
  }, [searchResults]);

  // Sherif's Chronological Audit Log across all items in this project
  const sherifAuditLog = useMemo(() => {
    const entries: Array<{
      key: string;
      itemId: string;
      itemTitle: string;
      platform: VaultPlatform;
      categoryLabel: string;
      entry: VaultEditHistoryEntry;
      ms: number;
    }> = [];
    for (const item of items) {
      const hist = sanitizeVaultEditHistory(item.editHistory);
      if (hist.length > 0) {
        hist.forEach((entry, idx) => {
          entries.push({
            key: `${item.id}_${idx}_${entry.at}`,
            itemId: item.id,
            itemTitle: item.title,
            platform: item.platform,
            categoryLabel: item.categoryLabel,
            entry,
            ms: parseDate(entry.at)?.getTime() ?? 0,
          });
        });
      } else {
        const ms = parseDate(item.updatedAt)?.getTime() ?? parseDate(item.createdAt)?.getTime() ?? 0;
        entries.push({
          key: `${item.id}_fallback`,
          itemId: item.id,
          itemTitle: item.title,
          platform: item.platform,
          categoryLabel: item.categoryLabel,
          entry: {
            action: "created",
            byUid: item.createdByUid,
            byEmail: item.createdByEmail,
            byName: item.createdByName || "Team Member",
            byRole: item.createdByRole || "worker",
            at: ms ? new Date(ms).toISOString() : new Date().toISOString(),
            summary: `Added to ${item.categoryLabel} (${item.monthLabel || formatVaultMonthLabel(item.monthKey)})`,
          },
          ms,
        });
      }
    }
    return entries.sort((a, b) => b.ms - a.ms).slice(0, 40);
  }, [items]);

  const openAddModal = () => {
    setEditingItem(null);
    setFormUrl("");
    setFormTitle("");
    setFormPlatform(platformFilter !== "all" ? platformFilter : "canva");
    setFormPlatformLabel("");
    setPlatformTouched(platformFilter !== "all");
    if (categoryFilter !== "all") {
      const isPreset = VAULT_CATEGORY_PRESETS.some((p) => p.slug === categoryFilter);
      if (isPreset) {
        setUseCustomCategory(false);
        setFormCategory(categoryFilter);
        setCustomCategoryLabel("");
      } else {
        const matchedTab = categoryTabs.find((t) => t.slug === categoryFilter);
        setUseCustomCategory(true);
        setFormCategory(categoryFilter);
        setCustomCategoryLabel(matchedTab?.label || categoryFilter);
      }
    } else {
      setUseCustomCategory(false);
      setFormCategory("strategy");
      setCustomCategoryLabel("");
    }
    if (monthFilter === "evergreen") {
      setIsEvergreen(true);
      setFormMonth(getCurrentCairoMonthKey());
    } else if (monthFilter !== "all") {
      setIsEvergreen(false);
      setFormMonth(monthFilter);
    } else {
      setIsEvergreen(false);
      setFormMonth(getCurrentCairoMonthKey());
    }
    setFormDescription("");
    setFormTags("");
    setModalOpen(true);
  };

  const openEditModal = (item: ProjectVaultItem) => {
    setEditingItem(item);
    setFormUrl(item.url || "");
    setFormTitle(item.title || "");
    setFormPlatform(item.platform || "other");
    setFormPlatformLabel(item.platformLabel || "");
    setPlatformTouched(true);
    const isPreset = VAULT_CATEGORY_PRESETS.some((p) => p.slug === item.category);
    if (isPreset) {
      setUseCustomCategory(false);
      setFormCategory(item.category);
      setCustomCategoryLabel("");
    } else {
      setUseCustomCategory(true);
      setFormCategory(item.category);
      setCustomCategoryLabel(item.categoryLabel || item.category);
    }
    if (item.monthKey === "evergreen") {
      setIsEvergreen(true);
      setFormMonth(getCurrentCairoMonthKey());
    } else {
      setIsEvergreen(false);
      setFormMonth(item.monthKey || getCurrentCairoMonthKey());
    }
    setFormDescription(item.description || "");
    setFormTags(Array.isArray(item.tags) ? item.tags.join(", ") : "");
    setModalOpen(true);
  };

  const handleUrlChange = (nextUrl: string) => {
    setFormUrl(nextUrl);
    if (!platformTouched && nextUrl.trim().length > 6) {
      const detected = detectVaultPlatformFromUrl(nextUrl);
      setFormPlatform(detected);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const user = getAuth().currentUser;
    if (!user) {
      toast.error("Please sign in to save Client Data Vault links.");
      return;
    }
    const safeUrl = sanitizeHttpUrl(formUrl);
    if (!safeUrl) {
      toast.warning("Enter a valid http:// or https:// URL");
      return;
    }
    if (!formTitle.trim()) {
      toast.warning("Enter a clear title for this link");
      return;
    }
    if (useCustomCategory && !customCategoryLabel.trim()) {
      toast.warning("Enter a name for your custom category tab");
      return;
    }

    const actor = resolveTaskActor(user, callerRole);
    const vaultActor = {
      uid: user.uid,
      email: (user.email || actor.email || "").trim().toLowerCase(),
      name: actor.name,
      role: callerRole,
    };

    const chosenCategorySlug = useCustomCategory
      ? normalizeVaultCategorySlug(customCategoryLabel)
      : formCategory;
    const chosenCategoryLabel = useCustomCategory ? customCategoryLabel.trim() : undefined;
    const chosenMonthKey = isEvergreen ? "evergreen" : formMonth || getCurrentCairoMonthKey();

    setSaving(true);
    try {
      if (editingItem) {
        await updateProjectVaultItem(
          db,
          editingItem,
          {
            title: formTitle.trim(),
            url: safeUrl,
            platform: formPlatform,
            platformLabel: formPlatform === "other" ? formPlatformLabel.trim() || null : null,
            category: chosenCategorySlug,
            categoryLabel: chosenCategoryLabel,
            monthKey: chosenMonthKey,
            description: formDescription.trim() || null,
            tags: formTags,
          },
          vaultActor,
        );
        toast.success("Vault link updated", { description: formTitle.trim() });
      } else {
        await createProjectVaultItem(
          db,
          {
            projectId: project.id,
            projectName: project.name,
            clientName: project.clientName ?? null,
            title: formTitle.trim(),
            url: safeUrl,
            platform: formPlatform,
            platformLabel: formPlatform === "other" ? formPlatformLabel.trim() || null : null,
            category: chosenCategorySlug,
            categoryLabel: chosenCategoryLabel,
            monthKey: chosenMonthKey,
            description: formDescription.trim() || null,
            tags: formTags,
          },
          vaultActor,
        );
        toast.success("Added to Client Data Vault", { description: formTitle.trim() });
      }
      setModalOpen(false);
    } catch (err) {
      console.error("Failed to save vault item:", err);
      toast.error(err instanceof Error ? err.message : "Failed to save link");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: ProjectVaultItem) => {
    const ok = await confirmDialog({
      title: `Delete "${item.title}"?`,
      message: "This removes the link from this project's Client Data Vault for everyone.",
      confirmLabel: "Delete Link",
      tone: "danger",
    });
    if (!ok) return;
    const user = getAuth().currentUser;
    const actor = resolveTaskActor(user, callerRole);
    try {
      await deleteProjectVaultItem(db, item.projectId, item.id, item.title, { name: actor.name });
      toast.success("Vault link removed", { description: item.title });
    } catch (err) {
      console.error("Delete vault item failed:", err);
      toast.error("Failed to delete vault link");
    }
  };

  const handleCopy = async (item: ProjectVaultItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedId(item.id);
      toast.success("Link copied", { description: item.title });
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1800);
    } catch {
      toast.error("Could not copy link");
    }
  };

  const currentUid = getAuth().currentUser?.uid || "";

  const renderVaultCard = (item: ProjectVaultItem, rankIndex?: number) => {
    const plat = getVaultPlatformMeta(item.platform);
    const platLabel = getVaultPlatformDisplayLabel(item.platform, item.platformLabel);
    const safeHref = sanitizeHttpUrl(item.url);
    const history = sanitizeVaultEditHistory(item.editHistory);
    const wasEdited =
      history.length > 1 ||
      (item.updatedByUid && item.createdByUid && item.updatedByUid !== item.createdByUid) ||
      Boolean(
        parseDate(item.updatedAt) &&
          parseDate(item.createdAt) &&
          (parseDate(item.updatedAt)!.getTime() - parseDate(item.createdAt)!.getTime()) > 5000,
      );
    const canDeleteItem = canDeleteAny || (Boolean(currentUid) && item.createdByUid === currentUid);
    const isHistoryOpen = expandedHistoryId === item.id;

    return (
      <div
        key={item.id}
        className="group relative flex flex-col justify-between rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-2xs transition-all hover:border-zinc-300 hover:shadow-sm dark:border-zinc-800 dark:bg-zinc-900/70"
      >
        <div>
          {/* Top badges row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {typeof rankIndex === "number" && rankIndex === 0 && searchQuery.trim() && (
                <span className="inline-flex items-center rounded-full bg-red-600 px-2 py-0.5 font-code text-[9.5px] font-bold uppercase text-white">
                  Top Match
                </span>
              )}
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${plat.badgeClass}`}
              >
                <span>{plat.icon}</span>
                <span>{platLabel}</span>
              </span>
              <span className="inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                {item.categoryLabel}
              </span>
              <span className="inline-flex items-center rounded-full border border-sky-200/80 bg-sky-50 px-2 py-0.5 font-code text-[10px] font-semibold text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                {item.monthKey === "evergreen" ? "📌 Evergreen" : `📅 ${item.monthLabel || formatVaultMonthLabel(item.monthKey)}`}
              </span>
            </div>

            {/* Quick actions */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => openEditModal(item)}
                className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-semibold text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-950 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
              >
                Edit
              </button>
              {canDeleteItem && (
                <button
                  type="button"
                  onClick={() => void handleDelete(item)}
                  aria-label={`Delete ${item.title}`}
                  className="cursor-pointer rounded-lg border border-transparent px-1.5 py-1 text-[11px] font-semibold text-zinc-400 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                  title="Delete link"
                >
                  ✕
                </button>
              )}
            </div>
          </div>

          {/* Title & domain */}
          <h4 className="mt-2.5 text-sm font-bold leading-snug text-zinc-950 dark:text-white">
            {item.title}
          </h4>
          <p className="mt-0.5 truncate font-code text-[10.5px] text-zinc-400">
            {extractShortHost(item.url)}
          </p>

          {item.description && (
            <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
              {item.description}
            </p>
          )}

          {Array.isArray(item.tags) && item.tags.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1">
              {item.tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setSearchQuery(tag)}
                  className="cursor-pointer rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 font-code text-[10px] text-zinc-600 transition-colors hover:border-zinc-400 hover:text-zinc-950 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Bottom CTA & Attribution Audit Footer */}
        <div className="mt-3.5 space-y-2.5 border-t border-zinc-100 pt-3 dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-2">
            {safeHref ? (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-600 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-red-500 dark:hover:text-white"
              >
                <span>Open Link</span>
                <span>↗</span>
              </a>
            ) : (
              <span className="inline-flex flex-1 items-center justify-center rounded-xl bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-400">
                Invalid URL
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleCopy(item)}
              className={`cursor-pointer rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                copiedId === item.id
                  ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
              }`}
            >
              {copiedId === item.id ? "Copied ✓" : "Copy Link"}
            </button>
          </div>

          {/* Attribution & Sherif Edit History */}
          <div className="space-y-1 text-[10.5px] text-zinc-500 dark:text-zinc-400">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span>
                Added by <strong className="font-semibold text-zinc-800 dark:text-zinc-200">{item.createdByName || "Team"}</strong>{" "}
                <span className="text-zinc-400">({formatRoleBadge(item.createdByRole)})</span>
                {" · "}
                <span className="font-code text-[10px]">{formatCairoDateStamp(item.createdAt || history[0]?.at)}</span>
              </span>
              {isSherif && (
                <button
                  type="button"
                  onClick={() => setExpandedHistoryId(isHistoryOpen ? null : item.id)}
                  className={`cursor-pointer rounded-full border px-2 py-0.5 font-code text-[9.5px] font-bold transition-colors ${
                    isHistoryOpen
                      ? "border-red-600 bg-red-600 text-white"
                      : "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300"
                  }`}
                >
                  History ({Math.max(1, history.length)})
                </button>
              )}
            </div>
            {wasEdited && (
              <p className="text-[10.5px] text-amber-800 dark:text-amber-300">
                Last edited by <strong className="font-semibold">{item.updatedByName || "Team"}</strong>
                {" · "}
                <span className="font-code text-[10px]">{formatCairoDateStamp(item.updatedAt || history[history.length - 1]?.at)}</span>
              </p>
            )}
          </div>

          {/* Expandable Sherif Audit Trail */}
          {isSherif && isHistoryOpen && (
            <div className="mt-2 space-y-1.5 rounded-xl border border-amber-200/80 bg-amber-50/50 p-2.5 dark:border-amber-500/30 dark:bg-amber-950/20">
              <p className="font-code text-[9.5px] font-bold uppercase tracking-wider text-amber-900 dark:text-amber-300">
                Sherif Audit Trail ({history.length || 1})
              </p>
              <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                {[...history].reverse().map((h, idx) => (
                  <div
                    key={`${item.id}_hist_${idx}`}
                    className="rounded-lg border border-amber-200/60 bg-white/90 px-2.5 py-1.5 text-[10.5px] dark:border-zinc-800 dark:bg-zinc-900/80"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="font-semibold text-zinc-900 dark:text-white">
                        {h.action === "created" ? "➕" : "✏️"} {h.byName}{" "}
                        <span className="font-normal text-zinc-400">({formatRoleBadge(h.byRole)})</span>
                      </span>
                      <span className="font-code text-[9.5px] text-zinc-400">
                        {formatCairoDateStamp(h.at)}
                      </span>
                    </div>
                    {h.summary && (
                      <p className="mt-0.5 text-[10.5px] text-zinc-600 dark:text-zinc-300">{h.summary}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Hero Header + Instant Typo-Tolerant Smart Search */}
      <div className="ui-card p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold tracking-tight text-zinc-950 dark:text-white">
                🗂️ Client Data Vault — {project.name}
              </h3>
              <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-code text-[10.5px] font-bold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                {items.length} link{items.length === 1 ? "" : "s"}
              </span>
            </div>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Organized by Platform → Category Tab → Month. Everyone on the team can read, add, and update links with full attribution.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenGlobalSearch && (
              <button
                type="button"
                onClick={onOpenGlobalSearch}
                className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
              >
                🔍 Search All Projects
              </button>
            )}
            {isSherif && (
              <button
                type="button"
                onClick={() => setShowSherifAudit((s) => !s)}
                className={`cursor-pointer rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                  showSherifAudit
                    ? "border-amber-600 bg-amber-600 text-white"
                    : "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300"
                }`}
              >
                🛡️ Recent Vault Activity (Sherif Audit)
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCanvaInitialError(null);
                setCanvaModalOpen(true);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-cyan-200 bg-cyan-50 px-3.5 py-2 text-xs font-semibold text-cyan-800 shadow-xs transition-colors hover:bg-cyan-100 dark:border-cyan-500/30 dark:bg-cyan-500/15 dark:text-cyan-200 dark:hover:bg-cyan-500/25"
            >
              <span>🎨</span>
              <span>Import from Canva</span>
            </button>
            <button
              type="button"
              onClick={openAddModal}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700"
            >
              <span>+ Add Link / Data</span>
            </button>
          </div>
        </div>

        {/* Hero Smart Search Input */}
        <div className="relative mt-4">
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
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder='Smart Search (EN / Arabic / typo-tolerant): e.g. "strategy silk meadow nov", "canva mood boards", "كالندر نوفمبر", "drive"...'
            aria-label="Smart search project vault"
            className="w-full rounded-xl border border-zinc-200 bg-zinc-50/80 py-2.5 pl-10 pr-24 text-xs font-medium text-zinc-900 transition-all focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer rounded-lg bg-zinc-200/80 px-2 py-0.5 text-[10.5px] font-semibold text-zinc-700 hover:bg-zinc-300"
            >
              Clear
            </button>
          )}
        </div>

        {/* Consolidated Single Compact Filter Bar (Category Pills + Platform & Month Selects + Reset) */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
          <div className="flex flex-1 flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                categoryFilter === "all"
                  ? "border-red-600 bg-red-600 text-white"
                  : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
              }`}
            >
              All ({items.length})
            </button>
            {categoryTabs.map((tab) => {
              const active = categoryFilter === tab.slug;
              return (
                <button
                  key={tab.slug}
                  type="button"
                  onClick={() => setCategoryFilter(active ? "all" : tab.slug)}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    active
                      ? "border-red-600 bg-red-600 text-white"
                      : tab.count > 0
                        ? "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                        : "border-zinc-100 bg-zinc-50/60 text-zinc-400 hover:text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/40"
                  }`}
                >
                  <span>{tab.icon}</span>
                  <span>{tab.label}</span>
                  {tab.count > 0 && <span className="font-code text-[10px] opacity-85">({tab.count})</span>}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value as VaultPlatform | "all")}
              aria-label="Filter by platform"
              className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
            >
              <option value="all">All Platforms ({items.length})</option>
              {VAULT_PLATFORMS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.icon} {p.label} ({platformCounts.get(p.id) ?? 0})
                </option>
              ))}
            </select>

            {availableMonths.length > 0 && (
              <select
                value={monthFilter}
                onChange={(e) => setMonthFilter(e.target.value)}
                aria-label="Filter by month"
                className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
              >
                <option value="all">All Months</option>
                {availableMonths.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.key === "evergreen" ? "📌" : "📅"} {m.label} ({m.count})
                  </option>
                ))}
              </select>
            )}

            {(searchQuery || platformFilter !== "all" || categoryFilter !== "all" || monthFilter !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setPlatformFilter("all");
                  setCategoryFilter("all");
                  setMonthFilter("all");
                }}
                className="cursor-pointer rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Sherif-Only Chronological Audit Activity Panel */}
      {isSherif && showSherifAudit && (
        <div className="rounded-2xl border border-amber-300/90 bg-amber-50/70 p-4 dark:border-amber-500/30 dark:bg-amber-950/20">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-amber-950 dark:text-amber-200">
                🛡️ Recent Vault Activity — Sherif Audit Log ({sherifAuditLog.length})
              </h4>
              <p className="mt-0.5 text-[11px] text-amber-900/80 dark:text-amber-300/80">
                Complete chronological record of who added and edited every client data link in {project.name}.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSherifAudit(false)}
              className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
            >
              Hide
            </button>
          </div>
          {sherifAuditLog.length === 0 ? (
            <p className="mt-3 text-xs text-amber-900/70">No vault activity logged yet.</p>
          ) : (
            <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto pr-1">
              {sherifAuditLog.map((row) => (
                <div
                  key={row.key}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-amber-200/80 bg-white px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900"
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
                      <strong className="text-zinc-900 dark:text-white">{row.entry.byName}</strong>
                      <span className="text-[10.5px] text-zinc-400">
                        ({formatRoleBadge(row.entry.byRole)})
                      </span>
                      <span className="text-zinc-400">→</span>
                      <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.itemTitle}</span>
                      <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                        {row.categoryLabel}
                      </span>
                    </div>
                    {row.entry.summary && (
                      <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">{row.entry.summary}</p>
                    )}
                  </div>
                  <span className="shrink-0 font-code text-[10px] text-zinc-400">
                    {formatCairoDateStamp(row.entry.at)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Vault Content */}
      {loading ? (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-44 rounded-2xl mft-skeleton" />
          ))}
        </div>
      ) : searchResults.length === 0 ? (
        <div className="ui-card flex flex-col items-center justify-center p-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-100 text-2xl dark:bg-zinc-800">
            🗂️
          </div>
          <h4 className="mt-3 text-sm font-bold text-zinc-900 dark:text-white">
            {items.length === 0
              ? `No Client Data links yet for ${project.name}`
              : "No links match your search or filters"}
          </h4>
          <p className="mt-1 max-w-md text-xs text-zinc-500">
            {items.length === 0
              ? "Add Canva boards, Google Drive folders, Strategy decks, Calendars, References, or Mood Boards organized by month so the whole team finds them in seconds."
              : "Try clearing one of the Platform, Tab, or Month filters, or adjust your search keywords."}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {(searchQuery || platformFilter !== "all" || categoryFilter !== "all" || monthFilter !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setPlatformFilter("all");
                  setCategoryFilter("all");
                  setMonthFilter("all");
                }}
                className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
              >
                Reset Filters
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCanvaInitialError(null);
                setCanvaModalOpen(true);
              }}
              className="cursor-pointer rounded-xl border border-cyan-200 bg-cyan-50 px-3.5 py-2 text-xs font-semibold text-cyan-800 hover:bg-cyan-100 dark:border-cyan-500/30 dark:bg-cyan-500/15 dark:text-cyan-200"
            >
              🎨 Import from Canva
            </button>
            <button
              type="button"
              onClick={openAddModal}
              className="cursor-pointer rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700"
            >
              + Add First Link
            </button>
          </div>
        </div>
      ) : searchQuery.trim() ? (
        /* Relevance-ranked search results */
        <div className="space-y-3">
          <p className="font-code text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Smart Search Results ({searchResults.length})
          </p>
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3">
            {searchResults.map((res, idx) => renderVaultCard(res.item, idx))}
          </div>
        </div>
      ) : (
        /* Month-grouped clean sections */
        <div className="space-y-6">
          {groupedByMonth.map((group) => (
            <section key={group.monthKey} className="space-y-3">
              <div className="flex items-center gap-2 border-b border-zinc-200/80 pb-2 dark:border-zinc-800">
                <span className="text-sm font-bold text-zinc-900 dark:text-white">
                  {group.monthKey === "evergreen"
                    ? "📌 Evergreen / Always"
                    : `📅 ${group.monthLabel}`}
                </span>
                <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-code text-[10px] font-bold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {group.items.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3">
                {group.items.map((item) => renderVaultCard(item))}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Add / Edit Link Modal */}
      {modalOpen && (
        <ModalPortal onClose={() => !saving && setModalOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={editingItem ? "Edit Client Data Link" : "Add Client Data Link"}
            className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-zinc-950/55 p-4 backdrop-blur-xs animate-fade-in"
            onMouseDown={(ev) => {
              if (ev.target === ev.currentTarget && !saving) setModalOpen(false);
            }}
          >
            <div className="my-auto w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-5 shadow-2xl animate-scale-in dark:border-zinc-800 dark:bg-zinc-950">
            <div className="flex items-center justify-between gap-2 border-b border-zinc-100 pb-3 dark:border-zinc-800">
              <div>
                <h3 className="text-base font-bold text-zinc-950 dark:text-white">
                  {editingItem ? "Edit Client Data Link" : "Add Client Data Link"}
                </h3>
                <p className="text-[11px] text-zinc-500">
                  {project.name}
                  {project.clientName ? ` · ${project.clientName}` : ""}
                </p>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setModalOpen(false)}
                aria-label="Close modal"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900"
              >
                ✕
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-3.5">
              {/* URL with auto platform detection */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                  Link URL <span className="text-red-500">*</span>
                </label>
                <input
                  type="url"
                  required
                  value={formUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                  placeholder="https://www.canva.com/... or https://drive.google.com/..."
                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                />
                <p className="mt-1 text-[10.5px] text-zinc-400">
                  Auto-detects Canva, Google Drive/Docs/Sheets, Figma, Notion, Loom &amp; Social links.
                </p>
              </div>

              {/* Title */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                  Title <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Strategy Silk Meadow Nov"
                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                />
              </div>

              {/* Platform + Category Tab */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                    Platform
                  </label>
                  <select
                    value={formPlatform}
                    onChange={(e) => {
                      setFormPlatform(e.target.value as VaultPlatform);
                      setPlatformTouched(true);
                    }}
                    className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs font-medium text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                  >
                    {VAULT_PLATFORMS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.icon} {p.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                    Category Tab
                  </label>
                  <select
                    value={useCustomCategory ? "__custom__" : formCategory}
                    onChange={(e) => {
                      if (e.target.value === "__custom__") {
                        setUseCustomCategory(true);
                      } else {
                        setUseCustomCategory(false);
                        setFormCategory(e.target.value);
                      }
                    }}
                    className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs font-medium text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                  >
                    {VAULT_CATEGORY_PRESETS.map((c) => (
                      <option key={c.slug} value={c.slug}>
                        {c.icon} {c.label}
                      </option>
                    ))}
                    <option value="__custom__">+ Custom Tab…</option>
                  </select>
                </div>
              </div>

              {formPlatform === "other" && (
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                    Custom Platform Name (optional)
                  </label>
                  <input
                    type="text"
                    value={formPlatformLabel}
                    onChange={(e) => setFormPlatformLabel(e.target.value)}
                    placeholder="e.g. Dropbox, Frame.io, Miro"
                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                  />
                </div>
              )}

              {useCustomCategory && (
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                    Custom Category Tab Title <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={customCategoryLabel}
                    onChange={(e) => setCustomCategoryLabel(e.target.value)}
                    placeholder="e.g. Photoshoot Briefs, Paid Ads, Influencer Kit"
                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                  />
                </div>
              )}

              {/* Month + Evergreen toggle */}
              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-900/50">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                    Month
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      checked={isEvergreen}
                      onChange={(e) => setIsEvergreen(e.target.checked)}
                      className="h-3.5 w-3.5 accent-red-600"
                    />
                    <span>📌 Evergreen / No Month (Always-on Brand Kit)</span>
                  </label>
                </div>
                {!isEvergreen && (
                  <input
                    type="month"
                    value={formMonth}
                    onChange={(e) => setFormMonth(e.target.value)}
                    className="mt-2 w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                  />
                )}
              </div>

              {/* Description */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                  Description / Notes (optional)
                </label>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="What is inside this deck or folder? Any tips for the team..."
                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                />
              </div>

              {/* Tags */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                  Tags (comma-separated, optional)
                </label>
                <input
                  type="text"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="e.g. reels, ramadan, v2, approved"
                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                />
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModalOpen(false)}
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="cursor-pointer rounded-xl bg-red-600 px-5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700 disabled:opacity-50"
                >
                  {saving ? "Saving…" : editingItem ? "Save Changes" : "Add to Vault"}
                </button>
              </div>
            </form>
            </div>
          </div>
        </ModalPortal>
      )}
      {canvaModalOpen && (
        <CanvaImportModal
          project={project}
          callerRole={callerRole}
          existingItems={items}
          initialError={canvaInitialError}
          onClose={() => setCanvaModalOpen(false)}
        />
      )}
    </div>
  );
}
