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

const NAMED_MONTH_MAP: Record<string, number> = {
  // Arabic (normalized: أ/إ/آ -> ا, ة -> ه)
  يناير: 1,
  فبراير: 2,
  مارس: 3,
  ابريل: 4,
  مايو: 5,
  يونيو: 6,
  يونيه: 6,
  يوليو: 7,
  يوليه: 7,
  اغسطس: 8,
  سبتمبر: 9,
  اكتوبر: 10,
  نوفمبر: 11,
  ديسمبر: 12,
  // English
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTH_NAME_ALTERNATION = Object.keys(NAMED_MONTH_MAP)
  .sort((a, b) => b.length - a.length)
  .join("|");

function toValidatedYmd(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.toISOString().slice(0, 10);
}

function resolveDayMonthRange(
  day1: number,
  month1: number,
  explicitYear1: number | undefined,
  day2: number,
  month2: number,
  explicitYear2: number | undefined,
  todayYmd: string,
): ParsedDateRange | null {
  const todayYear = Number(todayYmd.slice(0, 4));
  const y2 = explicitYear2 ?? explicitYear1 ?? todayYear;
  let y1 = explicitYear1 ?? y2;

  if (!explicitYear1 && !explicitYear2 && (month1 > month2 || (month1 === month2 && day1 > day2))) {
    y1 = y2 - 1;
  }

  let fromDate = toValidatedYmd(y1, month1, day1);
  let toDate = toValidatedYmd(y2, month2, day2);
  if (!fromDate || !toDate) return null;

  const futureCutoff = shiftYmd(todayYmd, 14);
  if (!explicitYear1 && !explicitYear2 && toDate > futureCutoff) {
    const shiftedFrom = toValidatedYmd(y1 - 1, month1, day1);
    const shiftedTo = toValidatedYmd(y2 - 1, month2, day2);
    if (shiftedFrom && shiftedTo) {
      fromDate = shiftedFrom;
      toDate = shiftedTo;
    }
  }

  const [a, b] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];
  return {
    fromDate: a,
    toDate: b,
    label: `${a} → ${b}`,
  };
}

