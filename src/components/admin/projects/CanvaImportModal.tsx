"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getAuth } from "firebase/auth";
import { db } from "@/lib/firebase";
import type { AdminRole } from "@/lib/admin/nav";
import { resolveTaskActor } from "@/lib/admin/taskAttribution";
import { toast } from "@/lib/admin/feedback";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import type { Project } from "./types";
import {
  VAULT_CATEGORY_PRESETS,
  createProjectVaultItem,
  formatVaultMonthLabel,
  getCurrentCairoMonthKey,
  resolveVaultCategory,
  type ProjectVaultItem,
} from "@/lib/admin/projectVault";
import {
  extractCanvaDesignIdFromUrl,
  parseCanvaBulkInput,
  type CanvaDesignItem,
  type CanvaFolderItem,
} from "@/lib/admin/canvaMetadata";

interface Props {
  project: Project;
  callerRole?: AdminRole;
  existingItems: ProjectVaultItem[];
  initialError?: string | null;
  onClose: () => void;
}

interface CanvaStatusResponse {
  configured: boolean;
  connected: boolean;
  displayName?: string | null;
  canvaUserId?: string | null;
  redirectUri?: string;
  scopes?: string[];
  requiredEnv?: string[];
  sessionExpired?: boolean;
  error?: string;
  errorCode?: string;
}

interface CanvaSearchResponse {
  ok?: boolean;
  mode?: "designs" | "folders";
  folderId?: string;
  folders?: CanvaFolderItem[];
  designs?: CanvaDesignItem[];
  continuation?: string | null;
  displayName?: string | null;
  error?: string;
  code?: string;
}

interface BreadcrumbEntry {
  id: string;
  name: string;
}

interface DesignOverride {
  category: string;
  monthKey: string;
}

const QUICK_SEARCH_PILLS = [
  { label: "Calendar", query: "calendar" },
  { label: "Mood Board", query: "mood board" },
  { label: "Strategy", query: "strategy" },
  { label: "References", query: "references" },
  { label: "Brand Kit", query: "brand kit" },
] as const;

function buildSelectableMonths(extraMonthKeys: Iterable<string>): Array<{ key: string; label: string }> {
  const current = getCurrentCairoMonthKey();
  const [curYearStr, curMonthStr] = current.split("-");
  const baseYear = Number(curYearStr) || 2026;
  const baseMonthIdx = (Number(curMonthStr) || 1) - 1;

  const keySet = new Set<string>();
  for (let offset = 6; offset >= -14; offset--) {
    const d = new Date(Date.UTC(baseYear, baseMonthIdx + offset, 1));
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    keySet.add(`${y}-${m}`);
  }

  for (const mk of extraMonthKeys) {
    if (mk && mk !== "evergreen" && /^\d{4}-\d{2}$/.test(mk)) {
      keySet.add(mk);
    }
  }

  const sortedMonths = Array.from(keySet).sort((a, b) => b.localeCompare(a));
  return [
    { key: "evergreen", label: "Evergreen / Always" },
    ...sortedMonths.map((key) => ({
      key,
      label: formatVaultMonthLabel(key),
    })),
  ];
}

function formatUpdatedShort(ms: number | null): string | null {
  if (!ms || !Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date(ms));
  } catch {
    return null;
  }
}

function buildVaultReturnUrl(
  baseHref: string,
  projectId: string | undefined,
  overrideHostname?: string,
): URL {
  const url = new URL(baseHref);
  if (overrideHostname) {
    url.hostname = overrideHostname;
  }
  if (projectId) {
    url.searchParams.set("project", projectId);
  }
  if (
    url.pathname.startsWith("/admin/projects") ||
    url.pathname.startsWith("/admin/workspace")
  ) {
    url.searchParams.set("view", "vault");
  }
  url.searchParams.delete("canva");
  url.searchParams.delete("canva_error");
  return url;
}

