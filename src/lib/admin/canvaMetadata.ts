import {
  VAULT_CATEGORY_PRESETS,
  formatVaultMonthLabel,
  getCurrentCairoMonthKey,
  normalizeVaultMonthKey,
  resolveVaultCategory,
  sanitizeVaultTags,
} from "./projectVault";

export type CanvaErrorCode =
  | "not_configured"
  | "not_connected"
  | "unauthorized"
  | "api_inactive_or_credits"
  | "rate_limited"
  | "not_found"
  | "invalid_request"
  | "canva_api_error";

export interface ClassifiedCanvaError {
  code: CanvaErrorCode;
  status: number;
  message: string;
}

export interface CanvaDesignUrls {
  edit_url?: string | null;
  view_url?: string | null;
}

export interface InferredCanvaVaultMetadata {
  category: string;
  categoryLabel: string;
  monthKey: string;
  monthLabel: string;
}

export interface CanvaDesignItem {
  id: string;
  title: string;
  canonicalUrl: string;
  editUrl: string | null;
  viewUrl: string | null;
  thumbnailUrl: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  pageCount: number | null;
  ownerName: string | null;
  description?: string | null;
  tags?: string[];
  suggested: InferredCanvaVaultMetadata;
}

export interface CanvaBulkParseResult {
  items: CanvaDesignItem[];
  skippedCount: number;
  format: "json" | "lines" | "empty";
}

export interface CanvaFolderItem {
  id: string;
  name: string;
  thumbnailUrl: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
}

const CANVA_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
/** Dedupe key for `canva.com/d/<shortcode>` share links (prefixed so it never collides with design IDs). */
const CANVA_SHORT_ID_RE = /^d:[A-Za-z0-9_-]{4,64}$/;

/**
 * Sanitizes an external URL allowing only `http:` and `https:` protocols.
 */
export function sanitizeCanvaHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Returns the best openable Canva link for a design.
 *
 * Any real `edit_url` / `view_url` (API link, `canva.com/d/<short>` share link, or
 * `/design/<id>/<token>/edit`) is returned VERBATIM, because Canva cannot open a bare
 * `/design/<id>/edit` without its share/edit token. A bare design ID is only expanded to
 * `https://www.canva.com/design/{id}/edit` when no real URL exists.
 */
export function toCanonicalCanvaDesignUrl(
  id: string | null | undefined,
  fallbackUrls?: CanvaDesignUrls | null,
): string | null {
  const realUrl =
    sanitizeCanvaHttpUrl(fallbackUrls?.edit_url) ??
    sanitizeCanvaHttpUrl(fallbackUrls?.view_url);
  if (realUrl) return realUrl;

  const cleanId = typeof id === "string" ? id.trim() : "";
  if (CANVA_ID_RE.test(cleanId)) {
    return `https://www.canva.com/design/${cleanId}/edit`;
  }
  if (CANVA_SHORT_ID_RE.test(cleanId)) {
    return `https://www.canva.com/d/${cleanId.slice(2)}`;
  }
  return null;
}

/**
 * Extracts a stable Canva identifier for duplicate detection:
 * `<id>` from `/design/<id>(/...)`, or `d:<shortcode>` from `canva.com/d/<shortcode>`.
 */
export function extractCanvaDesignIdFromUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith("canva.com")) return null;

    const match = parsed.pathname.match(/\/design\/([A-Za-z0-9_-]{6,64})(?:\/|$)/i);
    if (match?.[1] && CANVA_ID_RE.test(match[1])) {
      return match[1];
    }
    const shortMatch = parsed.pathname.match(/^\/d\/([A-Za-z0-9_-]{4,64})(?:\/|$)/i);
    if (shortMatch?.[1]) {
      return `d:${shortMatch[1]}`;
    }
  } catch {
    const fallbackMatch = trimmed.match(
      /canva\.com\/design\/([A-Za-z0-9_-]{6,64})(?:[/?#]|$)/i,
    );
    if (fallbackMatch?.[1] && CANVA_ID_RE.test(fallbackMatch[1])) {
      return fallbackMatch[1];
    }
    const fallbackShort = trimmed.match(/canva\.com\/d\/([A-Za-z0-9_-]{4,64})(?:[/?#]|$)/i);
    if (fallbackShort?.[1]) {
      return `d:${fallbackShort[1]}`;
    }
  }
  return null;
}

const ARABIC_INDIC_DIGITS: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

function normalizeMatchText(raw: string): string {
  return raw
    .replace(/[٠-٩]/g, (d) => ARABIC_INDIC_DIGITS[d] ?? d)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u064b-\u065f\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[_/\\|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CATEGORY_RULES: Array<{ slug: string; keywords: string[] }> = [
  {
    slug: "mood-boards",
    keywords: [
      "mood board",
      "mood boards",
      "moodboard",
      "moodboards",
      "mood-board",
      "moad board",
      "moad boards",
      "moadboard",
      "visual direction",
      "art direction",
      "aesthetic",
      "lookbook",
      "مود بورد",
      "مودبورد",
      "توجه بصري",
      "الهام بصري",
    ],
  },
  {
    slug: "calendar",
    keywords: [
      "calendar",
      "calendars",
      "calender",
      "calenders",
      "calandar",
      "content plan",
      "content schedule",
      "posting schedule",
      "social schedule",
      "editorial schedule",
      "monthly plan",
      "كالندر",
      "كاليندر",
      "جدول محتوي",
      "جدول النشر",
      "جدوله",
      "خطه شهريه",
    ],
  },
  {
    slug: "strategy",
    keywords: [
      "strategy",
      "strategies",
      "stratgey",
      "stategy",
      "strategic",
      "positioning",
      "roadmap",
      "marketing plan",
      "campaign plan",
      "go to market",
      "funnel",
      "pitch deck",
      "استراتيجي",
      "استراتيجيه",
      "خطه تسويق",
      "خطه الحمله",
      "الاستراتيجيه",
    ],
  },
  {
    slug: "brand-kit",
    keywords: [
      "brand kit",
      "brand-kit",
      "brandbook",
      "brand book",
      "brand guide",
      "brand guidelines",
      "guidelines",
      "visual identity",
      "brand identity",
      "color palette",
      "typography",
      "logo kit",
      "logos",
      "براند",
      "هويه",
      "الهويه البصريه",
      "دليل العلامه",
      "لوجو",
      "شعار",
    ],
  },
  {
    slug: "references",
    keywords: [
      "references",
      "reference",
      "refrences",
      "refrence",
      "inspiration",
      "inspo",
      "benchmark",
      "competitor",
      "competitors",
      "swipe file",
      "مراجع",
      "مرجع",
      "ريفرنس",
      "ريفرنسز",
      "منافسين",
      "امثله",
    ],
  },
  {
    slug: "scripts",
    keywords: [
      "scripts",
      "script",
      "copywriting",
      "ad copy",
      "social copy",
      "copy deck",
      "captions",
      "caption",
      "storyboard",
      "voiceover",
      "hooks",
      "dialogue",
      "سكريبت",
      "اسكريبت",
      "سكربت",
      "نصوص",
      "كابشن",
      "سيناريو",
    ],
  },
  {
    slug: "reports",
    keywords: [
      "reports",
      "report",
      "analytics",
      "performance",
      "metrics",
      "kpis",
      "kpi",
      "insights",
      "recap",
      "audit",
      "monthly review",
      "تقرير",
      "تقارير",
      "اداء",
      "نتائج",
      "تحليل",
      "احصائيات",
    ],
  },
];

const MONTH_PATTERNS: Array<{ month: string; patterns: string[] }> = [
  { month: "01", patterns: ["january", "jan", "يناير", "جانفي", "كانون الثاني"] },
  { month: "02", patterns: ["february", "feb", "فبراير", "فيفري", "شباط"] },
  { month: "03", patterns: ["march", "mar", "مارس", "اذار"] },
  { month: "04", patterns: ["april", "apr", "ابريل", "افريل", "نيسان"] },
  { month: "05", patterns: ["may", "مايو", "ماي", "ايار"] },
  { month: "06", patterns: ["june", "jun", "يونيو", "يونيه", "جوان", "حزيران"] },
  { month: "07", patterns: ["july", "jul", "يوليو", "يوليه", "جويليه", "تموز"] },
  { month: "08", patterns: ["august", "aug", "اغسطس", "اوت", "اب"] },
  { month: "09", patterns: ["september", "sept", "sep", "سبتمبر", "شتنبر", "ايلول"] },
  { month: "10", patterns: ["october", "oct", "اكتوبر", "تشرين الاول"] },
  { month: "11", patterns: ["november", "nov", "نوفمبر", "نونبر", "تشرين الثاني"] },
  { month: "12", patterns: ["december", "dec", "ديسمبر", "دجنبر", "كانون الاول"] },
];

function containsKeyword(normalizedText: string, keyword: string): boolean {
  const isAscii = /^[a-z0-9\s-]+$/.test(keyword);
  if (isAscii) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s\\-_]+");
    return new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(normalizedText);
  }
  return normalizedText.includes(keyword);
}

function detectCategorySlug(normalizedText: string): string {
  for (const rule of CATEGORY_RULES) {
    for (const kw of rule.keywords) {
      if (containsKeyword(normalizedText, kw)) {
        return rule.slug;
      }
    }
  }
  if (/\bmood\b/i.test(normalizedText)) return "mood-boards";
  if (/\blogo\b/i.test(normalizedText)) return "brand-kit";
  if (/\bref\b/i.test(normalizedText)) return "references";
  return "assets";
}

/**
 * Canva names duplicated designs "Copy of …" (EN) / "نسخة من …" (AR); that prefix says nothing
 * about the design's purpose, so strip it (repeatedly) before keyword matching.
 */
function stripDuplicateTitlePrefix(normalized: string): string {
  return normalized
    .replace(/^(?:(?:copy\s+of|نسخه\s+من|نسخه\s+عن)\s+)+/i, "")
    .trim();
}

function extractYearFromText(normalizedText: string, fallbackYear: string): string {
  const fullYear = normalizedText.match(/\b(202\d|203\d)\b/);
  if (fullYear?.[1]) return fullYear[1];

  const apostropheYear = normalizedText.match(/['’](2\d|3\d)\b/);
  if (apostropheYear?.[1]) return `20${apostropheYear[1]}`;

  return fallbackYear;
}

function detectExplicitMonthKey(
  normalizedText: string,
  fallbackYear: string,
): string | null {
  if (!normalizedText) return null;

  // Explicit YYYY-MM or YYYY/MM
  const isoMatch = normalizedText.match(/\b(202\d|203\d)[\s\-/](0?[1-9]|1[0-2])\b/);
  if (isoMatch?.[1] && isoMatch?.[2]) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}`;
  }

  // Explicit MM/YYYY or MM-YYYY
  const revMatch = normalizedText.match(/\b(0?[1-9]|1[0-2])[\s\-/](202\d|203\d)\b/);
  if (revMatch?.[1] && revMatch?.[2]) {
    return `${revMatch[2]}-${revMatch[1].padStart(2, "0")}`;
  }

  // English or Arabic month names
  const year = extractYearFromText(normalizedText, fallbackYear);
  for (const entry of MONTH_PATTERNS) {
    for (const token of entry.patterns) {
      if (containsKeyword(normalizedText, token)) {
        return `${year}-${entry.month}`;
      }
    }
  }
  return null;
}

function detectMonthKey(
  normalizedText: string,
  categorySlug: string,
  updatedAtMs?: number | null,
  normalizedFolderText?: string,
): string {
  const fallbackMonthKey =
    typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs) && updatedAtMs > 0
      ? getCurrentCairoMonthKey(updatedAtMs)
      : getCurrentCairoMonthKey();
  const folderYear = normalizedFolderText
    ? extractYearFromText(normalizedFolderText, fallbackMonthKey.slice(0, 4))
    : fallbackMonthKey.slice(0, 4);

  const explicitFromTitle = detectExplicitMonthKey(normalizedText, folderYear);
  if (explicitFromTitle) return explicitFromTitle;

  const explicitFromFolder = normalizedFolderText
    ? detectExplicitMonthKey(normalizedFolderText, fallbackMonthKey.slice(0, 4))
    : null;
  if (explicitFromFolder) return explicitFromFolder;

  const combined = `${normalizedText} ${normalizedFolderText || ""}`;
  if (
    containsKeyword(combined, "evergreen") ||
    combined.includes("دائم") ||
    combined.includes("ثابت") ||
    categorySlug === "brand-kit"
  ) {
    return "evergreen";
  }

  return fallbackMonthKey;
}

/**
 * Predicts Client Vault category and month from a Canva design title, optional folder path,
 * and last updated timestamp, prioritizing title signals before falling back to folder path.
 */
export function inferCanvaVaultMetadata(input: {
  title: string;
  folderPath?: string | string[] | null;
  updatedAtMs?: number | null;
}): InferredCanvaVaultMetadata {
  const folderText = Array.isArray(input.folderPath)
    ? input.folderPath.join(" ")
    : typeof input.folderPath === "string"
      ? input.folderPath
      : "";
  const normTitle = stripDuplicateTitlePrefix(normalizeMatchText(input.title || ""));
  const normFolder = stripDuplicateTitlePrefix(normalizeMatchText(folderText));

  const titleCat = detectCategorySlug(normTitle);
  const category =
    titleCat !== "assets"
      ? titleCat
      : detectCategorySlug(`${normTitle} ${normFolder}`.trim());
  const resolvedCat = resolveVaultCategory(category);
  const monthKey = detectMonthKey(
    normTitle,
    resolvedCat.category,
    input.updatedAtMs,
    normFolder,
  );
  const monthLabel = formatVaultMonthLabel(monthKey);

  return {
    category: resolvedCat.category,
    categoryLabel: resolvedCat.categoryLabel,
    monthKey,
    monthLabel,
  };
}

/**
 * Maps Canva HTTP / OAuth / REST error responses into clear structured diagnostics.
 */
export function classifyCanvaApiError(
  status: number,
  rawBodyOrMessage: unknown,
): ClassifiedCanvaError {
  let codeStr = "";
  let msgStr = "";

  if (typeof rawBodyOrMessage === "string") {
    msgStr = rawBodyOrMessage;
    try {
      const parsed = JSON.parse(rawBodyOrMessage) as Record<string, unknown>;
      codeStr = String(parsed.code ?? parsed.error ?? "").toLowerCase();
      msgStr = String(parsed.message ?? parsed.error_description ?? rawBodyOrMessage);
    } catch {
      // plain text body
    }
  } else if (rawBodyOrMessage && typeof rawBodyOrMessage === "object") {
    const obj = rawBodyOrMessage as Record<string, unknown>;
    codeStr = String(obj.code ?? obj.error ?? "").toLowerCase();
    msgStr = String(obj.message ?? obj.error_description ?? "");
  }

  const combined = `${codeStr} ${msgStr}`.toLowerCase();

  if (
    status === 402 ||
    combined.includes("insufficient_credits") ||
    combined.includes("payment_required") ||
    combined.includes("credit") ||
    combined.includes("app_inactive") ||
    combined.includes("not_active") ||
    combined.includes("not active") ||
    combined.includes("inactive") ||
    (status === 403 &&
      (combined.includes("access_denied") ||
        combined.includes("forbidden") ||
        combined.includes("scope") ||
        combined.includes("permission") ||
        combined.includes("api") ||
        combined.trim() === ""))
  ) {
    return {
      code: "api_inactive_or_credits",
      status: status === 402 ? 402 : 403,
      message:
        "Canva API access isn't active or lacks credits yet. Check your app & activate API access credits on A P SCH (Canva Developer Portal), and ensure scopes (design:meta:read, folder:read, profile:read) are enabled.",
    };
  }

  if (status === 401 || combined.includes("invalid_token") || combined.includes("token_expired")) {
    return {
      code: "unauthorized",
      status: 401,
      message: "Your Canva session expired or was revoked. Please reconnect your Canva account.",
    };
  }

  if (status === 429 || combined.includes("too_many_requests") || combined.includes("rate_limit")) {
    return {
      code: "rate_limited",
      status: 429,
      message: "Canva API rate limit reached. Wait a few seconds and try again.",
    };
  }

  if (status === 404 || combined.includes("not_found")) {
    return {
      code: "not_found",
      status: 404,
      message: "Canva folder or design could not be found.",
    };
  }

  return {
    code: "canva_api_error",
    status: status >= 400 ? status : 502,
    message: msgStr.trim() || `Canva request failed with status ${status}.`,
  };
}

function resolveExplicitCategoryOverride(rawCategory: unknown): string | null {
  if (typeof rawCategory !== "string" || !rawCategory.trim()) return null;
  const trimmed = rawCategory.trim();
  const normalized = normalizeMatchText(trimmed);
  const directPreset = VAULT_CATEGORY_PRESETS.find(
    (p) =>
      p.slug === trimmed.toLowerCase() ||
      normalizeMatchText(p.label) === normalized,
  );
  if (directPreset) return directPreset.slug;
  const detected = detectCategorySlug(normalized);
  if (detected !== "assets" || normalized === "assets") {
    return detected;
  }
  return resolveVaultCategory(trimmed).category;
}

function resolveExplicitMonthOverride(
  rawMonth: unknown,
  categorySlug: string,
  nowMs?: number,
): string | null {
  if (typeof rawMonth !== "string" || !rawMonth.trim()) return null;
  const trimmed = rawMonth.trim();
  if (/^(evergreen|\d{4}-(0[1-9]|1[0-2]))$/i.test(trimmed)) {
    return normalizeVaultMonthKey(trimmed);
  }
  return detectMonthKey(normalizeMatchText(trimmed), categorySlug, nowMs);
}

function stableBulkId(canonicalUrl: string, index: number): string {
  let hash = 2166136261;
  for (let i = 0; i < canonicalUrl.length; i += 1) {
    hash ^= canonicalUrl.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `canva-bulk-${(hash >>> 0).toString(36)}-${index}`;
}

function normalizeParsedEntry(
  input: {
    id?: string | null;
    title?: string | null;
    url?: string | null;
    category?: unknown;
    monthKey?: unknown;
    folderPath?: string | string[] | null;
    description?: unknown;
    tags?: unknown;
  },
  index: number,
  seenKeys: Set<string>,
  nowMs?: number,
): CanvaDesignItem | null {
  const rawUrl = typeof input.url === "string" ? input.url.trim() : null;
  const extractedFromUrl = extractCanvaDesignIdFromUrl(rawUrl);
  const explicitId = typeof input.id === "string" ? input.id.trim() : "";
  const rawId =
    CANVA_ID_RE.test(explicitId) || CANVA_SHORT_ID_RE.test(explicitId)
      ? explicitId
      : extractedFromUrl;

  // NEVER rewrite a user-pasted URL: Canva share/edit tokens and /d/<short> links must stay verbatim.
  const canonicalUrl = toCanonicalCanvaDesignUrl(rawId, { edit_url: rawUrl });
  if (!canonicalUrl) return null;

  const dedupeKey = (rawId ?? canonicalUrl).toLowerCase();
  if (seenKeys.has(dedupeKey)) return null;
  seenKeys.add(dedupeKey);

  const cleanTitle =
    typeof input.title === "string" && input.title.trim()
      ? input.title.trim()
      : rawId
        ? `Canva Design ${rawId}`
        : "Canva Design";

  const inferred = inferCanvaVaultMetadata({
    title: cleanTitle,
    folderPath: input.folderPath,
    updatedAtMs: nowMs,
  });

  const explicitCategory = resolveExplicitCategoryOverride(input.category);
  const finalCategoryResolved = resolveVaultCategory(
    explicitCategory ?? inferred.category,
  );
  const explicitMonth = resolveExplicitMonthOverride(
    input.monthKey,
    finalCategoryResolved.category,
    nowMs,
  );
  const finalMonthKey = explicitMonth ?? inferred.monthKey;
  const finalMonthLabel = formatVaultMonthLabel(finalMonthKey);

  const description =
    typeof input.description === "string" && input.description.trim()
      ? input.description.trim()
      : null;
  const tags =
    Array.isArray(input.tags) || typeof input.tags === "string"
      ? sanitizeVaultTags(input.tags)
      : undefined;

  return {
    id: rawId ?? stableBulkId(canonicalUrl, index),
    title: cleanTitle,
    canonicalUrl,
    editUrl: sanitizeCanvaHttpUrl(rawUrl) ?? canonicalUrl,
    viewUrl: null,
    thumbnailUrl: null,
    createdAtMs: null,
    updatedAtMs: nowMs ?? null,
    pageCount: null,
    ownerName: null,
    description,
    tags,
    suggested: {
      category: finalCategoryResolved.category,
      categoryLabel: finalCategoryResolved.categoryLabel,
      monthKey: finalMonthKey,
      monthLabel: finalMonthLabel,
    },
  };
}

function stripTitleSeparators(raw: string): string {
  return raw
    .replace(/^[\s|:\-–—,•*]+/, "")
    .replace(/[\s|:\-–—,]+$/, "")
    .trim();
}

function parseSingleBulkLine(line: string): {
  title: string | null;
  url: string | null;
} {
  const cleanedLine = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();
  if (!cleanedLine) return { title: null, url: null };

  // Support Markdown link syntax: [Title](https://...)
  const mdMatch = cleanedLine.match(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/i);
  if (mdMatch?.[2]) {
    return {
      title: mdMatch[1]?.trim() || null,
      url: mdMatch[2].trim(),
    };
  }

  const match = cleanedLine.match(/https?:\/\/[^\s<>"']+/i);
  let matchedUrl: string | null = null;
  let matchIndex = -1;
  let matchLength = 0;

  if (match && typeof match.index === "number") {
    matchedUrl = match[0].replace(/[),.;\]]+$/, "");
    matchIndex = match.index;
    matchLength = match[0].length;
  } else {
    const bareMatch = cleanedLine.match(
      /(?:www\.)?canva\.com\/(?:design\/[A-Za-z0-9_-]{6,64}|d\/[A-Za-z0-9_-]{4,64})[^\s<>"']*/i,
    );
    if (bareMatch && typeof bareMatch.index === "number") {
      const stripped = bareMatch[0].replace(/[),.;\]]+$/, "");
      matchedUrl = `https://${stripped.startsWith("www.") ? stripped : `www.${stripped}`}`;
      matchIndex = bareMatch.index;
      matchLength = bareMatch[0].length;
    }
  }

  if (!matchedUrl) return { title: null, url: null };

  const before = stripTitleSeparators(cleanedLine.slice(0, matchIndex));
  const after = stripTitleSeparators(cleanedLine.slice(matchIndex + matchLength));
  const title = before || after || null;

  return { title, url: matchedUrl };
}

/**
 * Parses bulk pasted Canva links (line-by-line `Title | url`, `url — Title`, markdown links,
 * or bare URLs) OR JSON arrays of objects (`[{ title?, url?, id?, category?, monthKey?, description?, tags? }]`),
 * normalizing permanent canonical Canva URLs (`https://www.canva.com/design/{id}/edit`),
 * deduplicating by extracted design ID / URL, and auto-classifying each via `inferCanvaVaultMetadata`.
 */
export function parseCanvaBulkInput(
  raw: string,
  opts?: { folderHint?: string; nowMs?: number },
): CanvaBulkParseResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { items: [], skippedCount: 0, format: "empty" };
  }

  const seenKeys = new Set<string>();
  const items: CanvaDesignItem[] = [];
  let skippedCount = 0;

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      let rawEntries: unknown[] | null = null;
      if (Array.isArray(parsed)) {
        rawEntries = parsed;
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.items)) rawEntries = obj.items;
        else if (Array.isArray(obj.designs)) rawEntries = obj.designs;
        else if (obj.url || obj.id || obj.canonicalUrl || obj.edit_url || obj.editUrl) {
          rawEntries = [obj];
        }
      }

      if (rawEntries) {
        rawEntries.forEach((entry, idx) => {
          if (!entry || typeof entry !== "object") {
            skippedCount += 1;
            return;
          }
          const rec = entry as Record<string, unknown>;
          const urlsObj =
            rec.urls && typeof rec.urls === "object"
              ? (rec.urls as Record<string, unknown>)
              : null;
          const urlCandidate =
            rec.url ??
            rec.canonicalUrl ??
            rec.editUrl ??
            rec.edit_url ??
            rec.viewUrl ??
            rec.view_url ??
            rec.link ??
            urlsObj?.edit_url ??
            urlsObj?.view_url;

          const item = normalizeParsedEntry(
            {
              id: typeof rec.id === "string" ? rec.id : null,
              title: typeof rec.title === "string" ? rec.title : null,
              url: typeof urlCandidate === "string" ? urlCandidate : null,
              category: rec.category ?? rec.categoryLabel,
              monthKey: rec.monthKey ?? rec.month,
              folderPath:
                typeof rec.folderPath === "string" || Array.isArray(rec.folderPath)
                  ? (rec.folderPath as string | string[])
                  : opts?.folderHint,
              description: rec.description,
              tags: rec.tags,
            },
            idx,
            seenKeys,
            opts?.nowMs,
          );
          if (item) {
            items.push(item);
          } else {
            skippedCount += 1;
          }
        });
        return { items, skippedCount, format: "json" };
      }
    } catch {
      // Fall back to line-by-line parser when input isn't valid JSON.
    }
  }

  const lines = trimmed.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const clean = line.trim();
    if (!clean) return;
    const { title, url } = parseSingleBulkLine(clean);
    if (!url) {
      skippedCount += 1;
      return;
    }
    const item = normalizeParsedEntry(
      {
        title,
        url,
        folderPath: opts?.folderHint,
      },
      idx,
      seenKeys,
      opts?.nowMs,
    );
    if (item) {
      items.push(item);
    } else {
      skippedCount += 1;
    }
  });

  return { items, skippedCount, format: "lines" };
}
