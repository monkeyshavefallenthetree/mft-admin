import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
  updateDoc,
  type Firestore,
} from "firebase/firestore";
import { cairoYmd } from "@/lib/admin/cairoTime";
import { parseDate, sanitizeHttpUrl } from "@/components/admin/projects/types";

function logVaultActivity(entry: {
  action: "created" | "updated" | "deleted";
  entityId: string;
  label: string;
  detail: string;
}) {
  void import("@/lib/admin/activity")
    .then(({ logActivity }) =>
      logActivity({
        action: entry.action,
        entity: "project",
        entityId: entry.entityId,
        label: entry.label,
        detail: entry.detail,
      }),
    )
    .catch(() => {});
}

function mirrorAdminVaultToSupabase(payload: {
  id: string;
  projectId: string;
  projectName?: string;
  clientName?: string | null;
  title: string;
  url: string;
  platform: VaultPlatform;
  platformLabel?: string | null;
  category: string;
  categoryLabel: string;
  monthKey: string;
  monthLabel: string;
  description?: string | null;
  tags: string[];
  createdByName?: string;
  updatedByName?: string;
}) {
  if (typeof window === "undefined") return;
  void (async () => {
    const { auth } = await import("@/lib/firebase");
    const token = await auth.currentUser?.getIdToken().catch(() => null);
    if (!token) return;
    await fetch("/api/admin/vault-sync", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...payload,
        updatedAt: new Date().toISOString(),
      }),
    });
  })().catch(() => {});
}

