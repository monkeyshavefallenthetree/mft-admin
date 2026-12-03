/**
 * Pure isomorphic bilingual (Arabic <-> English) normalization, phonetic matching,
 * studio role/specialty resolution, and relative date-range parsing.
 *
 * Zero server-only or Node imports so both client report builders and server AI
 * tools/resolvers share the exact same matching behavior.
 */

const ARABIC_INDIC_DIGIT_MAP: Record<string, string> = {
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
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
};

const ARABIC_NUMBER_WORDS: Record<string, number> = {
  واحد: 1,
  يومين: 2,
  اتنين: 2,
  اثنين: 2,
  تلات: 3,
  تلاته: 3,
  ثلاث: 3,
  ثلاثه: 3,
  اربع: 4,
  اربعه: 4,
  خمس: 5,
  خمسه: 5,
  ست: 6,
  سته: 6,
  سبع: 7,
  سبعه: 7,
  تمن: 8,
  تمان: 8,
  تمانيه: 8,
  ثمان: 8,
  ثمانيه: 8,
  تسع: 9,
  تسعه: 9,
  عشر: 10,
  عشره: 10,
  خمستاشر: 15,
  عشرين: 20,
  تلاتين: 30,
  ثلاثين: 30,
};

export interface ParsedDateRange {
  fromDate: string;
  toDate: string;
  lastDays?: number;
  label: string;
}

export interface RoleSpecialtyMatch {
  canonicalRole: string;
  departmentHints: string[];
  aliases: string[];
}

const ROLE_SPECIALTY_TABLE: RoleSpecialtyMatch[] = [
  {
    canonicalRole: "Media Buyer",
    departmentHints: ["marketing"],
    aliases: [
      "media buyer",
      "mediabuyer",
      "media buying",
      "performance marketing",
      "paid media",
      "paid ads",
      "meta ads",
      "google ads",
      "tiktok ads",
      "ads specialist",
      "ميديا باير",
      "الميديا باير",
      "المديا باير",
      "ميديا باينج",
      "وسيط اعلاني",
      "الوسيط الاعلامي",
      "اعلانات مموله",
      "اعلانات",
      "باير",
    ],
  },
  {
    canonicalRole: "Graphic Designer",
    departmentHints: ["design"],
    aliases: [
      "graphic designer",
      "senior designer",
      "junior designer",
      "designer",
      "visual designer",
      "branding",
      "art director",
      "illustrator",
      "مصمم",
      "جرافيك",
      "جرافيك ديزاينر",
      "ديزاينر",
      "الديزاينر",
      "تصميم",
    ],
  },
  {
    canonicalRole: "Video Editor",
    departmentHints: ["video", "production"],
    aliases: [
      "video editor",
      "motion designer",
      "motion graphics",
      "videographer",
      "photographer",
      "reels editor",
      "editor",
      "مونتير",
      "مونتاج",
      "فيديو اديتور",
      "موشن",
      "مصور",
      "انتاج",
    ],
  },
  {
    canonicalRole: "Content & Copywriter",
    departmentHints: ["content", "social", "marketing"],
    aliases: [
      "copywriter",
      "content writer",
      "content creator",
      "social media",
      "moderator",
      "script writer",
      "captions",
      "كوبيرايتر",
      "كاتب محتوى",
      "كونتنت",
      "كابشن",
      "سكريبت",
      "سوشيال ميديا",
    ],
  },
  {
    canonicalRole: "Web / Tech Developer",
    departmentHints: ["web", "tech", "development"],
    aliases: [
      "web developer",
      "developer",
      "frontend",
      "backend",
      "full stack",
      "seo specialist",
      "مطور",
      "برمجه",
      "ويب",
    ],
  },
  {
    canonicalRole: "Account Manager",
    departmentHints: ["management", "marketing", "operations"],
    aliases: [
      "account manager",
      "أكونت مانجر",
      "اكونت مانجر",
      "اكاونت مانجر",
      "الاكاونت مانجر",
      "اكاونت مانجرز",
    ],
  },
];

export function normalizeDigits(input: string): string {
  return String(input || "").replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_DIGIT_MAP[ch] ?? ch);
}

/**
 * Normalize bilingual Arabic + English text for reliable comparison.
 * - Converts Arabic-Indic digits to ASCII digits
 * - Unifies Alef variants, Ta Marbuta -> Ha, Alef Maksura -> Ya
 * - Strips Arabic diacritics/tatweel
 * - Replaces non-word punctuation with single spaces and lowercases
 */