export default function CanvaImportModal({
  project,
  callerRole = "ops_admin",
  existingItems,
  initialError = null,
  onClose,
}: Props) {
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusData, setStatusData] = useState<CanvaStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(initialError);
  const [loopbackSwitchUrl] = useState<string | null>(() => {
    if (typeof window === "undefined" || window.location.hostname !== "localhost") {
      return null;
    }
    return buildVaultReturnUrl(window.location.href, project.id, "127.0.0.1").toString();
  });

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [tab, setTab] = useState<"designs" | "folders" | "bulk">("designs");
  const [searchInput, setSearchInput] = useState(project.name || "");
  const [activeQuery, setActiveQuery] = useState(project.name || "");

  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbEntry[]>([
    { id: "root", name: "Projects" },
  ]);

  const [designs, setDesigns] = useState<CanvaDesignItem[]>([]);
  const [folders, setFolders] = useState<CanvaFolderItem[]>([]);
  const [continuation, setContinuation] = useState<string | null>(null);
  const [loadingResults, setLoadingResults] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [apiError, setApiError] = useState<{ code?: string; message: string } | null>(null);

  const [bulkInput, setBulkInput] = useState("");
  const [bulkFolderHint, setBulkFolderHint] = useState("");
  const [bulkDesigns, setBulkDesigns] = useState<CanvaDesignItem[]>([]);
  const [bulkParseSummary, setBulkParseSummary] = useState<{
    parsedCount: number;
    skippedCount: number;
    format: "json" | "lines" | "empty";
  } | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Record<string, DesignOverride>>({});
  const [importing, setImporting] = useState(false);

  // Build duplicate index by Canva Design ID AND normalized URL
  const existingCanvaKeys = useMemo(() => {
    const idSet = new Set<string>();
    const urlSet = new Set<string>();
    for (const item of existingItems) {
      if (item.url) {
        urlSet.add(item.url.trim().toLowerCase());
        const extracted = extractCanvaDesignIdFromUrl(item.url);
        if (extracted) idSet.add(extracted);
      }
    }
    return { idSet, urlSet };
  }, [existingItems]);

  const isAlreadyInVault = useCallback(
    (design: CanvaDesignItem): boolean => {
      if (existingCanvaKeys.idSet.has(design.id)) return true;
      if (existingCanvaKeys.urlSet.has(design.canonicalUrl.trim().toLowerCase())) {
        return true;
      }
      return false;
    },
    [existingCanvaKeys],
  );

  const getBearerToken = useCallback(async (): Promise<string | null> => {
    const user = getAuth().currentUser;
    if (!user) return null;
    return user.getIdToken();
  }, []);

  const fetchSearchOrFolder = useCallback(
    async (opts: {
      mode: "designs" | "folders";
      q?: string;
      folderId?: string;
      folderPath?: string;
      continuationCursor?: string | null;
      append?: boolean;
    }) => {
      const token = await getBearerToken();
      if (!token) {
        setApiError({
          code: "unauthorized",
          message: "Please sign in to MFT Admin first.",
        });
        return;
      }

      if (opts.append) {
        setLoadingMore(true);
      } else {
        setLoadingResults(true);
        setApiError(null);
      }

      try {
        const params = new URLSearchParams();
        params.set("mode", opts.mode);
        if (opts.mode === "designs" && opts.q?.trim()) {
          params.set("q", opts.q.trim());
        }
        if (opts.mode === "folders") {
          params.set("folderId", opts.folderId || "root");
        }
        if (opts.folderPath?.trim()) {
          params.set("folderPath", opts.folderPath.trim());
        }
        if (opts.continuationCursor) {
          params.set("continuation", opts.continuationCursor);
        }

        const res = await fetch(`/api/canva/search?${params.toString()}`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        const data = (await res.json()) as CanvaSearchResponse;

        if (!res.ok) {
          if (data.code === "not_connected" || data.code === "unauthorized") {
            setStatusData((prev) =>
              prev ? { ...prev, connected: false } : prev,
            );
          }
          setApiError({
            code: data.code,
            message: data.error || `Canva request failed (${res.status}).`,
          });
          if (!opts.append) {
            setDesigns([]);
            setFolders([]);
            setContinuation(null);
          }
          return;
        }

        const incomingDesigns = Array.isArray(data.designs) ? data.designs : [];
        const incomingFolders = Array.isArray(data.folders) ? data.folders : [];

        setDesigns((prev) =>
          opts.append ? [...prev, ...incomingDesigns] : incomingDesigns,
        );
        setFolders((prev) =>
          opts.append ? [...prev, ...incomingFolders] : incomingFolders,
        );
        setContinuation(data.continuation ?? null);

        if (data.displayName) {
          setStatusData((prev) =>
            prev ? { ...prev, displayName: data.displayName } : prev,
          );
        }
      } catch (err) {
        setApiError({
          code: "canva_api_error",
          message:
            err instanceof Error
              ? err.message
              : "Network error while contacting Canva.",
        });
      } finally {
        setLoadingResults(false);
        setLoadingMore(false);
      }
    },
    [getBearerToken],
  );

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const token = await getBearerToken();
      if (!token) {
        setStatusError("Please sign in to connect Canva.");
        setStatusData(null);
        return;
      }

      const res = await fetch("/api/canva/status", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = (await res.json()) as CanvaStatusResponse;
      if (!res.ok) {
        setStatusError(data.error || "Could not check Canva connection status.");
        setStatusData(null);
        return;
      }

      setStatusData(data);
      if (data.error) {
        setStatusError(data.error);
      }

      if (data.configured && data.connected) {
        await fetchSearchOrFolder({
          mode: "designs",
          q: project.name || "",
        });
      }
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to load Canva status.",
      );
    } finally {
      setStatusLoading(false);
    }
  }, [fetchSearchOrFolder, getBearerToken, project.name]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleConnectCanva = async () => {
    setConnecting(true);
    setStatusError(null);
    try {
      const token = await getBearerToken();
      if (!token) {
        setStatusError("Please sign in first.");
        return;
      }

      const returnUrl = buildVaultReturnUrl(window.location.href, project.id);
      const currentRelativeUrl = `${returnUrl.pathname}${returnUrl.search}`;
      const res = await fetch("/api/canva/connect", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ returnTo: currentRelativeUrl }),
      });

      const data = (await res.json()) as { authorizeUrl?: string; error?: string };
      if (!res.ok || !data.authorizeUrl) {
        setStatusError(data.error || "Could not start Canva authorization.");
        return;
      }

      window.location.assign(data.authorizeUrl);
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to initiate Canva OAuth.",
      );
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnectCanva = async () => {
    setDisconnecting(true);
    try {
      const token = await getBearerToken();
      if (!token) return;
      await fetch("/api/canva/disconnect", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      setStatusData((prev) =>
        prev ? { ...prev, connected: false, displayName: null } : prev,
      );
      setDesigns([]);
      setFolders([]);
      setSelectedIds(new Set());
      setContinuation(null);
      setApiError(null);
      toast.success("Canva account disconnected");
    } catch {
      toast.error("Failed to disconnect Canva account");
    } finally {
      setDisconnecting(false);
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setTab("designs");
    setActiveQuery(searchInput);
    void fetchSearchOrFolder({ mode: "designs", q: searchInput });
  };

  const handleQuickPill = (pillQuery: string) => {
    const combined =
      project.name && !pillQuery.toLowerCase().includes(project.name.toLowerCase())
        ? `${project.name} ${pillQuery}`
        : pillQuery;
    setSearchInput(combined);
    setActiveQuery(combined);
    setTab("designs");
    void fetchSearchOrFolder({ mode: "designs", q: combined });
  };

  const handleOpenFoldersTab = () => {
    setTab("folders");
    const rootCrumb = [{ id: "root", name: "Projects" }];
    setBreadcrumbs(rootCrumb);
    void fetchSearchOrFolder({
      mode: "folders",
      folderId: "root",
      folderPath: "Projects",
    });
  };

  const handleOpenFolder = (folder: CanvaFolderItem) => {
    const nextCrumbs = [...breadcrumbs, { id: folder.id, name: folder.name }];
    setBreadcrumbs(nextCrumbs);
    void fetchSearchOrFolder({
      mode: "folders",
      folderId: folder.id,
      folderPath: nextCrumbs.map((b) => b.name).join(" / "),
    });
  };

  const handleBreadcrumbClick = (index: number) => {
    const target = breadcrumbs[index];
    if (!target) return;
    const nextCrumbs = breadcrumbs.slice(0, index + 1);
    setBreadcrumbs(nextCrumbs);
    void fetchSearchOrFolder({
      mode: "folders",
      folderId: target.id,
      folderPath: nextCrumbs.map((b) => b.name).join(" / "),
    });
  };

  const handleLoadMore = () => {
    if (!continuation || loadingMore || tab === "bulk") return;
    const activeFolder = breadcrumbs[breadcrumbs.length - 1];
    void fetchSearchOrFolder({
      mode: tab,
      q: tab === "designs" ? activeQuery : undefined,
      folderId: tab === "folders" ? activeFolder?.id || "root" : undefined,
      folderPath:
        tab === "folders"
          ? breadcrumbs.map((b) => b.name).join(" / ")
          : undefined,
      continuationCursor: continuation,
      append: true,
    });
  };

  const handleParseBulkInput = () => {
    const res = parseCanvaBulkInput(bulkInput, {
      folderHint: bulkFolderHint.trim() || undefined,
    });
    setBulkDesigns(res.items);
    setBulkParseSummary({
      parsedCount: res.items.length,
      skippedCount: res.skippedCount,
      format: res.format,
    });
    const newIds = res.items.filter((d) => !isAlreadyInVault(d)).map((d) => d.id);
    setSelectedIds(new Set(newIds));
    if (res.items.length === 0) {
      toast.warning("No valid Canva URLs or design items found in your paste.");
    }
  };

  const getDesignMetadata = (design: CanvaDesignItem): DesignOverride => {
    return (
      overrides[design.id] ?? {
        category: design.suggested.category,
        monthKey: design.suggested.monthKey,
      }
    );
  };

  const updateDesignOverride = (
    design: CanvaDesignItem,
    patch: Partial<DesignOverride>,
  ) => {
    const current = getDesignMetadata(design);
    setOverrides((prev) => ({
      ...prev,
      [design.id]: {
        category: patch.category ?? current.category,
        monthKey: patch.monthKey ?? current.monthKey,
      },
    }));
  };

  const toggleSelectDesign = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const displayedDesigns = useMemo(
    () =>
      tab === "bulk"
        ? bulkDesigns
        : statusData?.connected
          ? designs
          : [],
    [tab, bulkDesigns, statusData?.connected, designs],
  );

  const selectableDesigns = useMemo(
    () => displayedDesigns.filter((d) => !isAlreadyInVault(d)),
    [displayedDesigns, isAlreadyInVault],
  );

  const monthOptions = useMemo(() => {
    const extraKeys = displayedDesigns.map(
      (d) => overrides[d.id]?.monthKey ?? d.suggested.monthKey,
    );
    return buildSelectableMonths(extraKeys);
  }, [displayedDesigns, overrides]);

  const handleSelectAllNew = () => {
    setSelectedIds(new Set(selectableDesigns.map((d) => d.id)));
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleImportSelected = async () => {
    const chosen = displayedDesigns.filter((d) => selectedIds.has(d.id));
    if (chosen.length === 0) {
      toast.warning("Select at least one Canva design to add.");
      return;
    }

    const user = getAuth().currentUser;
    if (!user) {
      toast.error("Please sign in to save items to Client Data Vault.");
      return;
    }

    const actor = resolveTaskActor(user, callerRole);
    const vaultActor = {
      uid: user.uid,
      email: (user.email || actor.email || "").trim().toLowerCase(),
      name: actor.name,
      role: callerRole,
    };
    const folderLabel =
      tab === "folders"
        ? breadcrumbs.map((b) => b.name).join(" / ")
        : tab === "bulk" && bulkFolderHint.trim()
          ? bulkFolderHint.trim()
          : null;

    setImporting(true);
    let savedCount = 0;
    try {
      for (const design of chosen) {
        const meta = getDesignMetadata(design);
        const resolvedCat = resolveVaultCategory(meta.category);
        const mergedTags = Array.from(
          new Set(["canva", resolvedCat.category, ...(design.tags ?? [])]),
        );
        await createProjectVaultItem(
          db,
          {
            projectId: project.id,
            projectName: project.name,
            clientName: project.clientName ?? null,
            platform: "canva",
            category: resolvedCat.category,
            categoryLabel: resolvedCat.categoryLabel,
            monthKey: meta.monthKey || getCurrentCairoMonthKey(),
            title: design.title,
            url: design.canonicalUrl,
            description:
              design.description ||
              (folderLabel
                ? `Imported from Canva (${folderLabel})`
                : "Imported from Canva"),
            tags: mergedTags,
          },
          vaultActor,
        );
        savedCount += 1;
      }

      toast.success(
        `Added ${savedCount} Canva design${savedCount === 1 ? "" : "s"} to Project Vault`,
        { description: project.name },
      );
      onClose();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : `Saved ${savedCount} of ${chosen.length} Canva designs before an error occurred.`,
      );
    } finally {
      setImporting(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    if (!statusData?.redirectUri) return;
    try {
      await navigator.clipboard.writeText(statusData.redirectUri);
      toast.success("Redirect URI copied to clipboard");
    } catch {
      toast.error("Could not copy Redirect URI");
    }
  };

  const selectedCount = useMemo(
    () => displayedDesigns.filter((d) => selectedIds.has(d.id)).length,
    [displayedDesigns, selectedIds],
  );

  return (
    <ModalPortal onClose={importing ? undefined : onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Import from Canva — ${project.name}`}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !importing) onClose();
        }}
        className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-3 backdrop-blur-xs sm:p-5"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-950"
        >
          {/* Modal Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 bg-zinc-50/70 px-5 py-4 dark:border-zinc-800 dark:bg-zinc-900/60">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-500 to-violet-600 text-lg text-white shadow-xs">
                🎨
              </div>
              <div>
                <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                  Import from Canva — {project.name}
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Browse &amp; search Canva designs directly into Client Data Vault with permanent canonical links
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {statusData?.connected && (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs dark:border-emerald-500/30 dark:bg-emerald-500/10">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  <span className="font-semibold text-emerald-800 dark:text-emerald-200">
                    {statusData.displayName || "Canva Connected"}
                  </span>
                  <button
                    type="button"
                    onClick={handleDisconnectCanva}
                    disabled={disconnecting || importing}
                    className="ml-1 cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-zinc-600 transition-colors hover:bg-white hover:text-red-600 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    {disconnecting ? "Disconnecting…" : "Disconnect"}
                  </button>
                </div>
              )}
              <button
                type="button"
                disabled={importing}
                onClick={onClose}
                className="cursor-pointer rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-50 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                aria-label="Close Canva import modal"
              >
                ✕
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {loopbackSwitchUrl && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
                <p className="min-w-0 flex-1 leading-relaxed">
                  <strong>Local Dev Notice:</strong> Canva requires{" "}
                  <code>127.0.0.1</code> instead of <code>localhost</code> for OAuth cookies and callback redirects.
                </p>
                <a
                  href={loopbackSwitchUrl}
                  className="shrink-0 rounded-lg border border-amber-400 bg-white px-2.5 py-1 text-[11px] font-bold text-amber-900 shadow-2xs transition-colors hover:bg-amber-100 dark:border-amber-500/40 dark:bg-zinc-900 dark:text-amber-200"
                >
                  Open on 127.0.0.1 →
                </a>
              </div>
            )}

            {statusError && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                <p className="font-semibold">Canva Notice</p>
                <p className="mt-0.5">{statusError}</p>
              </div>
            )}

            {/* Shared 3-Tab Switcher (Bulk Paste / JSON is ALWAYS available even without Canva API keys) */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 pb-3 dark:border-zinc-800">
              <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-900">
                <button
                  type="button"
                  onClick={() => {
                    setTab("designs");
                    if (statusData?.configured && statusData?.connected) {
                      void fetchSearchOrFolder({ mode: "designs", q: activeQuery });
                    }
                  }}
                  className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    tab === "designs"
                      ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  }`}
                >
                  🔍 Search Designs
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (statusData?.configured && statusData?.connected) {
                      handleOpenFoldersTab();
                    } else {
                      setTab("folders");
                    }
                  }}
                  className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    tab === "folders"
                      ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  }`}
                >
                  📁 Browse Folders
                </button>
                <button
                  type="button"
                  onClick={() => setTab("bulk")}
                  className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    tab === "bulk"
                      ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  }`}
                >
                  📋 Bulk Paste / JSON
                </button>
              </div>

              {displayedDesigns.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={handleSelectAllNew}
                    disabled={selectableDesigns.length === 0}
                    className="cursor-pointer font-semibold text-cyan-700 hover:underline disabled:cursor-default disabled:opacity-40 dark:text-cyan-300"
                  >
                    Select All New ({selectableDesigns.length})
                  </button>
                  {selectedCount > 0 && (
                    <>
                      <span className="text-zinc-300 dark:text-zinc-700">·</span>
                      <button
                        type="button"
                        onClick={handleClearSelection}
                        className="cursor-pointer font-semibold text-zinc-500 hover:underline"
                      >
                        Clear
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {tab === "bulk" ? (
              <div className="space-y-3 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-bold text-zinc-900 dark:text-white">
                      Bulk Paste Canva Links or JSON Array
                    </h4>
                    <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                      Paste links exported from Canva MCP or browser tabs — works anytime even if API access isn&apos;t active yet.
                    </p>
                  </div>
                  {bulkParseSummary && (
                    <span className="rounded-full bg-cyan-100 px-2.5 py-0.5 text-[11px] font-bold text-cyan-900 dark:bg-cyan-500/20 dark:text-cyan-200">
                      Parsed {bulkParseSummary.parsedCount} design{bulkParseSummary.parsedCount === 1 ? "" : "s"}
                      {bulkParseSummary.skippedCount > 0
                        ? ` (${bulkParseSummary.skippedCount} skipped/duplicate)`
                        : ""}
                    </span>
                  )}
                </div>

                <input
                  type="text"
                  value={bulkFolderHint}
                  onChange={(e) => setBulkFolderHint(e.target.value)}
                  placeholder="Optional folder / month hint (e.g. November Content, Brand Kit)"
                  className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs text-zinc-900 focus:border-cyan-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                />

                <textarea
                  rows={5}
                  value={bulkInput}
                  onChange={(e) => setBulkInput(e.target.value)}
                  placeholder={`Paste line-by-line links or a JSON array (use the full link Canva gives you — keep its share token):\nNov Calendar | https://www.canva.com/d/AbCdEf12345\nhttps://www.canva.com/design/DAG123456/tokenABC/edit — Strategy Deck\n[{"title":"Brand Kit","url":"https://www.canva.com/d/AbCdEf12345","category":"brand-kit"}]`}
                  className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 font-mono text-[11px] leading-relaxed text-zinc-900 focus:border-cyan-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-zinc-500">
                    Supports <code>Title | url</code>, <code>url — Title</code>, markdown links, plain URLs, or JSON arrays.
                  </p>
                  <div className="flex items-center gap-2">
                    {(bulkInput || bulkDesigns.length > 0) && (
                      <button
                        type="button"
                        onClick={() => {
                          setBulkInput("");
                          setBulkFolderHint("");
                          setBulkDesigns([]);
                          setBulkParseSummary(null);
                        }}
                        className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleParseBulkInput}
                      disabled={!bulkInput.trim()}
                      className="cursor-pointer rounded-xl bg-zinc-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-white dark:text-zinc-900"
                    >
                      Parse Links
                    </button>
                  </div>
                </div>
              </div>
            ) : statusLoading ? (
              <div className="flex flex-col items-center justify-center py-14 text-center">
                <div className="h-7 w-7 animate-spin rounded-full border-2 border-cyan-600 border-t-transparent" />
                <p className="mt-3 text-xs font-medium text-zinc-500">
                  Checking Canva Connect status…
                </p>
              </div>
            ) : !statusData?.configured ? (
              <div className="space-y-4 rounded-2xl border border-zinc-200 bg-zinc-50/80 p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900 dark:bg-amber-500/20 dark:text-amber-200">
                    ⚙️ Server Setup Required
                  </span>
                  <h4 className="mt-2 text-sm font-bold text-zinc-900 dark:text-white">
                    Configure Canva Connect API Credentials
                  </h4>
                  <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
                    Add your Canva integration credentials in{" "}
                    <code className="rounded bg-zinc-200/80 px-1 py-0.5 text-[11px] dark:bg-zinc-800">
                      .env.local
                    </code>{" "}
                    (or deployment secrets) so account managers can connect with 1 click:
                  </p>
                </div>

                <div className="space-y-2 rounded-xl border border-zinc-200 bg-white p-3.5 text-xs dark:border-zinc-700 dark:bg-zinc-950">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                      CANVA_CLIENT_ID
                    </span>
                    <span className="text-zinc-500">
                      e.g. <code>OC-AaI22_RiTucH</code>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                      CANVA_CLIENT_SECRET
                    </span>
                    <span className="text-zinc-500">
                      Generated client secret from Canva Developer Portal
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-zinc-700 dark:text-zinc-300">
                      Required Scopes
                    </span>
                    <span className="font-mono text-[11px] text-cyan-700 dark:text-cyan-300">
                      design:meta:read folder:read profile:read
                    </span>
                  </div>
                </div>

                {statusData?.redirectUri && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
                      Authorized Redirect URL (add this in Canva Portal)
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 overflow-x-auto rounded-xl border border-zinc-200 bg-white px-3 py-2 font-mono text-xs text-zinc-800 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200">
                        {statusData.redirectUri}
                      </code>
                      <button
                        type="button"
                        onClick={handleCopyRedirectUri}
                        className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                      >
                        Copy URI
                      </button>
                    </div>
                  </div>
                )}

                <div className="rounded-xl border border-cyan-200 bg-cyan-50/70 p-3 text-xs text-cyan-950 dark:border-cyan-500/30 dark:bg-cyan-500/10 dark:text-cyan-100">
                  <strong>Note on API Activation:</strong> Ensure your app has active API access credits enabled on{" "}
                  <strong>A P SCH</strong> (Canva Developer Portal) before authorizing accounts.
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setTab("bulk")}
                    className="cursor-pointer rounded-xl border border-cyan-200 bg-cyan-50 px-3.5 py-2 text-xs font-semibold text-cyan-800 hover:bg-cyan-100 dark:border-cyan-500/30 dark:bg-cyan-500/15 dark:text-cyan-200"
                  >
                    📋 Use Bulk Paste / JSON Instead →
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadStatus()}
                    className="cursor-pointer rounded-xl bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900"
                  >
                    Re-check Configuration
                  </button>
                </div>
              </div>
            ) : !statusData.connected ? (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-300 bg-zinc-50/60 px-6 py-12 text-center dark:border-zinc-700 dark:bg-zinc-900/40">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-cyan-500 to-violet-600 text-2xl text-white shadow-sm">
                  🎨
                </div>
                <h4 className="mt-4 text-sm font-bold text-zinc-900 dark:text-white">
                  Connect Your Canva Account
                </h4>
                <p className="mt-1.5 max-w-md text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  Sign in once via Canva OAuth 2.0 (PKCE) to browse folders, search client designs, auto-detect Calendar / Strategy / Mood Board tabs, and save permanent Canva links into this project&apos;s Vault.
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleConnectCanva}
                    disabled={connecting}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-600 to-violet-600 px-5 py-2.5 text-xs font-bold text-white shadow-sm transition-opacity hover:opacity-95 disabled:opacity-60"
                  >
                    {connecting ? "Redirecting to Canva…" : "Connect Canva Account"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("bulk")}
                    className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                  >
                    📋 Bulk Paste / JSON
                  </button>
                </div>
                {statusData.redirectUri && (
                  <p className="mt-3 text-[11px] text-zinc-400">
                    Callback URI: <code>{statusData.redirectUri}</code>
                  </p>
                )}
              </div>
            ) : (
              <>
                {/* Search Input + Quick Pills OR Folder Breadcrumbs */}
                {tab === "designs" ? (
                  <div className="space-y-2.5">
                    <form onSubmit={handleSearchSubmit} className="flex gap-2">
                      <input
                        type="text"
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                        placeholder={`Search Canva designs (e.g. ${project.name}, Calendar, Brand Kit)…`}
                        className="flex-1 rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-xs text-zinc-900 focus:border-cyan-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                      />
                      <button
                        type="submit"
                        disabled={loadingResults}
                        className="cursor-pointer rounded-xl bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-white dark:text-zinc-900"
                      >
                        {loadingResults ? "Searching…" : "Search"}
                      </button>
                    </form>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-semibold text-zinc-400">
                        Quick filters:
                      </span>
                      {QUICK_SEARCH_PILLS.map((pill) => (
                        <button
                          key={pill.label}
                          type="button"
                          onClick={() => handleQuickPill(pill.query)}
                          className="cursor-pointer rounded-full border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-cyan-300 hover:bg-cyan-50 hover:text-cyan-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-cyan-500/40 dark:hover:bg-cyan-500/15"
                        >
                          {pill.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          setSearchInput("");
                          setActiveQuery("");
                          void fetchSearchOrFolder({ mode: "designs", q: "" });
                        }}
                        className="cursor-pointer rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      >
                        All Recent
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                    {breadcrumbs.map((crumb, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return (
                        <div key={`${crumb.id}-${idx}`} className="flex items-center gap-1.5">
                          {idx > 0 && <span className="text-zinc-400">/</span>}
                          <button
                            type="button"
                            disabled={isLast}
                            onClick={() => handleBreadcrumbClick(idx)}
                            className={`rounded-md px-1.5 py-0.5 font-semibold ${
                              isLast
                                ? "text-zinc-900 dark:text-white"
                                : "cursor-pointer text-cyan-700 hover:bg-cyan-50 dark:text-cyan-300 dark:hover:bg-cyan-500/15"
                            }`}
                          >
                            {crumb.name}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Inline API Error Banner (e.g. A P SCH inactive / insufficient credits) */}
                {apiError && (
                  <div className="rounded-xl border border-red-300 bg-red-50 p-3.5 text-xs text-red-900 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="font-bold">
                          {apiError.code === "api_inactive_or_credits"
                            ? "Canva API Access Inactive or Lacks Credits"
                            : "Canva API Notice"}
                        </p>
                        <p className="mt-0.5 leading-relaxed">{apiError.message}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {apiError.code === "api_inactive_or_credits" && (
                          <button
                            type="button"
                            onClick={() => setTab("bulk")}
                            className="cursor-pointer rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900"
                          >
                            Use Bulk Paste / JSON →
                          </button>
                        )}
                        {apiError.code === "unauthorized" && (
                          <button
                            type="button"
                            onClick={handleConnectCanva}
                            className="cursor-pointer rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-red-700"
                          >
                            Reconnect Canva
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* Folders Grid (Browse mode) */}
                {tab === "folders" && folders.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-bold uppercase tracking-wide text-zinc-400">
                      Folders ({folders.length})
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {folders.map((folder) => (
                        <button
                          key={folder.id}
                          type="button"
                          onClick={() => handleOpenFolder(folder)}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-left transition-colors hover:border-cyan-400 hover:bg-cyan-50/40 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-cyan-500/40"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="text-lg">📁</span>
                            <span className="truncate text-xs font-semibold text-zinc-900 dark:text-white">
                              {folder.name}
                            </span>
                          </div>
                          <span className="text-[11px] font-semibold text-zinc-400">
                            Open →
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Designs List */}
                {loadingResults ? (
                  <div className="flex flex-col items-center justify-center py-12">
                    <div className="h-6 w-6 animate-spin rounded-full border-2 border-cyan-600 border-t-transparent" />
                    <p className="mt-2 text-xs text-zinc-500">
                      Loading Canva designs…
                    </p>
                  </div>
                ) : designs.length === 0 && folders.length === 0 && !apiError ? (
                  <div className="rounded-2xl border border-dashed border-zinc-200 px-4 py-10 text-center dark:border-zinc-800">
                    <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                      No Canva designs found
                      {tab === "designs" && activeQuery
                        ? ` matching "${activeQuery}"`
                        : " in this folder"}.
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      Try another keyword, click a quick filter pill, or browse your Canva folders.
                    </p>
                  </div>
                ) : null}

                {continuation && (
                  <div className="flex justify-center pt-1">
                    <button
                      type="button"
                      onClick={handleLoadMore}
                      disabled={loadingMore}
                      className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                    >
                      {loadingMore ? "Loading more…" : "Load More"}
                    </button>
                  </div>
                )}
              </>
            )}

            {/* Shared Selectable Preview List (used by Search, Folders, AND Bulk Paste / JSON) */}
            {(tab === "bulk" || (statusData?.connected && !loadingResults)) &&
              displayedDesigns.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-zinc-400">
                    Designs ({displayedDesigns.length})
                  </p>
                  <div className="space-y-2">
                    {displayedDesigns.map((design) => {
                      const alreadyAdded = isAlreadyInVault(design);
                      const checked = selectedIds.has(design.id);
                      const meta = getDesignMetadata(design);
                      const updatedStr = formatUpdatedShort(design.updatedAtMs);

                      return (
                        <div
                          key={design.id}
                          className={`rounded-xl border p-3 transition-colors ${
                            checked
                              ? "border-cyan-400 bg-cyan-50/40 dark:border-cyan-500/50 dark:bg-cyan-500/10"
                              : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                          }`}
                        >
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 flex-1 items-start gap-3">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSelectDesign(design.id)}
                                aria-label={`Select ${design.title}`}
                                className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded accent-cyan-600"
                              />

                              <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-zinc-200 bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800">
                                {design.thumbnailUrl ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img
                                    src={design.thumbnailUrl}
                                    alt=""
                                    className="h-full w-full object-cover"
                                  />
                                ) : (
                                  <span className="text-lg">🎨</span>
                                )}
                              </div>

                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="truncate text-xs font-bold text-zinc-900 dark:text-white">
                                    {design.title}
                                  </p>
                                  {alreadyAdded && (
                                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200">
                                      Already in Vault ✓
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                                  {design.pageCount ? (
                                    <span>
                                      {design.pageCount} page{design.pageCount === 1 ? "" : "s"}
                                    </span>
                                  ) : null}
                                  {updatedStr && tab !== "bulk" ? (
                                    <span>Updated {updatedStr}</span>
                                  ) : null}
                                  <a
                                    href={design.editUrl || design.viewUrl || design.canonicalUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(e) => e.stopPropagation()}
                                    className="font-semibold text-cyan-700 hover:underline dark:text-cyan-300"
                                  >
                                    Open ↗
                                  </a>
                                </div>
                              </div>
                            </div>

                            {/* Editable Category & Month Pickers */}
                            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                              <select
                                aria-label={`Category for ${design.title}`}
                                value={meta.category}
                                onChange={(e) =>
                                  updateDesignOverride(design, {
                                    category: e.target.value,
                                  })
                                }
                                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-cyan-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                              >
                                {VAULT_CATEGORY_PRESETS.map((preset) => (
                                  <option key={preset.slug} value={preset.slug}>
                                    {preset.icon} {preset.label}
                                  </option>
                                ))}
                              </select>

                              <select
                                aria-label={`Month for ${design.title}`}
                                value={meta.monthKey}
                                onChange={(e) =>
                                  updateDesignOverride(design, {
                                    monthKey: e.target.value,
                                  })
                                }
                                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-cyan-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                              >
                                {monthOptions.map((m) => (
                                  <option key={m.key} value={m.key}>
                                    {m.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
          </div>

          {/* Modal Footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-100 bg-zinc-50/70 px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900/60">
            <p className="text-[11px] text-zinc-500">
              Links save using permanent canonical URLs (
              <code>canva.com/design/&lt;id&gt;/edit</code>)
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={importing}
                onClick={onClose}
                className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
              >
                Close
              </button>
              {(statusData?.connected || tab === "bulk") && (
                <button
                  type="button"
                  disabled={importing || selectedCount === 0}
                  onClick={() => void handleImportSelected()}
                  className="cursor-pointer rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {importing
                    ? "Adding to Vault…"
                    : `Add Selected (${selectedCount}) to Project Vault`}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
