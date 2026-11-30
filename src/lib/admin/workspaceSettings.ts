export const WORKSPACE_SETTINGS_COLLECTION = "settings";
export const WORKSPACE_SETTINGS_DOC_ID = "workspace";

export interface WorkspaceSettings {
  /** Whether Account Managers (`ops_admin`) can self-choose unassigned projects. Default: true. */
  allowAmChooseProjects: boolean;
  /**
   * Empty array = ALL Account Managers may choose projects (when `allowAmChooseProjects` is true).
   * Non-empty array = ONLY listed lowercase AM emails may choose projects.
   */
  allowedAmEmails: string[];
  /** Whether eligible AMs can release/unclaim a project back to unassigned (undo misclick). Default: false. */
  allowAmUnclaim: boolean;
  updatedAt?: { toDate?: () => Date } | Date | string | null;
  updatedByEmail?: string | null;
  updatedByName?: string | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  allowAmChooseProjects: true,
  allowedAmEmails: [],
  allowAmUnclaim: false,
};

function cleanEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

export function normalizeWorkspaceSettings(
  raw: Partial<WorkspaceSettings> | Record<string, unknown> | null | undefined,
): WorkspaceSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_WORKSPACE_SETTINGS, allowedAmEmails: [] };
  }
  const allowAmChooseProjects =
    typeof raw.allowAmChooseProjects === "boolean"
      ? raw.allowAmChooseProjects
      : DEFAULT_WORKSPACE_SETTINGS.allowAmChooseProjects;

  const allowAmUnclaim =
    typeof raw.allowAmUnclaim === "boolean"
      ? raw.allowAmUnclaim
      : DEFAULT_WORKSPACE_SETTINGS.allowAmUnclaim;

  const rawList = Array.isArray(raw.allowedAmEmails) ? raw.allowedAmEmails : [];
  const seen = new Set<string>();
  const allowedAmEmails: string[] = [];
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const e = cleanEmail(item);
    if (!e || seen.has(e)) continue;
    seen.add(e);
    allowedAmEmails.push(e);
  }

  return {
    allowAmChooseProjects,
    allowedAmEmails,
    allowAmUnclaim,
    updatedAt: (raw as WorkspaceSettings).updatedAt ?? null,
    updatedByEmail:
      typeof raw.updatedByEmail === "string" ? cleanEmail(raw.updatedByEmail) || null : null,
    updatedByName:
      typeof raw.updatedByName === "string" ? raw.updatedByName.trim() || null : null,
  };
}

/**
 * Mirrors `canAmChooseProjects()` in `firestore.rules`.
 * When `settings` is null/undefined (doc does not exist yet), defaults to `true`.
 */
export function canAmEmailChooseProjects(
  settings: Partial<WorkspaceSettings> | null | undefined,
  email: string | null | undefined,
): boolean {
  const norm = normalizeWorkspaceSettings(settings);
  if (!norm.allowAmChooseProjects) return false;
  if (norm.allowedAmEmails.length === 0) return true;
  const clean = cleanEmail(email);
  if (!clean) return false;
  return norm.allowedAmEmails.includes(clean);
}

/**
 * Mirrors `canAmUnclaimProjects()` in `firestore.rules`.
 * Requires BOTH `allowAmUnclaim === true` AND the AM being eligible to choose projects.
 */
export function canAmEmailUnclaimProjects(
  settings: Partial<WorkspaceSettings> | null | undefined,
  email: string | null | undefined,
): boolean {
  const norm = normalizeWorkspaceSettings(settings);
  if (!norm.allowAmUnclaim) return false;
  return canAmEmailChooseProjects(norm, email);
}