export function normalizeBilingualText(text: string): string {
  const digits = normalizeDigits(text);
  return digits
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ARABIC_TO_LATIN_CHAR: Record<string, string> = {
  ا: "a",
  أ: "a",
  إ: "a",
  آ: "a",
  ٱ: "a",
  ء: "a",
  ؤ: "o",
  ئ: "y",
  ب: "b",
  ت: "t",
  ث: "s",
  ج: "g",
  ح: "h",
  خ: "k",
  د: "d",
  ذ: "z",
  ر: "r",
  ز: "z",
  س: "s",
  ش: "sh",
  ص: "s",
  ض: "d",
  ط: "t",
  ظ: "z",
  ع: "a",
  غ: "g",
  ف: "f",
  ق: "k",
  ك: "k",
  ل: "l",
  م: "m",
  ن: "n",
  ه: "h",
  ة: "a",
  و: "o",
  ي: "y",
  ى: "y",
};

function tokenToPhoneticSkeleton(rawToken: string): string {
  if (!rawToken) return "";
  // Numeric tokens preserve exact digits
  if (/^\d+$/.test(rawToken)) return rawToken;

  let token = rawToken;
  // Strip Egyptian/Arabic definite article "ال" on multi-char Arabic words
  if (/^[\u0600-\u06FF]+$/.test(token) && token.length >= 4 && token.startsWith("ال")) {
    token = token.slice(2);
  }

  // Transliterate Arabic characters to Latin approximations
  let latin = "";
  for (const ch of token) {
    latin += ARABIC_TO_LATIN_CHAR[ch] ?? ch;
  }

  // Strip English/Arabic "el-" / "al-" article only on long loanwords (e.g. elshuwihy <-> الشويحي)
  if (latin.length >= 6 && (latin.startsWith("el") || latin.startsWith("al"))) {
    latin = latin.slice(2);
  }

  // Phonetic equivalences shared by Arabic transliteration & English spelling:
  // v/f/ph -> f, p/b -> b, z -> s (handles -s vs -ز like Makers/ميكرز), c before e/i/y -> s else k,
  // q -> k, j -> g, gh -> g, kh -> k, th -> s, sh -> marker \u0001, ch -> marker \u0002, x -> ks
  latin = latin
    .replace(/ph/g, "f")
    .replace(/gh/g, "g")
    .replace(/kh/g, "k")
    .replace(/sh/g, "\u0001")
    .replace(/ch/g, "\u0002")
    .replace(/th/g, "s")
    .replace(/qu/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/q/g, "k")
    .replace(/v/g, "f")
    .replace(/p/g, "b")
    .replace(/j/g, "g")
    .replace(/z/g, "s")
    .replace(/x/g, "ks")
    .replace(/w/g, "o");

  // Drop internal vowels (a,e,i,o,u,y) while keeping a leading vowel when present so words like
  // "amplify" <-> "امبليفاي" and "esraa" <-> "اسراء" stay aligned, then collapse repeated letters.
  const firstChar = latin[0] ?? "";
  const rest = latin.slice(1).replace(/[aeiouy]+/g, "");
  const combined = (/[aeiouy]/.test(firstChar) ? "a" + rest : firstChar + rest).replace(/(.)\1+/g, "$1");
  return combined
    .replace(/\u0001/g, "sh")
    .replace(/\u0002/g, "ch")
    .toLowerCase();
}

/**
 * Convert a bilingual phrase into consonant-focused phonetic skeletons (one per token
 * plus concatenated full form) so Egyptian Arabic phonetic spelling matches English names.
 */
export function toPhoneticSkeleton(text: string): string {
  const norm = normalizeBilingualText(text);
  if (!norm) return "";
  return norm
    .split(" ")
    .map(tokenToPhoneticSkeleton)
    .filter(Boolean)
    .join(" ");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesDirectToken(hayNorm: string, hayTokens: string[], token: string): boolean {
  if (/^\d+$/.test(token)) {
    return hayTokens.includes(token) || new RegExp(`(?:^|\\s)${escapeRegex(token)}(?:$|\\s)`).test(hayNorm);
  }
  if (token.length <= 3) {
    // Prevent "arc" from matching "search" or "marketing"
    return hayTokens.some((ht) => ht === token || (ht.startsWith(token) && token.length === 3 && ht.length <= 5));
  }
  return hayNorm.includes(token);
}

/**
 * Bilingual fuzzy match supporting:
 * 1. Normalized Arabic + English substring & token matching (with short-token boundary protection)
 * 2. Phonetic transliteration skeleton matching (e.g. "الموني ميكرز" <-> "Money Makers",
 *    "بصلتي" <-> "Boslaty", "سيلك ميدو" <-> "Silk Meadow", "محمد الشويحي" <-> "Mohamed Elshuwihy",
 *    "سيلفيا" <-> "sylvia", "جرافيك" <-> "graphic")
 */
export function bilingualFuzzyMatch(haystack: string, needle: string): boolean {
  const nNorm = normalizeBilingualText(needle);
  if (!nNorm) return true;
  const hNorm = normalizeBilingualText(haystack);
  if (!hNorm) return false;

  if (nNorm.length <= 3 && !nNorm.includes(" ")) {
    const hTokens = hNorm.split(" ");
    if (matchesDirectToken(hNorm, hTokens, nNorm)) return true;
  } else if (hNorm.includes(nNorm)) {
    return true;
  }

  const hTokens = hNorm.split(" ").filter(Boolean);
  const nTokens = nNorm.split(" ").filter((t) => t.length >= 2);
  if (nTokens.length === 0) return hNorm.includes(nNorm);

  if (nTokens.every((t) => matchesDirectToken(hNorm, hTokens, t))) {
    return true;
  }

  // Phonetic Arabic <-> English fallback
  const hSkelTokens = hTokens.map(tokenToPhoneticSkeleton).filter(Boolean);
  const hSkelJoined = hSkelTokens.join("");

  const nSkelTokens = nTokens.map(tokenToPhoneticSkeleton).filter((s) => s.length >= 2);
  if (nSkelTokens.length === 0) return false;

  const nSkelJoined = nSkelTokens.join("");
  if (nSkelJoined.length >= 4 && hSkelJoined.includes(nSkelJoined)) {
    return true;
  }

  // Require every needle token (of phonetic len >= 2) to align with at least one haystack phonetic token
  return nSkelTokens.every((ns) => {
    if (ns.length <= 2) {
      return hSkelTokens.some((hs) => hs === ns || (ns.length === 2 && hs.startsWith(ns) && /^\d+$/.test(ns)));
    }
    return hSkelTokens.some((hs) => hs.includes(ns) || (hs.length >= 4 && ns.includes(hs)));
  });
}

/**
 * Score how strongly a bilingual needle matches a haystack (0 = no match, higher = better).
 * Useful when picking the best matching project or worker out of multiple candidates.
 */
export function scoreBilingualMatch(haystack: string, needle: string): number {
  const nNorm = normalizeBilingualText(needle);
  const hNorm = normalizeBilingualText(haystack);
  if (!nNorm || !hNorm) return 0;

  if (hNorm === nNorm) return 100;
  if (hNorm.includes(nNorm) && nNorm.length >= 4) return 85 + Math.min(10, nNorm.length);

  if (!bilingualFuzzyMatch(haystack, needle)) return 0;

  const hTokens = hNorm.split(" ").filter(Boolean);
  const nTokens = nNorm.split(" ").filter((t) => t.length >= 2);
  let directHits = 0;
  for (const t of nTokens) {
    if (matchesDirectToken(hNorm, hTokens, t)) directHits += 1;
  }
  const hSkel = toPhoneticSkeleton(haystack).replace(/\s+/g, "");
  const nSkel = toPhoneticSkeleton(needle).replace(/\s+/g, "");
  const nSkelTokens = nTokens.map(tokenToPhoneticSkeleton).filter((s) => s.length >= 2);
  const skelBoost =
    nSkel && hSkel === nSkel ? 25 : nSkel.length >= 4 && hSkel.includes(nSkel) ? 18 : 0;

  return 40 + directHits * 10 + nSkelTokens.length * 10 + skelBoost;
}

/**
 * Extract studio roles / specialties mentioned in English or Egyptian Arabic
 * (e.g. "Assigned Media Buyer", "الميديا باير", "Graphic Designer", "مصمم جرافيك").
 */
export function matchRoleKeywords(text: string): RoleSpecialtyMatch[] {
  const norm = normalizeBilingualText(text);
  if (!norm) return [];

  const matches: RoleSpecialtyMatch[] = [];
  for (const entry of ROLE_SPECIALTY_TABLE) {
    const matched = entry.aliases.some((alias) => {
      const aNorm = normalizeBilingualText(alias);
      if (!aNorm) return false;
      if (aNorm.length <= 3) {
        return norm.split(" ").includes(aNorm);
      }
      return norm.includes(aNorm);
    });
    if (matched) {
      matches.push(entry);
    }
  }
  return matches;
}

export function workerHasRequestedRole(
  worker: { role?: string; department?: string; specialties?: string[]; skills?: string[] },
  requestedRoles: RoleSpecialtyMatch[],
): boolean {
  if (requestedRoles.length === 0) return false;
  const profileParts = [
    worker.role ?? "",
    worker.department ?? "",
    ...(worker.specialties ?? []),
    ...(worker.skills ?? []),
  ];
  const profileText = profileParts.join(" ").trim();
  if (!profileText) return false;
  const profileNorm = normalizeBilingualText(profileText);

  for (const req of requestedRoles) {
    const reqNorm = normalizeBilingualText(req.canonicalRole);
    if (profileNorm.includes(reqNorm)) return true;
    for (const alias of req.aliases) {
      const aNorm = normalizeBilingualText(alias);
      if (aNorm.length >= 4 && profileNorm.includes(aNorm)) return true;
    }
  }
  return false;
}

/**
 * Pure UTC calendar date shift on YYYY-MM-DD (no runtime local timezone drift).
 */
export function shiftYmd(ymd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return ymd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Parse natural bilingual date filters from user prompts or voice transcripts:
 * - "آخر 10 أيام" / "اخر 10 ايام" / "آخر 10 تيم" (STT slip) / "آخر عشر أيام"
 * - "last 10 days" / "past 7 days" / "within 14 days"
 * - "النهارده" / "اليوم" / "today"
 * - "امبارح" / "امس" / "yesterday"
 * - "آخر أسبوع" / "last week" / "آخر أسبوعين" / "last 2 weeks"
 * - "الشهر ده" / "هذا الشهر" / "this month" / "آخر شهر" / "last month"
 * - Explicit ranges: "2026-11-01 to 2026-11-15" / "من 2026-11-01 لـ 2026-11-15"
 */
export function parseDateRangeFromText(text: string, todayYmd: string): ParsedDateRange | null {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(todayYmd)) return null;

  const digitsNorm = normalizeDigits(text);
  // 1. Explicit YYYY-MM-DD range
  const explicitRange =
    /(\d{4}-\d{2}-\d{2})\s*(?:to|until|through|thru|even|حتى|الي|إلى|لـ|ل|[-–])\s*(\d{4}-\d{2}-\d{2})/i.exec(
      digitsNorm,
    );
  if (explicitRange) {
    const a = explicitRange[1];
    const b = explicitRange[2];
    const [fromDate, toDate] = a <= b ? [a, b] : [b, a];
    return {
      fromDate,
      toDate,
      label: `${fromDate} → ${toDate}`,
    };
  }

  const norm = normalizeBilingualText(text);
  if (!norm) return null;

  // 2. Numeric "last N days" / "آخر N أيام" (including Egyptian Whisper slip "تيم" for "أيام")
  const numericEn = /\b(?:last|past|within|recent)\s+(\d{1,3})\s+days?\b/i.exec(norm);
  if (numericEn) {
    const n = Math.min(365, Math.max(1, Number(numericEn[1])));
    return {
      fromDate: shiftYmd(todayYmd, -(n - 1)),
      toDate: todayYmd,
      lastDays: n,
      label: `Last ${n} day${n === 1 ? "" : "s"}`,
    };
  }

  const numericAr =
    /(?:اخر|خلال|في اخر|علي مدار|من)\s+(\d{1,3})\s+(?:ايام|يوم|تيم|ايام اللي فاتو|ايام فاتت)/i.exec(norm);
  if (numericAr) {
    const n = Math.min(365, Math.max(1, Number(numericAr[1])));
    return {
      fromDate: shiftYmd(todayYmd, -(n - 1)),
      toDate: todayYmd,
      lastDays: n,
      label: `Last ${n} day${n === 1 ? "" : "s"}`,
    };
  }

  // 3. Spoken Arabic number-word days ("آخر عشر أيام", "آخر يومين", "آخر خمس أيام")
  const wordArMatch =
    /(?:اخر|خلال)\s+([\u0600-\u06FF]+)\s*(?:ايام|يوم|تيم)?/i.exec(norm);
  if (wordArMatch) {
    const word = wordArMatch[1];
    const wordVal = ARABIC_NUMBER_WORDS[word];
    if (wordVal) {
      const n = Math.min(365, Math.max(1, wordVal));
      return {
        fromDate: shiftYmd(todayYmd, -(n - 1)),
        toDate: todayYmd,
        lastDays: n,
        label: `Last ${n} day${n === 1 ? "" : "s"}`,
      };
    }
  }
  if (/(?:اخر|خلال)\s+يومين\b/.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -1),
      toDate: todayYmd,
      lastDays: 2,
      label: "Last 2 days",
    };
  }

  // 4. Weeks ("last 2 weeks", "آخر أسبوعين", "last week", "آخر أسبوع")
  const enWeeks = /\b(?:last|past)\s+(\d{1,2})\s+weeks?\b/i.exec(norm);
  if (enWeeks) {
    const n = Math.min(365, Math.max(1, Number(enWeeks[1]) * 7));
    return {
      fromDate: shiftYmd(todayYmd, -(n - 1)),
      toDate: todayYmd,
      lastDays: n,
      label: `Last ${n} days`,
    };
  }
  if (/(?:اخر|خلال)\s+اسبوعين\b/.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -13),
      toDate: todayYmd,
      lastDays: 14,
      label: "Last 14 days",
    };
  }
  if (/\b(?:last|past)\s+week\b/.test(norm) || /(?:اخر|خلال)\s+اسبوع\b/.test(norm) || /الاسبوع اللي فات/.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -6),
      toDate: todayYmd,
      lastDays: 7,
      label: "Last 7 days",
    };
  }

  // 5. Months ("this month", "الشهر ده", "هذا الشهر", "last month", "آخر شهر")
  if (/\bthis\s+month\b/.test(norm) || /(?:الشهر ده|هذا الشهر|الشهر الحالي)/.test(norm)) {
    return {
      fromDate: `${todayYmd.slice(0, 7)}-01`,
      toDate: todayYmd,
      label: `This month (${todayYmd.slice(0, 7)})`,
    };
  }
  if (/\b(?:last|past)\s+month\b/.test(norm) || /(?:اخر شهر|الشهر اللي فات)/.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -29),
      toDate: todayYmd,
      lastDays: 30,
      label: "Last 30 days",
    };
  }

  // 6. Yesterday / Today
  if (/\byesterday\b/.test(norm) || /\b(?:امبارح|امس)\b/.test(norm)) {
    const yest = shiftYmd(todayYmd, -1);
    return {
      fromDate: yest,
      toDate: yest,
      lastDays: 1,
      label: `Yesterday (${yest})`,
    };
  }
  if (/\btoday\b/.test(norm) || /(?:النهارده|النهاردة|اليوم)/.test(norm)) {
    return {
      fromDate: todayYmd,
      toDate: todayYmd,
      lastDays: 1,
      label: `Today (${todayYmd})`,
    };
  }

  return null;
}

