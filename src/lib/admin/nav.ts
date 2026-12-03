export const STRAPI_CMS_ADMIN =
  process.env.NEXT_PUBLIC_STRAPICMS_ADMIN_URL ?? "http://localhost:1337/admin";

export type AdminRole = "super_admin" | "ops_admin" | "hr_admin";

export const ADMIN_ACCOUNTS: Record<string, AdminRole> = {
  "admin@mft.com": "super_admin",
  "doaa@mft.com": "ops_admin",
  "gloria@mft.com": "ops_admin",
  "hr@mft.com": "hr_admin",
};

export const ACCOUNT_MANAGER_EMAILS: readonly string[] = Object.entries(ADMIN_ACCOUNTS)
  .filter(([, role]) => role === "ops_admin")
  .map(([email]) => email);

export interface AccountManagerProfile {
  email: string;
  name: string;
  initials: string;
  role: AdminRole;
  accentClass: string;
}

const KNOWN_ADMIN_DISPLAY_NAMES: Record<string, string> = {
  "admin@mft.com": "Sherif",
  "doaa@mft.com": "Doaa",
  "gloria@mft.com": "Gloria",
  "hr@mft.com": "HR Admin",
};

export function formatAdminDisplayName(email?: string | null, fallbackName?: string | null): string {
  const clean = (email ?? "").trim().toLowerCase();
  if (clean && KNOWN_ADMIN_DISPLAY_NAMES[clean]) return KNOWN_ADMIN_DISPLAY_NAMES[clean];
  const fb = (fallbackName ?? "").trim();
  if (fb) return fb;
  if (!clean) return "Admin";
  const local = clean.split("@")[0] || "admin";
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

function makeInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return name.trim().slice(0, 2).toUpperCase() || "AM";
}

function accentForEmail(email: string, role: AdminRole): string {
  if (role === "super_admin") return "bg-red-600 text-white";
  if (role === "hr_admin") return "bg-emerald-600 text-white";
  if (email === "doaa@mft.com") return "bg-sky-600 text-white";
  if (email === "gloria@mft.com") return "bg-violet-600 text-white";
  return "bg-indigo-600 text-white";
}

export function getAccountManagerProfile(
  email?: string | null,
  fallbackName?: string | null,
  explicitRole?: AdminRole | null,
): AccountManagerProfile {
  const clean = (email ?? "").trim().toLowerCase();
  const role: AdminRole = explicitRole ?? (clean ? (ADMIN_ACCOUNTS[clean] ?? "ops_admin") : "ops_admin");
  const name = formatAdminDisplayName(clean, fallbackName);
  return {
    email: clean,
    name,
    initials: makeInitials(name),
    role,
    accentClass: accentForEmail(clean, role),
  };
}

export function getAccountManagerDirectory(options?: { includeSuperAdmin?: boolean }): AccountManagerProfile[] {
  const includeSuper = options?.includeSuperAdmin ?? true;
  const entries = Object.entries(ADMIN_ACCOUNTS).filter(
    ([, role]) => role === "ops_admin" || (includeSuper && role === "super_admin"),
  );
  // Put Account Managers (ops_admin) first, followed by Super Admin
  entries.sort(([, a], [, b]) => (a === b ? 0 : a === "ops_admin" ? -1 : 1));
  return entries.map(([email, role]) => getAccountManagerProfile(email, null, role));
}

/**
 * Strictly resolves an admin role from Firebase custom claims or `ADMIN_ACCOUNTS`.
 * Matches `firestore.rules` and `adminAiAuth.ts`: returns `null` for unknown or
 * removed accounts (NEVER defaults to `super_admin`).
 */
export function resolveAdminRole(
  email?: string | null,
  claims?: Record<string, unknown> | null,
): AdminRole | null {
  const clean = (email ?? "").trim().toLowerCase();
  const mapped = clean ? (ADMIN_ACCOUNTS[clean] ?? null) : null;

  if (claims?.admin === true || claims?.role === "super_admin" || mapped === "super_admin") {
    return "super_admin";
  }
  if (claims?.role === "ops_admin" || mapped === "ops_admin") {
    return "ops_admin";
  }
  if (claims?.role === "hr_admin" || mapped === "hr_admin") {
    return "hr_admin";
  }
  return null;
}