function mirrorAdminVaultDeleteToSupabase(id: string, projectId: string) {
  if (typeof window === "undefined") return;
  void (async () => {
    const { auth } = await import("@/lib/firebase");
    const token = await auth.currentUser?.getIdToken().catch(() => null);
    if (!token) return;
    const qs = new URLSearchParams({ id, projectId });
    await fetch(`/api/admin/vault-sync?${qs.toString()}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  })().catch(() => {});
}

export type VaultPlatform =
  | "canva"
  | "drive"
  | "figma"
  | "notion"
  | "loom"
  | "social"
  | "other";

export interface VaultEditHistoryEntry {
  action: "created" | "edited";
  byUid: string;
  byEmail: string;
  byName: string;
  byRole: string;
  at: string; // ISO string ONLY — NEVER serverTimestamp() inside arrays
  summary: string;
}

export interface ProjectVaultItem {
  id: string;
  projectId: string;
  projectName: string;
  clientName?: string | null;
  platform: VaultPlatform;
  platformLabel?: string | null;
  category: string;
  categoryLabel: string;
  monthKey: string; // "YYYY-MM" or "evergreen"
  monthLabel: string; // "Nov 2026" or "Evergreen"
  title: string;
  url: string;
  description?: string | null;
  tags?: string[];
  createdByUid: string;
  createdByEmail: string;
  createdByName: string;
  createdByRole: string;
  createdAt?: unknown;
  updatedByUid: string;
  updatedByEmail: string;
  updatedByName: string;
  updatedByRole: string;
  updatedAt?: unknown;
  editHistory?: VaultEditHistoryEntry[];
}

export interface VaultActor {
  uid: string;
  email: string;
  name: string;
  role: string;
}

export interface VaultPlatformMeta {
  id: VaultPlatform;
  label: string;
  shortLabel: string;
  icon: string;
  badgeClass: string;
  pillActiveClass: string;
  dotClass: string;
}

export const VAULT_PLATFORMS: VaultPlatformMeta[] = [
  {
    id: "canva",
    label: "Canva",
    shortLabel: "Canva",
    icon: "🎨",
    badgeClass:
      "border-cyan-200 bg-cyan-50 text-cyan-800 dark:border-cyan-500/30 dark:bg-cyan-500/15 dark:text-cyan-300",
    pillActiveClass: "border-cyan-600 bg-cyan-600 text-white",
    dotClass: "bg-cyan-500",
  },
  {
    id: "drive",
    label: "Google Drive",
    shortLabel: "Drive",
    icon: "📁",
    badgeClass:
      "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300",
    pillActiveClass: "border-emerald-600 bg-emerald-600 text-white",
    dotClass: "bg-emerald-500",
  },
  {
    id: "figma",
    label: "Figma",
    shortLabel: "Figma",
    icon: "✏️",
    badgeClass:
      "border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300",
    pillActiveClass: "border-violet-600 bg-violet-600 text-white",
    dotClass: "bg-violet-500",
  },
  {
    id: "notion",
    label: "Notion",
    shortLabel: "Notion",
    icon: "📝",
    badgeClass:
      "border-zinc-300 bg-zinc-100 text-zinc-800 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-200",
    pillActiveClass: "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950",
    dotClass: "bg-zinc-600",
  },
  {
    id: "loom",
    label: "Loom",
    shortLabel: "Loom",
    icon: "🎬",
    badgeClass:
      "border-indigo-200 bg-indigo-50 text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300",
    pillActiveClass: "border-indigo-600 bg-indigo-600 text-white",
    dotClass: "bg-indigo-500",
  },
  {
    id: "social",
    label: "Social",
    shortLabel: "Social",
    icon: "📱",
    badgeClass:
      "border-pink-200 bg-pink-50 text-pink-800 dark:border-pink-500/30 dark:bg-pink-500/15 dark:text-pink-300",
    pillActiveClass: "border-pink-600 bg-pink-600 text-white",
    dotClass: "bg-pink-500",
  },
  {
    id: "other",
    label: "Other Link",
    shortLabel: "Other",
    icon: "🔗",
    badgeClass:
      "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300",
    pillActiveClass: "border-amber-600 bg-amber-600 text-white",
    dotClass: "bg-amber-500",
  },
];

export const VAULT_PLATFORM_MAP: Record<VaultPlatform, VaultPlatformMeta> = Object.fromEntries(
  VAULT_PLATFORMS.map((p) => [p.id, p]),
) as Record<VaultPlatform, VaultPlatformMeta>;

export interface VaultCategoryPreset {
  slug: string;
  label: string;
  icon: string;
}

export const VAULT_CATEGORY_PRESETS: VaultCategoryPreset[] = [
  { slug: "strategy", label: "Strategy", icon: "🧭" },
  { slug: "calendar", label: "Calendar", icon: "📅" },
  { slug: "references", label: "References", icon: "📚" },
  { slug: "mood-boards", label: "Mood Boards", icon: "🎭" },
  { slug: "brand-kit", label: "Brand Kit", icon: "✨" },
  { slug: "scripts", label: "Scripts & Copy", icon: "✍️" },
  { slug: "assets", label: "Assets & Media", icon: "📦" },
  { slug: "reports", label: "Reports", icon: "📊" },
];

export const VAULT_EDIT_HISTORY_LIMIT = 15;

const MONTH_SHORT_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function getVaultPlatformMeta(platform: string | null | undefined): VaultPlatformMeta {
  const key = (platform || "other").trim().toLowerCase() as VaultPlatform;
  return VAULT_PLATFORM_MAP[key] ?? VAULT_PLATFORM_MAP.other;
}

export function getVaultPlatformDisplayLabel(
  platform: VaultPlatform,
  platformLabel?: string | null,
): string {
  if (platform === "other" && typeof platformLabel === "string" && platformLabel.trim()) {
    return platformLabel.trim();
  }
  return getVaultPlatformMeta(platform).label;
}

export function normalizeVaultCategorySlug(raw: string): string {
  const cleaned = (raw || "")
    .trim()
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\u0600-\u06FF\s-]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "general";
}

export function resolveVaultCategory(
  categoryOrSlug: string,
  customLabel?: string | null,
): { category: string; categoryLabel: string } {
  const slug = normalizeVaultCategorySlug(categoryOrSlug);
  const preset = VAULT_CATEGORY_PRESETS.find((c) => c.slug === slug);
  if (preset) {
    return {
      category: preset.slug,
      categoryLabel:
        typeof customLabel === "string" && customLabel.trim() ? customLabel.trim() : preset.label,
    };
  }
  const label =
    typeof customLabel === "string" && customLabel.trim()
      ? customLabel.trim()
      : categoryOrSlug.trim() || "General";
  return { category: slug, categoryLabel: label };
}

export function detectVaultPlatformFromUrl(rawUrl: string): VaultPlatform {
  const safe = sanitizeHttpUrl(rawUrl);
  const candidate = safe || (typeof rawUrl === "string" ? rawUrl.trim() : "");
  if (!candidate) return "other";
  let host = "";
  try {
    host = new URL(
      /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`,
    ).hostname.toLowerCase();
  } catch {
    host = candidate.toLowerCase();
  }
  const cleanHost = host.replace(/^www\./, "");
  if (cleanHost === "canva.com" || cleanHost.endsWith(".canva.com")) return "canva";
  if (
    cleanHost === "drive.google.com" ||
    cleanHost === "docs.google.com" ||
    cleanHost === "sheets.google.com" ||
    cleanHost === "slides.google.com" ||
    cleanHost === "forms.google.com"
  ) {
    return "drive";
  }
  if (cleanHost === "figma.com" || cleanHost.endsWith(".figma.com")) return "figma";
  if (
    cleanHost === "notion.so" ||
    cleanHost.endsWith(".notion.so") ||
    cleanHost === "notion.site" ||
    cleanHost.endsWith(".notion.site")
  ) {
    return "notion";
  }
  if (cleanHost === "loom.com" || cleanHost.endsWith(".loom.com")) return "loom";
  if (
    cleanHost === "instagram.com" ||
    cleanHost.endsWith(".instagram.com") ||
    cleanHost === "tiktok.com" ||
    cleanHost.endsWith(".tiktok.com") ||
    cleanHost === "facebook.com" ||
    cleanHost.endsWith(".facebook.com") ||
    cleanHost === "fb.com" ||
    cleanHost === "linkedin.com" ||
    cleanHost.endsWith(".linkedin.com") ||
    cleanHost === "youtube.com" ||
    cleanHost.endsWith(".youtube.com") ||
    cleanHost === "youtu.be" ||
    cleanHost === "x.com" ||
    cleanHost === "twitter.com" ||
    cleanHost === "behance.net" ||
    cleanHost.endsWith(".behance.net") ||
    cleanHost === "pinterest.com" ||
    cleanHost.endsWith(".pinterest.com")
  ) {
    return "social";
  }
  return "other";
}

export function normalizeVaultMonthKey(raw: string | null | undefined): string {
  const s = (raw || "").trim().toLowerCase();
  if (!s || s === "evergreen") return "evergreen";
  const m = s.match(/^(\d{4})-(\d{2})$/);
  if (!m) return "evergreen";
  const monthNum = Number(m[2]);
  if (monthNum < 1 || monthNum > 12) return "evergreen";
  return `${m[1]}-${m[2]}`;
}

export function formatVaultMonthLabel(monthKey: string | null | undefined): string {
  const norm = normalizeVaultMonthKey(monthKey);
  if (norm === "evergreen") return "Evergreen";
  const [year, monthStr] = norm.split("-");
  const idx = Number(monthStr) - 1;
  const short = MONTH_SHORT_NAMES[idx];
  return short ? `${short} ${year}` : "Evergreen";
}

export function getCurrentCairoMonthKey(nowMs = Date.now()): string {
  return cairoYmd(nowMs).slice(0, 7);
}

export function sanitizeVaultTags(raw: string[] | string | null | undefined): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,،\n]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function sanitizeVaultEditHistory(
  raw: unknown,
): VaultEditHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((e): VaultEditHistoryEntry => ({
      action: e.action === "created" ? "created" : "edited",
      byUid: typeof e.byUid === "string" ? e.byUid.trim() : "",
      byEmail: typeof e.byEmail === "string" ? e.byEmail.trim().toLowerCase() : "",
      byName: typeof e.byName === "string" && e.byName.trim() ? e.byName.trim() : "Team Member",
      byRole: typeof e.byRole === "string" && e.byRole.trim() ? e.byRole.trim() : "worker",
      at: typeof e.at === "string" && e.at.trim() ? e.at.trim() : new Date().toISOString(),
      summary: typeof e.summary === "string" ? e.summary.trim() : "",
    }))
    .slice(-VAULT_EDIT_HISTORY_LIMIT);
}