export interface ResolvedReportDateWindow {
  fromDate: string;
  toDate: string;
  label: string;
}

export function resolveReportDateWindow(
  draft: {
    period?: string;
    lastDays?: number;
    startDate?: string;
    endDate?: string;
    title?: string;
  },
  todayYmd: string,
): ResolvedReportDateWindow | null {
  const parseYmd = (val: unknown): string | null =>
    typeof val === "string" && /^\d{4}-\d{2}-\d{2}/.test(val.trim()) ? val.trim().slice(0, 10) : null;

  const start = parseYmd(draft.startDate);
  const end = parseYmd(draft.endDate);
  if (start || end) {
    const fromDate = start ?? shiftYmd(end!, -29);
    const toDate = end ?? todayYmd;
    const [a, b] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];
    return { fromDate: a, toDate: b, label: `${a} → ${b}` };
  }
  if (typeof draft.lastDays === "number" && Number.isFinite(draft.lastDays) && draft.lastDays >= 1) {
    const n = Math.min(365, Math.floor(draft.lastDays));
    const fromDate = shiftYmd(todayYmd, -(n - 1));
    return { fromDate, toDate: todayYmd, label: `Last ${n} day${n === 1 ? "" : "s"}` };
  }
  if (draft.period === "today") {
    return { fromDate: todayYmd, toDate: todayYmd, label: "Today" };
  }
  if (draft.period === "week") {
    return { fromDate: shiftYmd(todayYmd, -6), toDate: todayYmd, label: "Last 7 days" };
  }
  if (draft.period === "month") {
    return { fromDate: `${todayYmd.slice(0, 7)}-01`, toDate: todayYmd, label: "This month" };
  }
  if (draft.period !== "all" && draft.title) {
    const parsed = parseDateRangeFromText(draft.title, todayYmd);
    if (parsed) {
      return { fromDate: parsed.fromDate, toDate: parsed.toDate, label: parsed.label };
    }
  }
  return null;
}

export function filterTasksByDateWindow<
  T extends { activityDates: string[]; activityYmd: string; dueYmd: string },
>(tasks: T[], window: ResolvedReportDateWindow | null): T[] {
  if (!window) return tasks;
  return tasks.filter((t) => {
    const candidates =
      t.activityDates.length > 0 ? t.activityDates : t.dueYmd !== "—" ? [t.dueYmd] : [];
    return candidates.some((d) => d >= window.fromDate && d <= window.toDate);
  });
}