/** @deprecated Use `resolveAdminRole(email, claims)` which returns `null` for unauthorized accounts. */
export function getAdminRole(
  email?: string | null,
  claims?: Record<string, unknown> | null,
): AdminRole | null {
  return resolveAdminRole(email, claims);
}

export function getAdminRoleMeta(role: AdminRole): {
  role: AdminRole;
  label: string;
  badgeClass: string;
  defaultHref: string;
} {
  switch (role) {
    case "ops_admin":
      return {
        role,
        label: "Account Manager · My Workspace",
        badgeClass: "border-sky-200 bg-sky-50 text-sky-700",
        defaultHref: "/admin/workspace",
      };
    case "hr_admin":
      return {
        role,
        label: "People & HR",
        badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
        defaultHref: "/admin/hr",
      };
    default:
      return {
        role: "super_admin",
        label: "Sherif · Super Admin",
        badgeClass: "border-red-200 bg-red-50 text-red-700",
        defaultHref: "/admin",
      };
  }
}

export type BadgeKey =
  | "unreadChats"
  | "pendingWorkers"
  | "pendingExceptions"
  | "pendingApprovals"
  | "newSubmissions"
  | "pendingReimbursements";

export interface NavItem {
  label: string;
  href: string;
  icon: string;
  description: string;
  badge?: BadgeKey;
  external?: boolean;
  roles: AdminRole[];
}

export interface NavGroup {
  title: string;
  items: NavItem[];
}

export const ICONS = {
  overview: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6",
  workspace: "M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4",
  projects: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
  tasks: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4",
  workers: "M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z",
  sessions: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  hr: "M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4",
  exceptions: "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
  submissions: "M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4",
  cms: "M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z",
  reports: "M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
  activity: "M13 10V3L4 14h7v7l9-11h-7z",
  reimbursements: "M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z",
  policyLab: "M9 3v6.5L4.2 18.1A2 2 0 006 21h12a2 2 0 001.8-2.9L15 9.5V3M8 3h8M7 15h10",
  clientPortal: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
  myRequests: "M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
};

export const NAV_GROUPS: NavGroup[] = [
  {
    title: "General",
    items: [
      { label: "Overview", href: "/admin", icon: ICONS.overview, description: "Company-wide snapshot of every module", roles: ["super_admin"] },
      { label: "Reports", href: "/admin/reports", icon: ICONS.reports, description: "Hours, attendance, payroll & delivery reports", roles: ["super_admin", "hr_admin"] },
      { label: "Activity Log", href: "/admin/activity", icon: ICONS.activity, description: "Audit trail of every admin action", roles: ["super_admin"] },
    ],
  },
  {
    title: "Work",
    items: [
      { label: "My Workspace", href: "/admin/workspace", icon: ICONS.workspace, description: "Your accounts, projects & task directives", roles: ["super_admin", "ops_admin"] },
      { label: "Projects", href: "/admin/projects", icon: ICONS.projects, description: "Client projects, boards & calendars", badge: "unreadChats", roles: ["super_admin", "ops_admin"] },
      { label: "Tasks", href: "/admin/tasks", icon: ICONS.tasks, description: "All task directives across projects", badge: "pendingApprovals", roles: ["super_admin"] },
    ],
  },
  {
    title: "People",
    items: [
      { label: "Workers", href: "/admin/workers", icon: ICONS.workers, description: "Team roster, approvals & profiles", badge: "pendingWorkers", roles: ["super_admin", "hr_admin"] },
      { label: "Work Sessions", href: "/admin/work-sessions", icon: ICONS.sessions, description: "Attendance & logged hours", roles: ["super_admin", "hr_admin"] },
      { label: "HR Dashboard", href: "/admin/hr", icon: ICONS.hr, description: "Performance, penalties & alerts", roles: ["super_admin", "hr_admin"] },
      { label: "Exceptions", href: "/admin/exceptions", icon: ICONS.exceptions, description: "Late / absence requests", badge: "pendingExceptions", roles: ["super_admin", "hr_admin"] },
      { label: "Reimbursements", href: "/admin/reimbursements", icon: ICONS.reimbursements, description: "Outdoor missions & purchase claims (HR-POL-2026)", badge: "pendingReimbursements", roles: ["super_admin", "hr_admin"] },
      { label: "Policy Lab", href: "/admin/hr/policy-lab", icon: ICONS.policyLab, description: "HR-POL-2026 simulator & attendance auditor", roles: ["super_admin", "hr_admin"] },
    ],
  },
  {
    title: "Clients",
    items: [
      { label: "Client Portal", href: "/admin/client-portal", icon: ICONS.clientPortal, description: "3-month social media rollout, calendars & client approvals", roles: ["super_admin"] },
      { label: "Submissions", href: "/admin/submissions", icon: ICONS.submissions, description: "Inbound leads & meeting requests", badge: "newSubmissions", roles: ["super_admin"] },
      { label: "Strapi CMS", href: STRAPI_CMS_ADMIN, icon: ICONS.cms, description: "Website content manager", external: true, roles: ["super_admin"] },
    ],
  },
  {
    title: "Personal",
    items: [
      {
        label: "My Requests",
        href: "/admin/my-requests",
        icon: ICONS.myRequests,
        description: "Permissions, leaves, external missions & expenses",
        roles: ["ops_admin", "hr_admin"],
      },
    ],
  },
];