export function appendVaultEditHistory(
  existing: VaultEditHistoryEntry[] | null | undefined,
  entry: VaultEditHistoryEntry,
): VaultEditHistoryEntry[] {
  const prev = sanitizeVaultEditHistory(existing);
  return [...prev, entry].slice(-VAULT_EDIT_HISTORY_LIMIT);
}

export function buildVaultEditSummary(
  existing: Pick<
    ProjectVaultItem,
    "title" | "url" | "platform" | "platformLabel" | "category" | "categoryLabel" | "monthKey" | "monthLabel" | "description" | "tags"
  >,
  next: {
    title?: string;
    url?: string;
    platform?: VaultPlatform;
    platformLabel?: string | null;
    category?: string;
    categoryLabel?: string;
    monthKey?: string;
    monthLabel?: string;
    description?: string | null;
    tags?: string[];
  },
): string {
  const changes: string[] = [];

  if (next.title !== undefined && next.title.trim() !== existing.title.trim()) {
    changes.push("title");
  }
  if (next.url !== undefined && next.url.trim() !== existing.url.trim()) {
    changes.push("link");
  }
  const prevPlatLabel = getVaultPlatformDisplayLabel(existing.platform, existing.platformLabel);
  const nextPlat = next.platform ?? existing.platform;
  const nextPlatLabel = getVaultPlatformDisplayLabel(
    nextPlat,
    next.platformLabel !== undefined ? next.platformLabel : existing.platformLabel,
  );
  if (nextPlat !== existing.platform || nextPlatLabel !== prevPlatLabel) {
    changes.push(`platform (${prevPlatLabel} → ${nextPlatLabel})`);
  }
  const nextCat = next.category ?? existing.category;
  const nextCatLabel = next.categoryLabel ?? existing.categoryLabel;
  if (nextCat !== existing.category || nextCatLabel !== existing.categoryLabel) {
    changes.push(`category (${existing.categoryLabel} → ${nextCatLabel})`);
  }
  const nextMonthKey = next.monthKey !== undefined ? normalizeVaultMonthKey(next.monthKey) : existing.monthKey;
  const nextMonthLabel = next.monthLabel ?? formatVaultMonthLabel(nextMonthKey);
  if (nextMonthKey !== existing.monthKey) {
    changes.push(`month (${existing.monthLabel || formatVaultMonthLabel(existing.monthKey)} → ${nextMonthLabel})`);
  }
  if (
    next.description !== undefined &&
    (next.description || "").trim() !== (existing.description || "").trim()
  ) {
    changes.push("description");
  }
  if (next.tags !== undefined) {
    const prevTags = sanitizeVaultTags(existing.tags).join("|").toLowerCase();
    const nextTags = sanitizeVaultTags(next.tags).join("|").toLowerCase();
    if (prevTags !== nextTags) {
      changes.push("tags");
    }
  }

  return changes.length > 0 ? `Updated ${changes.join(", ")}` : "Updated item";
}