function resolveFullMonthRange(
  month: number,
  explicitYear: number | undefined,
  todayYmd: string,
): ParsedDateRange | null {
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  const todayYear = Number(todayYmd.slice(0, 4));
  let year = explicitYear ?? todayYear;
  let start = toValidatedYmd(year, month, 1);
  if (!start) return null;

  if (!explicitYear && start > shiftYmd(todayYmd, 14)) {
    year -= 1;
    start = toValidatedYmd(year, month, 1);
    if (!start) return null;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = toValidatedYmd(year, month, lastDay);
  if (!end) return null;
  const clampedEnd = end > todayYmd && year === todayYear && month === Number(todayYmd.slice(5, 7)) ? todayYmd : end;
  return {
    fromDate: start,
    toDate: clampedEnd,
    label: `${start} → ${clampedEnd}`,
  };
}

/**
 * Parse natural bilingual date filters from user prompts or voice transcripts:
 * - "من 25 شهر 10 لحد 25 شهر 11" / "من 25/10 لحد 25/11" / "من 25 أكتوبر إلى 25 نوفمبر"
 * - "from Oct 25 to Nov 25" / "25 Oct - 25 Nov" / "شهر 11" / "in November"
 * - "آخر 10 أيام" / "اخر 10 ايام" / "آخر 10 تيم" (STT slip) / "آخر عشر أيام"
 * - "last 10 days" / "past 7 days" / "within 14 days"
 * - "النهارده" / "اليوم" / "today" / "امبارح" / "yesterday"
 * - "آخر أسبوع" / "last week" / "الشهر ده" / "this month" / "آخر شهر" / "last month"
 * - Explicit ranges: "2026-11-01 to 2026-11-15" / "من 2026-11-01 لـ 2026-11-15"
 */
export function parseDateRangeFromText(text: string, todayYmd: string): ParsedDateRange | null {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(todayYmd)) return null;

  const digitsNorm = normalizeDigits(text);
  // 1. Explicit YYYY-MM-DD range
  const explicitRange =
    /(\d{4}-\d{2}-\d{2})\s*(?:to|until|through|thru|even|حتى|الي|إلى|لحد|لـ|ل|[-–→])\s*(\d{4}-\d{2}-\d{2})/i.exec(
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

  // 1b. Day + "شهر" + MonthNumber ranges ("من 25 شهر 10 لحد 25 شهر 11")
  const dayShahrRangeRe =
    /(?:يوم\s+)?(\d{1,2})\s*(?:في\s+)?(?:من\s+)?(?:شهر|الشهر)\s*(\d{1,2})(?:\s*(?:سنه)?\s*(\d{4}))?\s*(?:حتى|الي|لحد|ل|[-–]|to|until|through)\s*(?:يوم\s+)?(\d{1,2})\s*(?:في\s+)?(?:من\s+)?(?:شهر|الشهر)\s*(\d{1,2})(?:\s*(?:سنه)?\s*(\d{4}))?/i;
  const dayShahrMatch = dayShahrRangeRe.exec(norm);
  if (dayShahrMatch) {
    const res = resolveDayMonthRange(
      Number(dayShahrMatch[1]),
      Number(dayShahrMatch[2]),
      dayShahrMatch[3] ? Number(dayShahrMatch[3]) : undefined,
      Number(dayShahrMatch[4]),
      Number(dayShahrMatch[5]),
      dayShahrMatch[6] ? Number(dayShahrMatch[6]) : undefined,
      todayYmd,
    );
    if (res) return res;
  }

  // 1c. Numeric DD/MM or DD-MM ranges ("من 25/10 لحد 25/11", "men 25/10 l7ad 25/11", "25/10/2026 - 25/11/2026")
  const slashRangeRe =
    /(?<!\d)(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?\s*(?:حتى|الى|إلى|لحد|لـ|ل|[-–]|to|until|through|l7ad|lhad|le7ad)\s*(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?(?!\d)/i;
  const slashMatch = slashRangeRe.exec(digitsNorm);
  if (slashMatch) {
    const res = resolveDayMonthRange(
      Number(slashMatch[1]),
      Number(slashMatch[2]),
      slashMatch[3] ? Number(slashMatch[3]) : undefined,
      Number(slashMatch[4]),
      Number(slashMatch[5]),
      slashMatch[6] ? Number(slashMatch[6]) : undefined,
      todayYmd,
    );
    if (res) return res;
  }

  // 1d. Named month ranges ("من 25 أكتوبر إلى 25 نوفمبر", "from Oct 25 to Nov 25", "25 Oct - 25 Nov")
  const namedPoint = `(?:(?:يوم\\s+)?(\\d{1,2})\\s+(?:من\\s+)?(${MONTH_NAME_ALTERNATION})|(${MONTH_NAME_ALTERNATION})\\s+(\\d{1,2}))(?:\\s*,?\\s*(\\d{4}))?`;
  const namedRangeRe = new RegExp(
    `${namedPoint}\\s*(?:حتى|الي|لحد|ل|[-–]|to|until|through)\\s*${namedPoint}`,
    "i",
  );
  const namedMatch = namedRangeRe.exec(norm);
  if (namedMatch) {
    const d1 = Number(namedMatch[1] || namedMatch[4]);
    const m1 = NAMED_MONTH_MAP[(namedMatch[2] || namedMatch[3] || "").toLowerCase()];
    const y1 = namedMatch[5] ? Number(namedMatch[5]) : undefined;
    const d2 = Number(namedMatch[6] || namedMatch[9]);
    const m2 = NAMED_MONTH_MAP[(namedMatch[7] || namedMatch[8] || "").toLowerCase()];
    const y2 = namedMatch[10] ? Number(namedMatch[10]) : undefined;
    if (m1 && m2) {
      const res = resolveDayMonthRange(d1, m1, y1, d2, m2, y2, todayYmd);
      if (res) return res;
    }
  }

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

  // 2b. Franco-Arabic numeric day ranges ("a5er 10 days", "akher 10 ayam", "el 10 ayam ely fato")
  const francoNumeric =
    /\b(?:a5er|akher|akhr|a5r|5elal|khelal|fel|fe)\s+(\d{1,3})\s*(?:days?|d|ayam|ayyam|youm|yom|iom)\b/i.exec(
      norm,
    ) ??
    /\b(?:el\s+)?(\d{1,3})\s+(?:days?|ayam|ayyam)\s+(?:ely\s+fat[ou]?|elli\s+fat[ou]?|fatet|ago)\b/i.exec(
      norm,
    );
  if (francoNumeric) {
    const n = Math.min(365, Math.max(1, Number(francoNumeric[1])));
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
  if (/(?:اخر|خلال)\s+اسبوعين\b/.test(norm) || /\b(?:a5er|akher|akhr|5elal|khelal)\s+esbo3e?n\b/i.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -13),
      toDate: todayYmd,
      lastDays: 14,
      label: "Last 14 days",
    };
  }
  if (
    /\b(?:last|past)\s+week\b/.test(norm) ||
    /(?:اخر|خلال)\s+اسبوع\b/.test(norm) ||
    /الاسبوع اللي فات/.test(norm) ||
    /\b(?:a5er|akher|akhr|5elal|khelal)\s+(?:esbo3|osbo3|osbou3)\b/i.test(norm) ||
    /\b(?:el\s+)?(?:esbo3|osbo3|osbou3)\s+(?:el(?:ly|li)\s+fat|da)\b/i.test(norm)
  ) {
    return {
      fromDate: shiftYmd(todayYmd, -6),
      toDate: todayYmd,
      lastDays: 7,
      label: "Last 7 days",
    };
  }

  // 5. Months ("this month", "الشهر ده", "هذا الشهر", "last month", "آخر شهر", Franco-Arabic)
  if (
    /\bthis\s+month\b/.test(norm) ||
    /(?:الشهر ده|هذا الشهر|الشهر الحالي)/.test(norm) ||
    /\b(?:el\s+)?shahr\s+(?:da|dah|el\s*7aly|el\s*haly)\b/i.test(norm)
  ) {
    return {
      fromDate: `${todayYmd.slice(0, 7)}-01`,
      toDate: todayYmd,
      label: `This month (${todayYmd.slice(0, 7)})`,
    };
  }
  if (
    /\b(?:last|past)\s+month\b/.test(norm) ||
    /(?:اخر شهر|الشهر اللي فات)/.test(norm) ||
    /\b(?:a5er|akher|akhr)\s+shahr\b/i.test(norm) ||
    /\b(?:el\s+)?shahr\s+el(?:ly|li)\s+fat\b/i.test(norm)
  ) {
    return {
      fromDate: shiftYmd(todayYmd, -29),
      toDate: todayYmd,
      lastDays: 30,
      label: "Last 30 days",
    };
  }

  // 5b. Single explicit month ("شهر 11", "شهر نوفمبر", "في اكتوبر", "in November")
  const singleShahrNum = /(?<!\d\s+)(?:شهر|الشهر)\s+(\d{1,2})(?:\s*(?:سنه)?\s*(\d{4}))?\b/.exec(norm);
  if (singleShahrNum) {
    const m = Number(singleShahrNum[1]);
    const y = singleShahrNum[2] ? Number(singleShahrNum[2]) : undefined;
    const res = resolveFullMonthRange(m, y, todayYmd);
    if (res) return res;
  }
  const singleNamedMonth = new RegExp(
    `(?:في|خلال|شهر|الشهر|for|in|during|month(?:\\s+of)?)\\s+(${MONTH_NAME_ALTERNATION})(?:\\s+(\\d{4}))?(?:\\s|$)`,
    "i",
  ).exec(norm);
  if (singleNamedMonth) {
    const m = NAMED_MONTH_MAP[singleNamedMonth[1].toLowerCase()];
    const y = singleNamedMonth[2] ? Number(singleNamedMonth[2]) : undefined;
    if (m) {
      const res = resolveFullMonthRange(m, y, todayYmd);
      if (res) return res;
    }
  }

  // 6. Yesterday / Today
  if (/\byesterday\b/.test(norm) || /\b(?:امبارح|امس)\b/.test(norm) || /\b(?:embare7|embareh|imbare7|imbareh)\b/i.test(norm)) {
    const yest = shiftYmd(todayYmd, -1);
    return {
      fromDate: yest,
      toDate: yest,
      lastDays: 1,
      label: `Yesterday (${yest})`,
    };
  }
  if (/\btoday\b/.test(norm) || /(?:النهارده|النهاردة|اليوم)/.test(norm) || /\b(?:el\s*naharda|elnaharda|naharda)\b/i.test(norm)) {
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
  T extends {
    status?: string;
    completedYmd?: string | null;
    activityDates: string[];
    activityYmd: string;
    dueYmd: string;
  },
>(tasks: T[], window: ResolvedReportDateWindow | null): T[] {
  if (!window) return tasks;
  return tasks.filter((t) => {
    const candidates =
      t.status === "completed"
        ? t.completedYmd
          ? [t.completedYmd]
          : t.activityYmd && t.activityYmd !== "—"
            ? [t.activityYmd]
            : t.dueYmd && t.dueYmd !== "—"
              ? [t.dueYmd]
              : []
        : t.activityDates.length > 0
          ? t.activityDates
          : t.dueYmd && t.dueYmd !== "—"
            ? [t.dueYmd]
            : [];
    return candidates.some((d) => d >= window.fromDate && d <= window.toDate);
  });
}

/** Formats a resolved report date window cleanly without duplicating `YYYY-MM-DD → YYYY-MM-DD`. */
export function formatReportPeriodLabel(
  window: ResolvedReportDateWindow | null,
  fallbackLabel: string,
): string {
  if (!window) return fallbackLabel;
  const cleanLabel = window.label.trim();
  const rangeStr = `${window.fromDate} → ${window.toDate}`;
  if (
    cleanLabel === rangeStr ||
    (cleanLabel.includes(window.fromDate) && cleanLabel.includes(window.toDate))
  ) {
    return cleanLabel;
  }
  return `${cleanLabel} · ${rangeStr}`;
}

/**
 * Resolves a human-readable Project name for any task, inferring from known project names
 * when legacy Firestore tasks lack `projectId` or `projectName`.
 */
export function resolveTaskProjectName(
  projectId: string | null | undefined,
  rawProjectName: string,
  taskTitle: string,
  projectNameById: Map<string, string>,
  allProjects: Array<{ name: string }>,
): string {
  const byId = projectId ? (projectNameById.get(projectId) || "").trim() : "";
  if (byId) return byId;
  const trimmedRaw = rawProjectName.trim();
  if (trimmedRaw) return trimmedRaw;

  const titleLower = taskTitle.toLowerCase();
  const titleTokens = new Set(titleLower.split(/[^a-z0-9\u0600-\u06ff]+/).filter(Boolean));
  const sortedProjects = [...allProjects]
    .filter((p) => p.name.trim().length >= 2)
    .sort((a, b) => b.name.length - a.name.length);

  for (const p of sortedProjects) {
    const clean = p.name.trim();
    const low = clean.toLowerCase();
    if (low.length <= 4) {
      if (titleTokens.has(low)) return clean;
    } else if (titleLower.includes(low)) {
      return clean;
    }
  }

  for (const p of sortedProjects) {
    const clean = p.name.trim();
    const firstWord = clean.toLowerCase().split(/\s+/)[0] || "";
    if ((/^\d{2,}$/.test(firstWord) || firstWord.length >= 4) && titleTokens.has(firstWord)) {
      return clean;
    }
  }

  return "General";
}