export const ALL_NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

export function getNavGroupsForRole(role: AdminRole): NavGroup[] {
  return NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((i) => i.roles.includes(role)),
  })).filter((g) => g.items.length > 0);
}

export function getNavItemsForRole(role: AdminRole): NavItem[] {
  return ALL_NAV_ITEMS.filter((i) => i.roles.includes(role));
}

export function findNavItem(pathname: string): NavItem | undefined {
  if (pathname === "/admin") return ALL_NAV_ITEMS[0];
  // Prefer the most specific match so /admin/hr/policy-lab doesn't resolve to /admin/hr.
  return ALL_NAV_ITEMS.filter((i) => !i.external && i.href !== "/admin" && pathname.startsWith(i.href)).sort(
    (a, b) => b.href.length - a.href.length,
  )[0];
}

export function isPathAllowedForRole(pathname: string, role: AdminRole): boolean {
  if (pathname === "/admin/login" || role === "super_admin") return true;
  const matched = findNavItem(pathname);
  if (!matched) return false;
  return matched.roles.includes(role);
}

/**
 * Translates deep links cleanly into role-permitted destinations.
 * Account Managers (`ops_admin`) can access `/admin/workspace` and their scoped `/admin/projects`,
 * while `/admin/tasks` links route into `/admin/workspace?tab=tasks`.
 */
export function resolveHrefForRole(href: string, role: AdminRole): string {
  const defaultHref = getAdminRoleMeta(role).defaultHref;
  if (!href || !href.startsWith("/")) return defaultHref;
  const [rawPath, rawQuery = ""] = href.split("?");
  const pathname = rawPath.replace(/\/+$/, "") || "/";

  if (role === "ops_admin") {
    if (
      pathname === "/admin/workspace" ||
      pathname === "/admin/projects" ||
      pathname === "/admin/my-requests"
    ) {
      return href;
    }
    const params = new URLSearchParams(rawQuery);
    if (pathname === "/admin/tasks") {
      const next = new URLSearchParams();
      next.set("tab", "tasks");
      if (params.get("task")) next.set("task", params.get("task")!);
      if (params.get("status")) next.set("status", params.get("status")!);
      return `/admin/workspace?${next.toString()}`;
    }
    return defaultHref;
  }

  return isPathAllowedForRole(pathname, role) ? href : defaultHref;
}

/** Deep links into pre-filtered views — used by KPIs, the bell, toasts and the command palette. */
export const FILTERED_LINKS: Record<BadgeKey, string> = {
  pendingApprovals: "/admin/tasks?status=pending-approval",
  pendingWorkers: "/admin/workers?status=pending",
  pendingExceptions: "/admin/exceptions?status=pending",
  newSubmissions: "/admin/submissions?status=new",
  unreadChats: "/admin/projects",
  pendingReimbursements: "/admin/reimbursements",
};

export const NAVIGATE_EVENT = "mft:navigate";

/**
 * Client-side navigation from non-React code (toasts, desktop notifications).
 * The admin layout listens for this event and routes with Next's router, so the
 * page doesn't do a full reload. Falls back to a hard navigation if nobody handles it.
 */
export function navigateTo(href: string) {
  if (typeof window === "undefined") return;
  const ev = new CustomEvent(NAVIGATE_EVENT, { detail: href, cancelable: true });
  const handled = !window.dispatchEvent(ev);
  if (!handled) window.location.assign(href);
}