/* ─────────────────────────── Typo-Tolerant EN + Arabic Smart Search ─────────────────────────── */

export function normalizeVaultSearchText(raw: string): string {
  return (raw || "")
    .toLowerCase()
    // Strip Arabic diacritics (tashkeel) and tatweel
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    // Unify Arabic alef, ta-marbuta, alef-maksura, hamza forms
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    // Normalize separators to single space
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SYNONYM_GROUPS: string[][] = [
  // Months (EN, AR, 2-digit)
  ["jan", "january", "يناير", "01"],
  ["feb", "february", "فبراير", "02"],
  ["mar", "march", "مارس", "03"],
  ["apr", "april", "ابريل", "04"],
  ["may", "مايو", "05"],
  ["jun", "june", "يونيو", "06"],
  ["jul", "july", "يوليو", "07"],
  ["aug", "august", "اغسطس", "08"],
  ["sep", "sept", "september", "سبتمبر", "09"],
  ["oct", "october", "اكتوبر", "10"],
  ["nov", "november", "نوفمبر", "نوف", "11"],
  ["dec", "december", "ديسمبر", "12"],
  ["evergreen", "always", "ثابت", "دايم", "دائم"],
  // Categories
  ["strategy", "stratgey", "stratgy", "strtegy", "استراتيجي", "استراتيجيه", "خطه"],
  ["calendar", "calender", "calandar", "كالندر", "كاليندر", "جدول"],
  ["references", "reference", "refrnces", "refrences", "ref", "refs", "ريفرنس", "ريفرانس", "مراجع", "مرجع"],
  ["mood", "moad", "moodboard", "moodboards", "boadrs", "boards", "board", "مود", "بورد", "مودبورد"],
  ["brand", "branding", "brandkit", "kit", "براند", "هويه", "لوجو"],
  ["scripts", "script", "copy", "copywriting", "سكريبت", "سكربت", "نصوص", "كابي"],
  ["assets", "asset", "media", "files", "ملفات", "ميديا", "صور"],
  ["reports", "report", "analytics", "تقرير", "تقارير"],
  // Platforms
  ["canva", "كانفا", "كنافا", "كانفه"],
  ["drive", "gdrive", "google", "docs", "sheets", "slides", "درايف", "جوجل"],
  ["figma", "فيجما", "فيغما"],
  ["notion", "نوشن"],
  ["loom", "لوم"],
  ["social", "instagram", "tiktok", "facebook", "سوشيال"],
];

const TOKEN_SYNONYM_MAP: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of SYNONYM_GROUPS) {
    const normalizedGroup = Array.from(new Set(group.map((w) => normalizeVaultSearchText(w)).filter(Boolean)));
    for (const token of normalizedGroup) {
      const existing = map.get(token) ?? [];
      map.set(token, Array.from(new Set([...existing, ...normalizedGroup])));
    }
  }
  return map;
})();

/**
 * Optimal String Alignment (Damerau-Levenshtein) distance so both typos AND adjacent
 * character transpositions (`stratgey` -> `strategy`, `boadrs` -> `boards`) cost 1 edit.
 */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i]![0] = i;
  for (let j = 0; j <= lb; j++) dp[0]![j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = val;
    }
  }
  return dp[la]![lb]!;
}

function expandQueryToken(token: string): string[] {
  const direct = TOKEN_SYNONYM_MAP.get(token);
  if (direct) return direct;
  // Also check if a typo token is within OSA distance 1 of a known synonym keyword (length >= 4)
  if (token.length >= 4) {
    for (const [key, group] of TOKEN_SYNONYM_MAP.entries()) {
      if (key.length >= 4 && Math.abs(key.length - token.length) <= 1 && damerauLevenshtein(token, key) <= 1) {
        return Array.from(new Set([token, ...group]));
      }
    }
  }
  return [token];
}

export interface VaultSearchFilters {
  projectId?: string | null;
  platform?: VaultPlatform | "all" | null;
  category?: string | "all" | null;
  monthKey?: string | "all" | null;
}

export interface VaultSearchResult {
  item: ProjectVaultItem;
  score: number;
  matchedFields: string[];
}

export function sortVaultItemsNewest(items: ProjectVaultItem[]): ProjectVaultItem[] {
  return [...items].sort((a, b) => {
    const aEver = a.monthKey === "evergreen";
    const bEver = b.monthKey === "evergreen";
    if (aEver !== bEver) return aEver ? 1 : -1;
    if (!aEver && !bEver && a.monthKey !== b.monthKey) {
      return b.monthKey.localeCompare(a.monthKey);
    }
    const aTime =
      parseDate(a.updatedAt)?.getTime() ??
      parseDate(a.createdAt)?.getTime() ??
      0;
    const bTime =
      parseDate(b.updatedAt)?.getTime() ??
      parseDate(b.createdAt)?.getTime() ??
      0;
    if (aTime !== bTime) return bTime - aTime;
    return (a.title || "").localeCompare(b.title || "");
  });
}

function tokenMatchStrength(queryToken: string, variants: string[], words: string[], rawFieldText: string): number {
  if (!rawFieldText) return 0;

  // 1. Direct exact word match
  for (const w of words) {
    if (w === queryToken) return 1.0;
  }

  // 2. Direct prefix / substring match (for length >= 2)
  if (queryToken.length >= 2) {
    for (const w of words) {
      if (w.startsWith(queryToken)) return 0.88;
    }
    if (queryToken.length >= 3 && rawFieldText.includes(queryToken)) return 0.82;
  }

  // 3. Synonym exact or prefix match
  for (const syn of variants) {
    if (syn === queryToken) continue;
    for (const w of words) {
      if (w === syn) return 0.85;
      if (syn.length >= 3 && w.startsWith(syn)) return 0.76;
    }
    if (syn.length >= 3 && rawFieldText.includes(syn)) return 0.72;
  }

  // 4. Fuzzy Damerau-Levenshtein match (<=1 for 4-6 chars, <=2 for 7+ chars)
  const maxDist = queryToken.length >= 7 ? 2 : queryToken.length >= 4 ? 1 : 0;
  if (maxDist > 0) {
    let bestDist = Infinity;
    for (const w of words) {
      if (w.length < 3) continue;
      if (Math.abs(w.length - queryToken.length) > maxDist) continue;
      const dist = damerauLevenshtein(queryToken, w);
      if (dist <= maxDist && dist < bestDist) {
        bestDist = dist;
      }
    }
    if (bestDist === 1) return 0.68;
    if (bestDist === 2) return 0.52;
  }

  return 0;
}

export function smartSearchVaultItems(
  items: ProjectVaultItem[],
  query: string,
  filters?: VaultSearchFilters,
): VaultSearchResult[] {
  const filtered = items.filter((item) => {
    if (filters?.projectId && filters.projectId !== "all" && item.projectId !== filters.projectId) {
      return false;
    }
    if (filters?.platform && filters.platform !== "all" && item.platform !== filters.platform) {
      return false;
    }
    if (filters?.category && filters.category !== "all" && item.category !== filters.category) {
      return false;
    }
    if (filters?.monthKey && filters.monthKey !== "all" && item.monthKey !== filters.monthKey) {
      return false;
    }
    return true;
  });

  const normalizedQuery = normalizeVaultSearchText(query);
  if (!normalizedQuery) {
    return sortVaultItemsNewest(filtered).map((item) => ({
      item,
      score: 1,
      matchedFields: [],
    }));
  }

  const tokens = normalizedQuery.split(" ").filter(Boolean);
  const expandedTokens = tokens.map((tok) => ({ tok, variants: expandQueryToken(tok) }));
  const minMatchedTokens = tokens.length <= 1 ? 1 : Math.ceil(tokens.length * 0.5);

  const scored: VaultSearchResult[] = [];

  for (const item of filtered) {
    const platformMeta = getVaultPlatformMeta(item.platform);
    const fields: Array<{ name: string; weight: number; text: string; words: string[] }> = [
      { name: "title", weight: 10, text: normalizeVaultSearchText(item.title || ""), words: [] },
      { name: "projectName", weight: 8, text: normalizeVaultSearchText(item.projectName || ""), words: [] },
      { name: "clientName", weight: 7, text: normalizeVaultSearchText(item.clientName || ""), words: [] },
      {
        name: "category",
        weight: 7.5,
        text: normalizeVaultSearchText(`${item.categoryLabel || ""} ${item.category || ""}`),
        words: [],
      },
      {
        name: "platform",
        weight: 6.5,
        text: normalizeVaultSearchText(
          `${item.platform || ""} ${platformMeta.label} ${item.platformLabel || ""}`,
        ),
        words: [],
      },
      {
        name: "month",
        weight: 6.5,
        text: normalizeVaultSearchText(`${item.monthLabel || ""} ${item.monthKey || ""}`),
        words: [],
      },
      {
        name: "tags",
        weight: 6,
        text: normalizeVaultSearchText(Array.isArray(item.tags) ? item.tags.join(" ") : ""),
        words: [],
      },
      { name: "description", weight: 4, text: normalizeVaultSearchText(item.description || ""), words: [] },
      { name: "url", weight: 3, text: normalizeVaultSearchText(item.url || ""), words: [] },
      {
        name: "author",
        weight: 3,
        text: normalizeVaultSearchText(`${item.createdByName || ""} ${item.updatedByName || ""}`),
        words: [],
      },
    ];
    for (const f of fields) {
      f.words = f.text ? f.text.split(" ").filter(Boolean) : [];
    }

    let totalScore = 0;
    let matchedTokenCount = 0;
    const matchedFieldsSet = new Set<string>();

    for (const { tok, variants } of expandedTokens) {
      let bestForToken = 0;
      let bestField = "";
      for (const f of fields) {
        const strength = tokenMatchStrength(tok, variants, f.words, f.text);
        if (strength > 0) {
          const pts = strength * f.weight;
          if (pts > bestForToken) {
            bestForToken = pts;
            bestField = f.name;
          }
          // Small secondary boost if token also hits another distinct field
          if (f.name !== bestField) {
            totalScore += pts * 0.12;
          }
        }
      }
      if (bestForToken > 0) {
        matchedTokenCount += 1;
        totalScore += bestForToken;
        if (bestField) matchedFieldsSet.add(bestField);
      }
    }

    if (matchedTokenCount < minMatchedTokens) continue;

    // Strong bonus when ALL query tokens match (multi-word exact intent ranking)
    if (matchedTokenCount === tokens.length) {
      totalScore += 18 + tokens.length * 2;
    }

    // Bonus for full phrase appearing directly in title or combined header
    const combinedHeader = `${fields[0]!.text} ${fields[1]!.text} ${fields[3]!.text} ${fields[5]!.text}`;
    if (fields[0]!.text.includes(normalizedQuery)) {
      totalScore += 14;
    } else if (combinedHeader.includes(normalizedQuery)) {
      totalScore += 8;
    }

    scored.push({
      item,
      score: Math.round(totalScore * 100) / 100,
      matchedFields: Array.from(matchedFieldsSet),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTime = parseDate(a.item.updatedAt)?.getTime() ?? parseDate(a.item.createdAt)?.getTime() ?? 0;
    const bTime = parseDate(b.item.updatedAt)?.getTime() ?? parseDate(b.item.createdAt)?.getTime() ?? 0;
    return bTime - aTime;
  });

  return scored;
}

/* ─────────────────────────── Firestore CRUD Operations ─────────────────────────── */

export interface CreateVaultItemInput {
  projectId: string;
  projectName: string;
  clientName?: string | null;
  platform: VaultPlatform;
  platformLabel?: string | null;
  category: string;
  categoryLabel?: string | null;
  monthKey: string;
  title: string;
  url: string;
  description?: string | null;
  tags?: string[] | string;
}

export async function createProjectVaultItem(
  db: Firestore,
  input: CreateVaultItemInput,
  actor: VaultActor,
): Promise<string> {
  const cleanTitle = (input.title || "").trim().slice(0, 180);
  if (!cleanTitle) {
    throw new Error("Title is required.");
  }
  const safeUrl = sanitizeHttpUrl(input.url);
  if (!safeUrl) {
    throw new Error("Please enter a valid http:// or https:// URL.");
  }
  const cleanProjectId = (input.projectId || "").trim();
  if (!cleanProjectId) {
    throw new Error("Project is required.");
  }
  const cleanUid = (actor.uid || "").trim();
  const cleanEmail = (actor.email || "").trim().toLowerCase();
  if (!cleanUid || !cleanEmail) {
    throw new Error("Sign in to add links to the Client Data Vault.");
  }

  const { category, categoryLabel } = resolveVaultCategory(input.category, input.categoryLabel);
  const monthKey = normalizeVaultMonthKey(input.monthKey);
  const monthLabel = formatVaultMonthLabel(monthKey);
  const platform: VaultPlatform = VAULT_PLATFORM_MAP[input.platform] ? input.platform : detectVaultPlatformFromUrl(safeUrl);
  const platformLabel =
    platform === "other" && typeof input.platformLabel === "string" && input.platformLabel.trim()
      ? input.platformLabel.trim().slice(0, 60)
      : null;
  const description = typeof input.description === "string" && input.description.trim()
    ? input.description.trim().slice(0, 1200)
    : null;
  const tags = sanitizeVaultTags(input.tags);
  const nowIso = new Date().toISOString();

  const initialHistory: VaultEditHistoryEntry[] = [
    {
      action: "created",
      byUid: cleanUid,
      byEmail: cleanEmail,
      byName: actor.name.trim() || cleanEmail,
      byRole: actor.role || "ops_admin",
      at: nowIso,
      summary: `Added to ${getVaultPlatformDisplayLabel(platform, platformLabel)} · ${categoryLabel} (${monthLabel})`,
    },
  ];

  const docRef = await addDoc(collection(db, "projects", cleanProjectId, "vaultItems"), {
    projectId: cleanProjectId,
    projectName: (input.projectName || "").trim(),
    clientName: input.clientName?.trim() || null,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    title: cleanTitle,
    url: safeUrl,
    description,
    tags,
    createdByUid: cleanUid,
    createdByEmail: cleanEmail,
    createdByName: actor.name.trim() || cleanEmail,
    createdByRole: actor.role || "ops_admin",
    createdAt: serverTimestamp(),
    updatedByUid: cleanUid,
    updatedByEmail: cleanEmail,
    updatedByName: actor.name.trim() || cleanEmail,
    updatedByRole: actor.role || "ops_admin",
    updatedAt: serverTimestamp(),
    editHistory: initialHistory,
  });

  logVaultActivity({
    action: "created",
    entityId: cleanProjectId,
    label: `${input.projectName || "Project"} · ${cleanTitle}`,
    detail: `Vault link added (${getVaultPlatformDisplayLabel(platform, platformLabel)} · ${categoryLabel} · ${monthLabel}) by ${actor.name}`,
  });

  mirrorAdminVaultToSupabase({
    id: docRef.id,
    projectId: cleanProjectId,
    projectName: (input.projectName || "").trim(),
    clientName: input.clientName?.trim() || null,
    title: cleanTitle,
    url: safeUrl,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    description,
    tags,
    createdByName: actor.name.trim() || "Team",
    updatedByName: actor.name.trim() || "Team",
  });

  return docRef.id;
}

export interface UpdateVaultItemPatch {
  platform?: VaultPlatform;
  platformLabel?: string | null;
  category?: string;
  categoryLabel?: string | null;
  monthKey?: string;
  title?: string;
  url?: string;
  description?: string | null;
  tags?: string[] | string;
}

export async function updateProjectVaultItem(
  db: Firestore,
  existing: ProjectVaultItem,
  patch: UpdateVaultItemPatch,
  actor: VaultActor,
): Promise<void> {
  const cleanUid = (actor.uid || "").trim();
  const cleanEmail = (actor.email || "").trim().toLowerCase();
  if (!cleanUid || !cleanEmail) {
    throw new Error("Sign in to edit Client Data Vault links.");
  }

  const nextTitle = (patch.title !== undefined ? patch.title : existing.title).trim().slice(0, 180);
  if (!nextTitle) {
    throw new Error("Title is required.");
  }
  const rawUrl = patch.url !== undefined ? patch.url : existing.url;
  const safeUrl = sanitizeHttpUrl(rawUrl);
  if (!safeUrl) {
    throw new Error("Please enter a valid http:// or https:// URL.");
  }

  const nextPlatform: VaultPlatform =
    patch.platform && VAULT_PLATFORM_MAP[patch.platform]
      ? patch.platform
      : existing.platform;
  const nextPlatformLabel =
    nextPlatform === "other"
      ? (patch.platformLabel !== undefined ? patch.platformLabel : existing.platformLabel)?.trim().slice(0, 60) || null
      : null;

  const { category: nextCategory, categoryLabel: nextCategoryLabel } =
    patch.category !== undefined || patch.categoryLabel !== undefined
      ? resolveVaultCategory(patch.category ?? existing.category, patch.categoryLabel ?? existing.categoryLabel)
      : { category: existing.category, categoryLabel: existing.categoryLabel };

  const nextMonthKey =
    patch.monthKey !== undefined ? normalizeVaultMonthKey(patch.monthKey) : existing.monthKey;
  const nextMonthLabel = formatVaultMonthLabel(nextMonthKey);

  const nextDescription =
    patch.description !== undefined
      ? (patch.description || "").trim().slice(0, 1200) || null
      : existing.description ?? null;
  const nextTags =
    patch.tags !== undefined ? sanitizeVaultTags(patch.tags) : sanitizeVaultTags(existing.tags);

  const summary = buildVaultEditSummary(existing, {
    title: nextTitle,
    url: safeUrl,
    platform: nextPlatform,
    platformLabel: nextPlatformLabel,
    category: nextCategory,
    categoryLabel: nextCategoryLabel,
    monthKey: nextMonthKey,
    monthLabel: nextMonthLabel,
    description: nextDescription,
    tags: nextTags,
  });

  const nextHistory = appendVaultEditHistory(existing.editHistory, {
    action: "edited",
    byUid: cleanUid,
    byEmail: cleanEmail,
    byName: actor.name.trim() || cleanEmail,
    byRole: actor.role || "ops_admin",
    at: new Date().toISOString(),
    summary,
  });

  await updateDoc(doc(db, "projects", existing.projectId, "vaultItems", existing.id), {
    // Preserve immutable projectId & createdBy* (required by firestore.rules anti-spoofing)
    projectId: existing.projectId,
    createdByUid: existing.createdByUid,
    createdByEmail: (existing.createdByEmail || "").trim().toLowerCase(),
    platform: nextPlatform,
    platformLabel: nextPlatformLabel,
    category: nextCategory,
    categoryLabel: nextCategoryLabel,
    monthKey: nextMonthKey,
    monthLabel: nextMonthLabel,
    title: nextTitle,
    url: safeUrl,
    description: nextDescription,
    tags: nextTags,
    updatedByUid: cleanUid,
    updatedByEmail: cleanEmail,
    updatedByName: actor.name.trim() || cleanEmail,
    updatedByRole: actor.role || "ops_admin",
    updatedAt: serverTimestamp(),
    editHistory: nextHistory,
  });

  logVaultActivity({
    action: "updated",
    entityId: existing.projectId,
    label: `${existing.projectName || "Project"} · ${nextTitle}`,
    detail: `${summary} (by ${actor.name})`,
  });

  mirrorAdminVaultToSupabase({
    id: existing.id,
    projectId: existing.projectId,
    projectName: existing.projectName,
    clientName: existing.clientName ?? null,
    title: nextTitle,
    url: safeUrl,
    platform: nextPlatform,
    platformLabel: nextPlatformLabel,
    category: nextCategory,
    categoryLabel: nextCategoryLabel,
    monthKey: nextMonthKey,
    monthLabel: nextMonthLabel,
    description: nextDescription,
    tags: nextTags,
    createdByName: existing.createdByName || actor.name.trim() || "Team",
    updatedByName: actor.name.trim() || "Team",
  });
}

export async function deleteProjectVaultItem(
  db: Firestore,
  projectId: string,
  itemId: string,
  title: string,
  actor: Pick<VaultActor, "name">,
): Promise<void> {
  await deleteDoc(doc(db, "projects", projectId, "vaultItems", itemId));
  logVaultActivity({
    action: "deleted",
    entityId: projectId,
    label: title,
    detail: `Vault link deleted by ${actor.name}`,
  });
  mirrorAdminVaultDeleteToSupabase(itemId, projectId);
}
