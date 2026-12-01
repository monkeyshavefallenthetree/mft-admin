"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import { getAuth, onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { cairoYmd } from "@/lib/admin/cairoTime";
import { effectiveSessionWorkMs, type SessionLike } from "@/lib/admin/workTime";
import {
  formatHoursMinutes,
  isStaffShiftRole,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";
import { confirmDialog, promptDialog, toast } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import {
  getAccountManagerDirectory,
  getAccountManagerProfile,
  resolveAdminRole,
  type AdminRole,
} from "@/lib/admin/nav";
import { useUrlState } from "@/lib/admin/useUrlState";
import { subscribeClientPortals } from "@/lib/admin/clientPortalStore";
import type { ClientRolloutPortal } from "@/lib/admin/clientPortalTypes";
import {
  ACCOUNT_PRIORITY_CONFIG,
  ACCOUNT_STATUS_CONFIG,
  WORKSPACE_ACCOUNTS_COLLECTION,
  computeAmWorkloads,
  computeProjectEditOwnershipSync,
  discoverUnassignedClients,
  getProjectAccountIds,
  getProjectAmEmails,
  getProjectsForAccount,
  getTasksForAccount,
  isProjectManagedByAm,
  isProjectShared,
  isSoleProjectOwner,
  resolveDisplayClientLabel,
  type SharedAccountSummary,
  type WorkspaceAccount,
  type WorkspaceAccountFormInput,
  type WorkspaceAccountPriority,
  type WorkspaceAccountStatus,
} from "@/lib/admin/workspace";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  WORKSPACE_SETTINGS_COLLECTION,
  WORKSPACE_SETTINGS_DOC_ID,
  canAmEmailChooseProjects,
  canAmEmailUnclaimProjects,
  normalizeWorkspaceSettings,
  type WorkspaceSettings,
} from "@/lib/admin/workspaceSettings";
import {
  assignProjectsDirectToAm,
  createWorkspaceAccount,
  deleteWorkspaceAccount,
  reassignWorkspaceAccount,
  releaseProjectFromAm,
  saveWorkspaceSettings,
  setProjectAccountManagers,
  updateWorkspaceAccount,
} from "@/lib/admin/workspaceStore";
import {
  buildTaskCreateAttribution,
  buildTaskReassignAttribution,
  didAssigneesChange,
  formatTaskAssignAlertCopy,
  resolveTaskActor,
  resolveTaskAssigner,
} from "@/lib/admin/taskAttribution";
import { notifyAdmins } from "@/lib/adminNotifications";
import {
  sendExpoPushToWorkers,
  subscribeAdminChatNotifications,
  type ChatNotification,
} from "@/lib/chatNotifications";
import { sendProjectMessage } from "@/lib/projectChat";
import {
  getAssigneeIds,
  getWorkerDisplayName,
  sanitizeBriefItems,
  sanitizeSubmissions,
  sanitizeSubtasks,
  sanitizeTaskEdits,
  type BriefStrategyItem,
  type Project,
  type StatusCategory,
  type SubtaskItem,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";
import {
  approveTaskBySherif,
  returnTaskWithFileEdits,
  sendTaskToSherifReview,
} from "@/lib/admin/taskWorkflow";
import ProjectModalForm from "@/components/admin/projects/ProjectModalForm";
import TaskModalForm from "@/components/admin/projects/TaskModalForm";
import TaskDetailDrawer from "@/components/admin/projects/TaskDetailDrawer";
import GlobalVaultSearchModal from "@/components/admin/projects/GlobalVaultSearchModal";
import AccountModalForm from "@/components/admin/workspace/AccountModalForm";
import AccountDetailDrawer from "@/components/admin/workspace/AccountDetailDrawer";
import TaskAttributionLedger from "@/components/admin/workspace/TaskAttributionLedger";
import ClaimUnassignedProjectsModal from "@/components/admin/workspace/ClaimUnassignedProjectsModal";
import WorkspaceMyProjectsTab from "@/components/admin/workspace/WorkspaceMyProjectsTab";
import WorkspaceProjectDetail, {
  type ProjectDetailViewMode,
} from "@/components/admin/workspace/WorkspaceProjectDetail";
import WorkspaceMyTasksTab from "@/components/admin/workspace/WorkspaceMyTasksTab";

type AmTab = "accounts" | "projects" | "tasks";
type SuperTab = "who-works" | "who-assigned" | "personal";

interface WorkspaceStaffSession extends SessionLike {
  id: string;
  workerEmail?: string;
  staffRole?: StaffShiftRole;
  presenceStatus?: "active" | "idle" | "offline";
}

interface ProjectModalContext {
  editingProject: Project | null;
  prefillAccountId?: string | null;
  prefillClientName?: string;
  prefillOwnerEmail?: string;
}

interface TaskModalContext {
  editingTask: TaskRow | null;
  projectId?: string;
  prefillStatus?: string;
  prefillPriority?: string;
}

export default function AdminWorkspacePage() {
  // Signed-in admin state (strictly verified via Firebase token claims + ADMIN_ACCOUNTS)
  const [authUser, setAuthUser] = useState<{
    uid: string;
    email: string;
    displayName: string | null;
    role: AdminRole;
  } | null>(null);

  // Realtime Firestore collections
  const [accounts, setAccounts] = useState<WorkspaceAccount[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [showGlobalVaultSearch, setShowGlobalVaultSearch] = useState(false);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [portals, setPortals] = useState<ClientRolloutPortal[]>([]);
  const [chatNotifications, setChatNotifications] = useState<ChatNotification[]>([]);
  const [todayStaffSessions, setTodayStaffSessions] = useState<WorkspaceStaffSession[]>([]);
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const [workspaceSettings, setWorkspaceSettings] = useState<WorkspaceSettings>(
    DEFAULT_WORKSPACE_SETTINGS,
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [showAllUnassigned, setShowAllUnassigned] = useState(false);
  const [settingsPopoverOpen, setSettingsPopoverOpen] = useState(false);
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [unassignedOpen, setUnassignedOpen] = useState(false);
  const [sharedPanelOpen, setSharedPanelOpen] = useState(false);
  const [loading, setLoading] = useState(true);

  // URL-synced & UI state
  const [amFilterUrl, setAmFilterUrl] = useUrlState("am", "all");
  const [tabUrl, setTabUrl] = useUrlState("tab", "");
  const [projectUrl, setProjectUrl] = useUrlState("project", "");
  const [viewUrl, setViewUrl] = useUrlState("view", "list");
  const [taskUrl, setTaskUrl] = useUrlState("task", "");
  const [taskStatusUrl, setTaskStatusUrl] = useUrlState("status", "all");
  const [newUrl, setNewUrl] = useUrlState("new", "");

  const [viewMode, setViewMode] = useState<"cards" | "table">("cards");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | WorkspaceAccountStatus>("all");
  const [priorityFilter, setPriorityFilter] = useState<"all" | WorkspaceAccountPriority>("all");

  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Modals & Drawers
  const [showAddModal, setShowAddModal] = useState(false);
  const [modalPrefill, setModalPrefill] = useState<Partial<WorkspaceAccountFormInput> | null>(null);
  const [editingAccount, setEditingAccount] = useState<WorkspaceAccount | null>(null);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [projectModalCtx, setProjectModalCtx] = useState<ProjectModalContext | null>(null);
  const [taskModalCtx, setTaskModalCtx] = useState<TaskModalContext | null>(null);
  const [showClaimModal, setShowClaimModal] = useState(false);

  // 1. Resolve verified admin role from Firebase Auth
  useEffect(() => {
    let active = true;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u) {
        if (active) {
          setAuthUser(null);
          setLoading(false);
        }
        return;
      }
      void u
        .getIdTokenResult()
        .then((res) => {
          if (!active) return;
          const resolved = resolveAdminRole(u.email, res.claims);
          if (!resolved) {
            setAuthUser(null);
            setLoading(false);
            return;
          }
          setAuthUser({
            uid: u.uid,
            email: (u.email || "").trim().toLowerCase(),
            displayName: u.displayName,
            role: resolved,
          });
        })
        .catch(() => {
          if (active) {
            setAuthUser(null);
            setLoading(false);
          }
        });
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const isSuperAdmin = authUser?.role === "super_admin";
  const currentEmail = (authUser?.email || "").toLowerCase();
  const currentProfile = getAccountManagerProfile(
    currentEmail,
    authUser?.displayName,
    authUser?.role ?? "ops_admin",
  );
  const amDirectory = useMemo(() => getAccountManagerDirectory({ includeSuperAdmin: true }), []);
  const opsManagers = useMemo(() => getAccountManagerDirectory({ includeSuperAdmin: false }), []);
  const todayYmd = cairoYmd(liveNowMs);

  // 2. Role-scoped realtime Firestore subscriptions
  // CRITICAL: `workspaceAccounts` read rule enforces `ownerEmail == authEmail()` for `ops_admin`,
  // so non-Super-Admin MUST query strictly with `where("ownerEmail", "==", currentEmail)`.
  useEffect(() => {
    if (!authUser) return;

    const accountsSource = isSuperAdmin
      ? collection(db, WORKSPACE_ACCOUNTS_COLLECTION)
      : query(
          collection(db, WORKSPACE_ACCOUNTS_COLLECTION),
          where("ownerEmail", "==", currentEmail),
        );

    const u1 = onSnapshot(
      accountsSource,
      (snap) => {
        const list: WorkspaceAccount[] = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() } as WorkspaceAccount));
        list.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
        setAccounts(list);
        setLoading(false);
      },
      () => setLoading(false),
    );
    const u2 = onSnapshot(collection(db, "projects"), (snap) => {
      const list: Project[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as Project));
      list.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      setProjects(list);
    });
    const u3 = onSnapshot(collection(db, "tasks"), (snap) => {
      const list: TaskRow[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as TaskRow));
      setTasks(list);
    });
    const u4 = onSnapshot(collection(db, "workers"), (snap) => {
      const list: Worker[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as Worker));
      setWorkers(list);
    });
    const uChat = subscribeAdminChatNotifications(db, (notifs) => {
      setChatNotifications(notifs);
    });
    const u5 = isSuperAdmin
      ? subscribeClientPortals((map) => {
          setPortals(Object.values(map));
        })
      : () => {};
    const uSettings = onSnapshot(
      doc(db, WORKSPACE_SETTINGS_COLLECTION, WORKSPACE_SETTINGS_DOC_ID),
      (snap) => {
        setWorkspaceSettings(
          snap.exists() ? normalizeWorkspaceSettings(snap.data()) : DEFAULT_WORKSPACE_SETTINGS,
        );
      },
      () => setWorkspaceSettings(DEFAULT_WORKSPACE_SETTINGS),
    );

    return () => {
      u1();
      u2();
      u3();
      u4();
      uChat();
      u5();
      uSettings();
    };
  }, [authUser, isSuperAdmin, currentEmail]);

  // 3. STRICTLY Super Admin ONLY: subscribe to today's workSessions so Super Admin sees
  // live AM shift status pills on workload cards. NEVER subscribed for `ops_admin`.
  useEffect(() => {
    if (!isSuperAdmin) return;
    const q = query(collection(db, "workSessions"), where("date", "==", todayYmd));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list: WorkspaceStaffSession[] = [];
        snap.forEach((d) => {
          const data = d.data();
          if (isStaffShiftRole(data.staffRole)) {
            list.push({ id: d.id, ...data } as WorkspaceStaffSession);
          }
        });
        setTodayStaffSessions(list);
      },
      () => setTodayStaffSessions([]),
    );
    const tickId = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => {
      unsub();
      window.clearInterval(tickId);
    };
  }, [isSuperAdmin, todayYmd]);

  const todayAmShiftByEmail = useMemo(() => {
    const map = new Map<string, WorkspaceStaffSession>();
    if (!isSuperAdmin) return map;
    for (const sess of todayStaffSessions) {
      const emailKey = (sess.workerEmail || "").trim().toLowerCase();
      if (!emailKey) continue;
      const prev = map.get(emailKey);
      if (!prev || (sess.isActive && !prev.isActive)) {
        map.set(emailKey, sess);
      }
    }
    return map;
  }, [isSuperAdmin, todayStaffSessions]);

  // 4. Strictly isolated per-AM derivations
  const myAccounts = useMemo(
    () => accounts.filter((a) => (a.ownerEmail || "").trim().toLowerCase() === currentEmail),
    [accounts, currentEmail],
  );

  const myAccountIdSet = useMemo(() => new Set(myAccounts.map((a) => a.id)), [myAccounts]);

  const myProjects = useMemo(
    () =>
      projects.filter((p) =>
        isProjectManagedByAm(p, currentEmail, myAccountIdSet),
      ),
    [projects, currentEmail, myAccountIdSet],
  );

  const myProjectIdSet = useMemo(() => new Set(myProjects.map((p) => p.id)), [myProjects]);

  // All studio projects not yet in THIS Account Manager's workspace (both unassigned & co-workable projects)
  const availableToJoinProjects = useMemo(
    () => projects.filter((p) => !myProjectIdSet.has(p.id)),
    [projects, myProjectIdSet],
  );

  const myTasks = useMemo(
    () =>
      tasks.filter((t) => {
        if (t.projectId && myProjectIdSet.has(t.projectId)) return true;
        if (t.accountId && myAccountIdSet.has(t.accountId)) return true;
        if ((t.createdByEmail || "").trim().toLowerCase() === currentEmail) return true;
        if ((t.assignedByEmail || "").trim().toLowerCase() === currentEmail) return true;
        return false;
      }),
    [tasks, myProjectIdSet, myAccountIdSet, currentEmail],
  );

  const myTaskIdSet = useMemo(() => new Set(myTasks.map((t) => t.id)), [myTasks]);

  const myOpenTasksCount = useMemo(
    () => myTasks.filter((t) => t.status !== "completed").length,
    [myTasks],
  );

  const myPendingReviewCount = useMemo(
    () => myTasks.filter((t) => t.status === "pending-approval").length,
    [myTasks],
  );

  // Scoped unread chat notifications
  const scopedChatNotifications = useMemo(() => {
    if (isSuperAdmin) return chatNotifications;
    return chatNotifications.filter((notif) => {
      const nAny = notif as ChatNotification & { projectId?: string };
      if (nAny.projectId && myProjectIdSet.has(nAny.projectId)) return true;
      if (typeof notif.taskId === "string" && notif.taskId.startsWith("project:")) {
        return myProjectIdSet.has(notif.taskId.slice("project:".length));
      }
      return myTaskIdSet.has(notif.taskId);
    });
  }, [isSuperAdmin, chatNotifications, myProjectIdSet, myTaskIdSet]);

  const unreadByProject = useMemo(() => {
    const map = new Map<string, number>();
    const taskPool = isSuperAdmin ? tasks : myTasks;
    for (const notif of scopedChatNotifications) {
      const nAny = notif as ChatNotification & { projectId?: string };
      if (nAny.projectId) {
        map.set(nAny.projectId, (map.get(nAny.projectId) ?? 0) + 1);
        continue;
      }
      if (typeof notif.taskId === "string" && notif.taskId.startsWith("project:")) {
        const pid = notif.taskId.slice("project:".length);
        map.set(pid, (map.get(pid) ?? 0) + 1);
        continue;
      }
      const task = taskPool.find((t) => t.id === notif.taskId);
      if (task?.projectId) {
        map.set(task.projectId, (map.get(task.projectId) ?? 0) + 1);
      }
    }
    return map;
  }, [isSuperAdmin, scopedChatNotifications, tasks, myTasks]);

  const unreadTaskIdSet = useMemo(
    () => new Set(scopedChatNotifications.map((n) => n.taskId)),
    [scopedChatNotifications],
  );

  // Super Admin cross-AM workload & shared accounts/projects summaries
  const { workloads, unassignedProjects, sharedAccounts, sharedProjects } = useMemo(
    () => computeAmWorkloads({ accounts, projects, tasks, todayYmd, workers }),
    [accounts, projects, tasks, todayYmd, workers],
  );

  const sharedSummaryByAccountId = useMemo(() => {
    const map = new Map<string, SharedAccountSummary>();
    for (const s of sharedAccounts) {
      for (const acc of s.accounts) {
        map.set(acc.id, s);
      }
    }
    return map;
  }, [sharedAccounts]);

  const filteredSharedAccounts = useMemo(() => {
    if (!isSuperAdmin) return [];
    const q = search.trim().toLowerCase();
    return sharedAccounts.filter((s) => {
      if (
        amFilterUrl !== "all" &&
        amFilterUrl !== "shared" &&
        amFilterUrl !== "unassigned" &&
        !s.ownerEmails.includes(amFilterUrl.toLowerCase())
      ) {
        return false;
      }
      if (!q) return true;
      const ownerNames = s.ownerEmails
        .map((e) => getAccountManagerProfile(e).name)
        .join(" ")
        .toLowerCase();
      const projNames = s.projects
        .map((p) => p.name)
        .join(" ")
        .toLowerCase();
      return (
        s.displayName.toLowerCase().includes(q) ||
        ownerNames.includes(q) ||
        projNames.includes(q)
      );
    });
  }, [isSuperAdmin, sharedAccounts, amFilterUrl, search]);

  const unassignedClientSuggestions = useMemo(
    () => (isSuperAdmin ? discoverUnassignedClients(accounts, projects, tasks) : []),
    [isSuperAdmin, accounts, projects, tasks],
  );

  const canChooseProjects = useMemo(
    () => canAmEmailChooseProjects(workspaceSettings, currentEmail),
    [workspaceSettings, currentEmail],
  );
  const canUnclaimProjects = useMemo(
    () => canAmEmailUnclaimProjects(workspaceSettings, currentEmail),
    [workspaceSettings, currentEmail],
  );

  // URL-derived tabs & active embedded views (zero useEffect setState!)
  const superTab: SuperTab =
    tabUrl === "who-assigned" || tabUrl === "personal" || tabUrl === "who-works"
      ? tabUrl
      : "who-works";

  const amTab: AmTab =
    tabUrl === "projects" || tabUrl === "tasks" || tabUrl === "accounts"
      ? tabUrl
      : projectUrl
        ? "projects"
        : taskUrl || (taskStatusUrl && taskStatusUrl !== "all")
          ? "tasks"
          : "accounts";

  const activeProjectView: ProjectDetailViewMode =
    viewUrl === "board" || viewUrl === "chat" || viewUrl === "vault" ? viewUrl : "list";

  const activeProject = useMemo(() => {
    if (!projectUrl || isSuperAdmin) return null;
    return myProjects.find((p) => p.id === projectUrl) ?? null;
  }, [projectUrl, isSuperAdmin, myProjects]);

  const activeProjectTasks = useMemo(() => {
    if (!activeProject) return [];
    return myTasks.filter((t) => t.projectId === activeProject.id);
  }, [activeProject, myTasks]);

  const activeProjectAccount = useMemo(() => {
    if (!activeProject) return null;
    const ids = getProjectAccountIds(activeProject, myAccounts);
    return myAccounts.find((a) => ids.includes(a.id)) ?? null;
  }, [activeProject, myAccounts]);

  const activeAccount = useMemo(() => {
    if (!activeAccountId) return null;
    const pool = isSuperAdmin ? accounts : myAccounts;
    return pool.find((a) => a.id === activeAccountId) ?? null;
  }, [accounts, myAccounts, activeAccountId, isSuperAdmin]);

  const activeTaskDrawer = useMemo(() => {
    if (!taskUrl) return null;
    const pool = isSuperAdmin ? tasks : myTasks;
    return pool.find((t) => t.id === taskUrl) ?? null;
  }, [taskUrl, isSuperAdmin, tasks, myTasks]);

  const visibleAccounts = useMemo(() => {
    const filterList = (source: WorkspaceAccount[], applyAmFilter: boolean) => {
      const q = search.trim().toLowerCase();
      const projPool = isSuperAdmin ? projects : myProjects;
      return source.filter((acc) => {
        if (applyAmFilter && amFilterUrl !== "all" && amFilterUrl !== "unassigned") {
          if (amFilterUrl === "shared") {
            if (!sharedSummaryByAccountId.has(acc.id)) return false;
          } else if ((acc.ownerEmail || "").toLowerCase() !== amFilterUrl.toLowerCase()) {
            return false;
          }
        }
        if (statusFilter !== "all" && acc.status !== statusFilter) return false;
        if (priorityFilter !== "all" && acc.priority !== priorityFilter) return false;
        if (!q) return true;
        const projNames = getProjectsForAccount(acc, projPool)
          .map((p) => p.name)
          .join(" ")
          .toLowerCase();
        return (
          (acc.name || "").toLowerCase().includes(q) ||
          (acc.code || "").toLowerCase().includes(q) ||
          (acc.industry || "").toLowerCase().includes(q) ||
          (acc.ownerName || "").toLowerCase().includes(q) ||
          (acc.ownerEmail || "").toLowerCase().includes(q) ||
          (Array.isArray(acc.services) ? acc.services : []).join(" ").toLowerCase().includes(q) ||
          projNames.includes(q)
        );
      });
    };

    if (isSuperAdmin) {
      if (superTab === "personal") return filterList(myAccounts, false);
      if (amFilterUrl === "unassigned") return [];
      return filterList(accounts, true);
    }
    return filterList(myAccounts, false);
  }, [
    isSuperAdmin,
    superTab,
    accounts,
    myAccounts,
    amFilterUrl,
    sharedSummaryByAccountId,
    search,
    statusFilter,
    priorityFilter,
    projects,
    myProjects,
  ]);

  const canManageAccount = (acc: WorkspaceAccount) =>
    isSuperAdmin || (acc.ownerEmail || "").toLowerCase() === currentEmail;

  // ── Navigation Helpers (inline inside /admin/workspace for AMs) ──
  const openProjectInline = (projectId: string) => {
    setActiveAccountId(null);
    setTabUrl("projects");
    setProjectUrl(projectId);
    setViewUrl("list");
  };

  const openTaskInline = (taskId: string) => {
    setActiveAccountId(null);
    setTaskUrl(taskId);
  };

  // ── Account CRUD Handlers ──
  const handleCreateAccount = async (input: WorkspaceAccountFormInput) => {
    if (!authUser) return;
    await createWorkspaceAccount(
      input,
      {
        uid: authUser.uid,
        email: authUser.email,
        name: currentProfile.name,
        isSuperAdmin,
      },
      accounts,
      projects,
    );
    toast.success("Account added to workspace", { description: input.name });
  };

  const handleUpdateAccount = async (input: WorkspaceAccountFormInput) => {
    if (!authUser || !editingAccount) return;
    await updateWorkspaceAccount(
      editingAccount,
      input,
      {
        uid: authUser.uid,
        email: authUser.email,
        name: currentProfile.name,
        isSuperAdmin,
      },
      accounts,
      projects,
    );
    toast.success("Workspace account updated", { description: input.name });
    setEditingAccount(null);
  };

  const handleReassignOwner = async (acc: WorkspaceAccount, newOwnerEmail: string) => {
    if (!isSuperAdmin) return;
    setBusyAccountId(acc.id);
    try {
      await reassignWorkspaceAccount(acc, newOwnerEmail, projects);
      const nextProf = getAccountManagerProfile(newOwnerEmail);
      toast.success(`Reassigned "${acc.name}" to ${nextProf.name}`);
    } catch (err) {
      console.error("[workspace] reassign failed", err);
      toast.error("Could not reassign account");
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleDeleteAccount = async (acc: WorkspaceAccount) => {
    await deleteWorkspaceAccount(acc, projects, isSuperAdmin, accounts);
    toast.success(`Removed "${acc.name}" from workspace`);
  };

  const handleUpdateWorkspaceSettings = async (
    patch: Partial<Pick<WorkspaceSettings, "allowAmChooseProjects" | "allowedAmEmails" | "allowAmUnclaim">>,
  ) => {
    if (!authUser || !isSuperAdmin) return;
    const next = normalizeWorkspaceSettings({
      ...workspaceSettings,
      ...patch,
    });
    setSavingSettings(true);
    try {
      await saveWorkspaceSettings(
        {
          allowAmChooseProjects: next.allowAmChooseProjects,
          allowedAmEmails: next.allowedAmEmails,
          allowAmUnclaim: next.allowAmUnclaim,
        },
        { email: authUser.email, name: currentProfile.name },
      );
      toast.success(
        next.allowAmChooseProjects
          ? "Account Manager project selection enabled"
          : "Project selection locked to Super Admin",
      );
    } catch (err) {
      console.error("[workspace] save settings failed", err);
      toast.error("Could not update workspace settings");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleReleaseProject = async (proj: Project) => {
    if (!authUser) return;
    const otherAms = getProjectAmEmails(proj, accounts).filter((e) => e !== currentEmail);
    const ok = await confirmDialog({
      title: `Remove "${proj.name}" from your workspace?`,
      message:
        otherAms.length > 0
          ? "This removes only you from this project. Other assigned Account Managers keep full access."
          : "This removes the project from your workspace and marks it unassigned.",
      confirmLabel: "Remove from workspace",
    });
    if (!ok) return;
    try {
      await releaseProjectFromAm({
        project: proj,
        actorName: currentProfile.name,
        actorEmail: currentEmail,
        ownedAccounts: isSuperAdmin ? accounts : myAccounts,
      });
      if (projectUrl === proj.id) setProjectUrl("");
      toast.success(`Removed "${proj.name}" from your workspace`);
    } catch (err) {
      console.error("[workspace] release project failed", err);
      toast.error("Could not remove project from your workspace", {
        description: "Super Admin must enable project release in workspace settings.",
      });
    }
  };

  const handleQuickAssignUnassignedDirect = async (
    clientLabel: string,
    projectIds: string[],
    projectNames: string[],
    targetOwnerEmails: string | string[],
  ) => {
    if (!authUser || !isSuperAdmin) return;
    const emailList = Array.isArray(targetOwnerEmails) ? targetOwnerEmails : [targetOwnerEmails];
    try {
      const targetProjects = projects.filter((p) => projectIds.includes(p.id));
      const { assignedCount, reusedAccountName } = await assignProjectsDirectToAm({
        projectIds,
        projects: targetProjects,
        projectNames,
        targetOwnerEmails: emailList,
        existingAccounts: accounts,
        matchClientName: clientLabel,
      });
      const namesLabel = emailList.map((e) => getAccountManagerProfile(e).name).join(" + ");
      toast.success(
        `Assigned ${assignedCount} project${assignedCount === 1 ? "" : "s"} to ${namesLabel}`,
        {
          description: reusedAccountName
            ? `Linked to existing account "${reusedAccountName}".`
            : `Added directly to ${namesLabel}'s workspace.`,
        },
      );
    } catch (err) {
      console.error("[workspace] direct assign failed", err);
      toast.error("Could not assign project");
    }
  };

  const handleSetProjectManagers = async (proj: Project, nextOwnerEmails: string[]) => {
    if (!authUser || !isSuperAdmin) return;
    setBusyProjectId(proj.id);
    try {
      await setProjectAccountManagers({
        project: proj,
        nextOwnerEmails,
        allAccounts: accounts,
      });
      const label =
        nextOwnerEmails.length > 0
          ? nextOwnerEmails.map((e) => getAccountManagerProfile(e).name).join(" + ")
          : "Unassigned";
      toast.success(`Updated "${proj.name}"`, {
        description: `Account Managers: ${label}`,
      });
    } catch (err) {
      console.error("[workspace] set project managers failed", err);
      toast.error("Could not update project Account Managers");
    } finally {
      setBusyProjectId(null);
    }
  };

  const resolveAdminNotifyTarget = (
    ownerEmail?: string | null,
  ): { targetRoles: AdminRole[]; targetEmails?: string[] } => {
    if (!isSuperAdmin) {
      // Account Manager actions notify ONLY Super Admin (zero cross-AM lock-screen push or doc leak).
      return { targetRoles: ["super_admin"] };
    }
    const clean = (ownerEmail || "").trim().toLowerCase();
    if (clean && clean !== currentEmail) {
      return { targetRoles: ["super_admin", "ops_admin"], targetEmails: [clean] };
    }
    return { targetRoles: ["super_admin"] };
  };

  const resolveTaskOwnerEmail = (t: {
    projectId?: string | null;
    accountId?: string | null;
    assignedByEmail?: string | null;
    createdByEmail?: string | null;
  }): string | null => {
    const proj = t.projectId ? projects.find((p) => p.id === t.projectId) : null;
    if (proj?.accountManagerEmail) return proj.accountManagerEmail;
    const acc = t.accountId ? accounts.find((a) => a.id === t.accountId) : null;
    if (acc?.ownerEmail) return acc.ownerEmail;
    return t.assignedByEmail || t.createdByEmail || null;
  };

  // URL-driven modal triggers (e.g. Command Palette `/admin/workspace?tab=projects&new=1`)
  const effectiveProjectModalCtx: ProjectModalContext | null =
    projectModalCtx ??
    (authUser && newUrl === "1" && tabUrl !== "tasks"
      ? { editingProject: null }
      : null);

  const effectiveTaskModalCtx: TaskModalContext | null =
    taskModalCtx ??
    (authUser && newUrl === "1" && tabUrl === "tasks"
      ? { editingTask: null }
      : null);

  // ── Project CRUD Handlers ──
  const handleSaveProject = async (formData: {
    name: string;
    clientName: string;
    description: string;
    projectTypes: string[];
    status: string;
    startDate: string;
    endDate: string;
    memberIds: string[];
    accountId?: string | null;
    accountManagerEmail?: string | null;
    accountManagerEmails?: string[];
    initialChatMessage?: string;
  }) => {
    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    const editingProject = effectiveProjectModalCtx?.editingProject ?? null;

    const canSyncAccount = (acc: WorkspaceAccount | null | undefined) =>
      Boolean(
        acc &&
          (isSuperAdmin ||
            (acc.ownerEmail || "").trim().toLowerCase() === currentEmail),
      );

    const requestedAccount = formData.accountId
      ? accounts.find((a) => a.id === formData.accountId) ?? null
      : null;
    const allowedLinkedAccount = canSyncAccount(requestedAccount) ? requestedAccount : null;

    const nextAmEmails: string[] = [];
    if (isSuperAdmin) {
      const requested = [
        ...(formData.accountManagerEmails ?? []),
        ...(formData.accountManagerEmail && !formData.accountManagerEmails ? [formData.accountManagerEmail] : []),
        ...(allowedLinkedAccount?.ownerEmail ? [allowedLinkedAccount.ownerEmail] : []),
      ];
      for (const raw of requested) {
        const clean = (raw || "").trim().toLowerCase();
        if (clean && !nextAmEmails.includes(clean)) nextAmEmails.push(clean);
      }
    } else if (currentEmail) {
      nextAmEmails.push(currentEmail);
    }
    const nextAmNames = nextAmEmails.map((em) =>
      getAccountManagerProfile(
        em,
        allowedLinkedAccount?.ownerEmail?.trim().toLowerCase() === em
          ? allowedLinkedAccount.ownerName
          : undefined,
      ).name,
    );
    const amEmail = nextAmEmails[0] ?? null;
    const amName = nextAmNames[0] ?? null;
    const resolvedClientName = formData.clientName || allowedLinkedAccount?.name || "";

    if (!editingProject) {
      const kickoffText =
        formData.initialChatMessage ||
        `Project "${formData.name}" created${resolvedClientName ? ` for ${resolvedClientName}` : ""}. Group chat is live!`;

      const docRef = await addDoc(collection(db, "projects"), {
        name: formData.name,
        clientName: resolvedClientName || null,
        description: formData.description,
        projectTypes: formData.projectTypes,
        status: formData.status,
        startDate: formData.startDate || null,
        endDate: formData.endDate || null,
        memberIds: formData.memberIds || [],
        accountId: allowedLinkedAccount?.id ?? null,
        accountIds: allowedLinkedAccount ? [allowedLinkedAccount.id] : [],
        accountManagerEmail: amEmail,
        accountManagerEmails: nextAmEmails,
        accountManagerName: amName,
        accountManagerNames: nextAmNames,
        createdByUid: actor.uid,
        createdByEmail: isSuperAdmin ? actor.email : currentEmail,
        createdByName: actor.name,
        lastMessageAt: serverTimestamp(),
        lastMessageText: kickoffText.slice(0, 120),
        lastMessageSender: actorName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (allowedLinkedAccount) {
        await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, allowedLinkedAccount.id), {
          linkedProjectIds: arrayUnion(docRef.id),
          updatedAt: serverTimestamp(),
        });
      }

      await sendProjectMessage(db, {
        projectId: docRef.id,
        projectName: formData.name,
        text: kickoffText,
        senderUid: currentAdmin?.uid || actor.uid || "",
        senderName: actorName,
        senderRole: "admin",
        isSystem: !formData.initialChatMessage,
        recipientWorkerIds: formData.memberIds || [],
        ownerEmail: amEmail,
        senderIsOpsAdmin: !isSuperAdmin,
      }).catch(() => {});

      if (formData.memberIds && formData.memberIds.length > 0) {
        for (const workerId of formData.memberIds) {
          await addDoc(collection(db, "alerts"), {
            recipients: [workerId],
            title: `New Project & Group Chat: ${formData.name}`,
            message: kickoffText,
            type: "schedule",
            priority: "medium",
            isRead: false,
            createdAt: serverTimestamp(),
            sentAt: serverTimestamp(),
            sentBy: actorName,
          }).catch(() => {});
        }
        void sendExpoPushToWorkers(db, {
          recipientUids: formData.memberIds,
          title: `New Project: ${formData.name}`,
          body: kickoffText,
          tab: "tasks",
        }).catch(() => {});
      }

      void notifyAdmins(db, {
        ...resolveAdminNotifyTarget(amEmail),
        category: "project",
        eventType: "project_created",
        title: `New Project Created: ${formData.name}`,
        body: `${actorName} created project "${formData.name}"${resolvedClientName ? ` (${resolvedClientName})` : ""}.`,
        href: isSuperAdmin
          ? `/admin/projects?project=${encodeURIComponent(docRef.id)}&view=chat`
          : `/admin/workspace?tab=projects&project=${encodeURIComponent(docRef.id)}&view=chat`,
        actorUid: currentAdmin?.uid,
        actorName,
        projectId: docRef.id,
      });

      toast.success("Project & Group Chat created", { description: formData.name });
      void logActivity({
        action: "created",
        entity: "project",
        entityId: docRef.id,
        label: formData.name,
      });

      if (!isSuperAdmin) {
        openProjectInline(docRef.id);
      }
      return;
    }

    // Update existing project (co-ownership-safe: exact diff preserves all remaining co-owning AMs & accountIds!)
    const sync = computeProjectEditOwnershipSync({
      existingProject: editingProject,
      isSuperAdmin,
      actorEmail: currentEmail,
      canChooseProjects,
      requestedAccountId: formData.accountId,
      requestedAmEmails: formData.accountManagerEmails,
      requestedAmEmail: formData.accountManagerEmail,
      allAccounts: accounts,
    });

    await updateDoc(doc(db, "projects", editingProject.id), {
      name: formData.name,
      clientName: resolvedClientName || null,
      description: formData.description,
      projectTypes: formData.projectTypes,
      status: formData.status,
      startDate: formData.startDate || null,
      endDate: formData.endDate || null,
      memberIds: formData.memberIds || [],
      ...(sync.shouldWriteOwnership ? sync.patch : {}),
      updatedAt: serverTimestamp(),
    });

    for (const accId of sync.accountIdsToUnlink) {
      await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, accId), {
        linkedProjectIds: arrayRemove(editingProject.id),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
    for (const accId of sync.accountIdsToLink) {
      await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, accId), {
        linkedProjectIds: arrayUnion(editingProject.id),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }

    if (formData.memberIds && formData.memberIds.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: formData.memberIds,
        title: `Project Updated: ${formData.name}`,
        body: `Project details or team assignments were updated for "${formData.name}".`,
        tab: "tasks",
      }).catch(() => {});
    }

    void notifyAdmins(db, {
      ...resolveAdminNotifyTarget(amEmail),
      category: "project",
      eventType: "project_updated",
      title: `Project Updated: ${formData.name}`,
      body: `${actorName} updated project "${formData.name}".`,
      href: isSuperAdmin
        ? `/admin/projects?project=${encodeURIComponent(editingProject.id)}`
        : `/admin/workspace?tab=projects&project=${encodeURIComponent(editingProject.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      projectId: editingProject.id,
    });
    toast.success("Project updated", { description: formData.name });
    void logActivity({
      action: "updated",
      entity: "project",
      entityId: editingProject.id,
      label: formData.name,
    });
  };

  const handleToggleProjectStatus = async (project: Project) => {
    const nextStatus = project.status === "completed" ? "active" : "completed";
    try {
      await updateDoc(doc(db, "projects", project.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });
      if (project.memberIds && project.memberIds.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: project.memberIds,
          title:
            nextStatus === "completed"
              ? `Project Completed: ${project.name}`
              : `Project Reopened: ${project.name}`,
          body: `Project "${project.name}" is now marked as ${nextStatus}.`,
          tab: "tasks",
        }).catch(() => {});
      }
      const currentAdmin = getAuth().currentUser;
      const actor = resolveTaskActor(currentAdmin);
      void notifyAdmins(db, {
        ...resolveAdminNotifyTarget(project.accountManagerEmail),
        category: "project",
        eventType: "project_status",
        title:
          nextStatus === "completed"
            ? `Project Completed: ${project.name}`
            : `Project Reopened: ${project.name}`,
        body: `${actor.name} marked "${project.name}" as ${nextStatus}.`,
        href: isSuperAdmin
          ? `/admin/projects?project=${encodeURIComponent(project.id)}`
          : `/admin/workspace?tab=projects&project=${encodeURIComponent(project.id)}`,
        actorUid: currentAdmin?.uid,
        actorName: actor.name,
        projectId: project.id,
      });
      toast.success(nextStatus === "completed" ? "Project marked complete" : "Project reopened");
      void logActivity({
        action: "status",
        entity: "project",
        entityId: project.id,
        label: project.name,
        detail: nextStatus === "completed" ? "→ completed" : "→ reopened",
      });
    } catch (err) {
      console.error("[workspace] toggle project status failed", err);
      toast.error("Could not update project status");
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    const pool = isSuperAdmin ? projects : myProjects;
    const proj = pool.find((p) => p.id === projectId);
    if (!proj) return;
    if (!isSuperAdmin && !isSoleProjectOwner(proj, currentEmail, myAccountIdSet)) {
      toast.error("Only Super Admin or the sole Account Manager can delete this project", {
        description: "Remove it from your workspace instead if you no longer manage it.",
      });
      return;
    }
    const taskPool = isSuperAdmin ? tasks : myTasks;
    const linkedTasks = taskPool.filter((t) => t.projectId === projectId);

    const ok = await confirmDialog({
      title: `Delete "${proj.name}"?`,
      message:
        linkedTasks.length > 0
          ? `This project has ${linkedTasks.length} task(s). They will be permanently deleted too.`
          : "This action cannot be undone.",
      tone: "danger",
      confirmLabel: "Delete project",
      requireText: linkedTasks.length > 0 ? "DELETE" : undefined,
    });
    if (!ok) return;

    try {
      for (const t of linkedTasks) {
        await deleteDoc(doc(db, "tasks", t.id));
      }
      for (const accId of getProjectAccountIds(proj)) {
        const linkedAcc = accounts.find((a) => a.id === accId);
        if (linkedAcc && canManageAccount(linkedAcc)) {
          await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, linkedAcc.id), {
            linkedProjectIds: arrayRemove(projectId),
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
      }
      await deleteDoc(doc(db, "projects", projectId));
      if (projectUrl === projectId) setProjectUrl("");
      toast.success("Project deleted", {
        description: linkedTasks.length ? `${linkedTasks.length} task(s) removed` : undefined,
      });
      void logActivity({
        action: "deleted",
        entity: "project",
        entityId: projectId,
        label: proj.name,
        detail: linkedTasks.length ? `${linkedTasks.length} tasks` : undefined,
      });
    } catch (err) {
      console.error("[workspace] delete project failed", err);
      toast.error("Could not delete project");
    }
  };

  // ── Task CRUD Handlers ──
  const handleSaveTaskFromModal = async (formData: {
    title: string;
    description: string;
    department: string;
    priority: string;
    status: string;
    startDate: string;
    dueDate: string;
    photo: string;
    workerIds: string[];
    notificationMessage: string;
    briefItems?: BriefStrategyItem[];
    subtasks?: SubtaskItem[];
    projectId?: string | null;
    accountId?: string | null;
  }) => {
    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    const editingTask = effectiveTaskModalCtx?.editingTask ?? null;

    if (
      !isSuperAdmin &&
      formData.status === "completed" &&
      editingTask?.status !== "completed"
    ) {
      toast.warning("Only Sherif can mark a task completed");
      return;
    }

    const assignedWorkerNamesList = formData.workerIds.map((id) => {
      const w = workers.find((x) => x.id === id);
      return w ? getWorkerDisplayName(w, id) : id;
    });
    const assignedWorkerNames = assignedWorkerNamesList.join(", ");
    const assignedToVal =
      formData.workerIds.length === 1 ? formData.workerIds[0] : formData.workerIds;

    const ownProjectPool = isSuperAdmin ? projects : myProjects;
    const ownAccountPool = isSuperAdmin ? accounts : myAccounts;

    if (!editingTask) {
      const requestedProjectId =
        formData.projectId !== undefined
          ? formData.projectId
          : effectiveTaskModalCtx?.projectId ?? null;
      const targetProject = requestedProjectId
        ? ownProjectPool.find((p) => p.id === requestedProjectId) ?? null
        : null;

      const targetProjectAccountIds = targetProject
        ? getProjectAccountIds(targetProject, ownAccountPool)
        : [];
      const fallbackOwnedAccountId =
        targetProjectAccountIds.find((id) => ownAccountPool.some((a) => a.id === id)) ?? null;
      const requestedAccountId =
        formData.accountId !== undefined
          ? formData.accountId
          : fallbackOwnedAccountId;
      const targetAccount = requestedAccountId
        ? ownAccountPool.find((a) => a.id === requestedAccountId) ?? null
        : null;

      const safeStatus =
        !isSuperAdmin && formData.status === "completed"
          ? "assigned"
          : formData.status || "assigned";

      const attribution = buildTaskCreateAttribution({
        actor,
        assignedTo: assignedToVal,
        assignedWorkerName: assignedWorkerNames || "Unassigned",
        accountId: targetAccount?.id ?? null,
        accountName: targetAccount?.name ?? targetProject?.clientName ?? null,
        assignedAtValue: serverTimestamp(),
      });

      const payload: Record<string, unknown> = {
        title: formData.title,
        description: formData.description,
        department: formData.department,
        projectName: targetProject?.name || "",
        assignedTo: assignedToVal,
        assignedWorkerName: assignedWorkerNames || "Unassigned",
        priority: formData.priority,
        status: safeStatus,
        startDate: formData.startDate ? new Date(`${formData.startDate}T12:00:00Z`) : null,
        dueDate: formData.dueDate ? new Date(`${formData.dueDate}T12:00:00Z`) : null,
        photo: formData.photo || null,
        briefItems: sanitizeBriefItems(formData.briefItems),
        subtasks: sanitizeSubtasks(formData.subtasks),
        ...attribution,
        ...(safeStatus === "pending-approval"
          ? { sentToSherifReviewAt: serverTimestamp(), sentToSherifByName: actorName }
          : {}),
        createdAt: serverTimestamp(),
      };
      if (targetProject) payload.projectId = targetProject.id;

      const taskRef = await addDoc(collection(db, "tasks"), payload);

      if (targetProject && targetProject.status === "completed") {
        await updateDoc(doc(db, "projects", targetProject.id), {
          status: "active",
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }

      if (formData.workerIds.length > 0) {
        const copy = formatTaskAssignAlertCopy({
          actorName,
          taskTitle: formData.title,
          projectName: targetProject?.name ?? targetAccount?.name ?? null,
          customMessage: formData.notificationMessage || null,
          action: "assigned",
        });
        for (const workerId of formData.workerIds) {
          await addDoc(collection(db, "alerts"), {
            recipients: [workerId],
            title: copy.alertTitle,
            message: copy.alertMessage,
            type: "task_assigned",
            taskId: taskRef.id,
            projectId: targetProject?.id || null,
            projectName: targetProject?.name || targetAccount?.name || null,
            taskStage: safeStatus,
            assignedByName: actorName,
            assignedByEmail: actor.email,
            assignedByRole: actor.role,
            workerNames: assignedWorkerNamesList,
            priority: formData.priority || "medium",
            isRead: false,
            createdAt: serverTimestamp(),
            sentAt: serverTimestamp(),
            sentBy: actorName,
          }).catch(() => {});
        }
        void sendExpoPushToWorkers(db, {
          recipientUids: formData.workerIds,
          title: copy.pushTitle,
          body: copy.pushBody,
          taskId: taskRef.id,
          taskTitle: formData.title,
        }).catch(() => {});
      }

      void notifyAdmins(db, {
        ...resolveAdminNotifyTarget(targetProject?.accountManagerEmail ?? targetAccount?.ownerEmail),
        category: "task",
        eventType: "task_created",
        taskStage: safeStatus as StatusCategory,
        title: `Task Assigned by ${actorName}${targetProject ? ` (${targetProject.name})` : ""}: ${formData.title}`,
        body: `${actorName} assigned "${formData.title}" to ${assignedWorkerNames || "Unassigned"}.`,
        href: isSuperAdmin
          ? `/admin/tasks?task=${encodeURIComponent(taskRef.id)}`
          : `/admin/workspace?tab=tasks&task=${encodeURIComponent(taskRef.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        assignedByName: actorName,
        assignedByEmail: actor.email,
        workerNames: assignedWorkerNamesList,
        taskId: taskRef.id,
        projectId: targetProject?.id,
      });

      toast.success("Task created", {
        description: formData.workerIds.length
          ? `Assigned to ${assignedWorkerNames}`
          : formData.title,
      });
      void logActivity({
        action: "created",
        entity: "task",
        entityId: taskRef.id,
        label: formData.title,
        detail: targetProject?.name || targetAccount?.name || undefined,
      });
      return;
    }

    // Edit existing task
    const reassignAttribution = buildTaskReassignAttribution({
      actor,
      prevAssignedTo: editingTask.assignedTo,
      nextAssignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      prevHistory: editingTask.assignmentHistory,
      assignedAtValue: serverTimestamp(),
    });

    const cleanBrief = sanitizeBriefItems(formData.briefItems);
    const updatePayload: Record<string, unknown> = {
      title: formData.title,
      description: formData.description,
      department: formData.department,
      assignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      priority: formData.priority,
      status: formData.status,
      startDate: formData.startDate ? new Date(`${formData.startDate}T12:00:00Z`) : null,
      dueDate: formData.dueDate ? new Date(`${formData.dueDate}T12:00:00Z`) : null,
      photo: formData.photo || null,
      briefItems: cleanBrief,
      ...(cleanBrief.length === 0 ? { subtasks: [] } : {}),
      ...(formData.status === "pending-approval" && editingTask.status !== "pending-approval"
        ? { sentToSherifReviewAt: serverTimestamp(), sentToSherifByName: actorName, returnedBySherif: false }
        : {}),
      ...reassignAttribution,
      updatedAt: serverTimestamp(),
    };

    if (formData.projectId !== undefined) {
      const nextProj = formData.projectId
        ? ownProjectPool.find((p) => p.id === formData.projectId) ?? null
        : null;
      updatePayload.projectId = nextProj ? nextProj.id : null;
      updatePayload.projectName = nextProj ? nextProj.name : "";
    }
    if (formData.accountId !== undefined) {
      const nextAcc = formData.accountId
        ? ownAccountPool.find((a) => a.id === formData.accountId) ?? null
        : null;
      updatePayload.accountId = nextAcc ? nextAcc.id : null;
      updatePayload.accountName = nextAcc ? nextAcc.name : null;
    }

    await updateDoc(doc(db, "tasks", editingTask.id), updatePayload);

    const assigneesChanged = didAssigneesChange(editingTask.assignedTo, assignedToVal);
    const editProjId =
      formData.projectId !== undefined ? formData.projectId : editingTask.projectId ?? null;
    const editProjName =
      (editProjId ? ownProjectPool.find((p) => p.id === editProjId)?.name : null) ??
      editingTask.projectName ??
      null;
    const existingAssigner = resolveTaskAssigner(editingTask);
    const effectiveAssignerName = assigneesChanged
      ? actorName
      : existingAssigner.isLegacy
        ? actorName
        : existingAssigner.label;
    const effectiveAssignerEmail = assigneesChanged
      ? actor.email
      : existingAssigner.email || actor.email;

    if (formData.workerIds.length > 0) {
      const copy = formatTaskAssignAlertCopy({
        actorName,
        taskTitle: formData.title,
        projectName: editProjName,
        customMessage: formData.notificationMessage || null,
        action: assigneesChanged ? "reassigned" : "updated",
      });
      for (const workerId of formData.workerIds) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: assigneesChanged ? "task_assigned" : "task",
          taskId: editingTask.id,
          projectId: editProjId || null,
          projectName: editProjName,
          assignedByName: effectiveAssignerName,
          assignedByEmail: effectiveAssignerEmail,
          assignedByRole: assigneesChanged ? actor.role : (existingAssigner.role ?? actor.role),
          priority: formData.priority || "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {});
      }
      void sendExpoPushToWorkers(db, {
        recipientUids: formData.workerIds,
        title: copy.pushTitle,
        body: copy.pushBody,
        taskId: editingTask.id,
        taskTitle: formData.title,
      }).catch(() => {});
    }

    void notifyAdmins(db, {
      ...resolveAdminNotifyTarget(resolveTaskOwnerEmail(editingTask)),
      category: "task",
      eventType: assigneesChanged ? "task_assigned" : "task_updated",
      title: assigneesChanged
        ? `Task Assigned by ${actorName}: ${formData.title}`
        : `Task Updated by ${actorName}: ${formData.title}`,
      body: assigneesChanged
        ? `${actorName} assigned "${formData.title}" to ${assignedWorkerNames || "Unassigned"}.`
        : `${actorName} updated "${formData.title}".`,
      href: isSuperAdmin
        ? `/admin/tasks?task=${encodeURIComponent(editingTask.id)}`
        : `/admin/workspace?tab=tasks&task=${encodeURIComponent(editingTask.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      assignedByName: effectiveAssignerName,
      assignedByEmail: effectiveAssignerEmail,
      taskId: editingTask.id,
      projectId: editProjId || undefined,
    });
    toast.success("Task updated");
    void logActivity({
      action: "updated",
      entity: "task",
      entityId: editingTask.id,
      label: formData.title,
    });
  };

  const handleUpdateTaskField = async (
    updatedFields: Partial<TaskRow>,
    notificationMsg?: string,
  ) => {
    if (!activeTaskDrawer) return;
    try {
      const currentAdmin = getAuth().currentUser;
      const actor = resolveTaskActor(currentAdmin);
      const actorName = actor.name;

      const payload: Record<string, unknown> = {
        ...updatedFields,
        updatedAt: serverTimestamp(),
      };
      if (updatedFields.status === "completed" && !isSuperAdmin) {
        toast.warning("Only Sherif can mark a task completed");
        return;
      }
      if (updatedFields.subtasks !== undefined) {
        payload.subtasks = sanitizeSubtasks(updatedFields.subtasks);
      }
      if (updatedFields.briefItems !== undefined) {
        payload.briefItems = sanitizeBriefItems(updatedFields.briefItems);
      }
      if (updatedFields.submissions !== undefined) {
        payload.submissions = sanitizeSubmissions(updatedFields.submissions);
      }
      if (updatedFields.edits !== undefined) {
        payload.edits = sanitizeTaskEdits(updatedFields.edits);
      }
      if (updatedFields.assignedTo !== undefined) {
        const reassignAttr = buildTaskReassignAttribution({
          actor,
          prevAssignedTo: activeTaskDrawer.assignedTo,
          nextAssignedTo: updatedFields.assignedTo,
          assignedWorkerName:
            updatedFields.assignedWorkerName ??
            activeTaskDrawer.assignedWorkerName ??
            "Unassigned",
          prevHistory: activeTaskDrawer.assignmentHistory,
          assignedAtValue: serverTimestamp(),
        });
        Object.assign(payload, reassignAttr);
      }

      await updateDoc(doc(db, "tasks", activeTaskDrawer.id), payload);

      const nextTitle = updatedFields.title || activeTaskDrawer.title;
      const ids = getAssigneeIds(updatedFields.assignedTo ?? activeTaskDrawer.assignedTo);
      const assigneesChanged =
        updatedFields.assignedTo !== undefined &&
        didAssigneesChange(activeTaskDrawer.assignedTo, updatedFields.assignedTo);
      const existingAssigner = resolveTaskAssigner(activeTaskDrawer);
      const effectiveAssignerName = assigneesChanged
        ? actorName
        : existingAssigner.isLegacy
          ? actorName
          : existingAssigner.label;
      const effectiveAssignerEmail = assigneesChanged
        ? actor.email
        : existingAssigner.email || actor.email;
      const drawerProjName =
        (activeTaskDrawer.projectId
          ? projects.find((p) => p.id === activeTaskDrawer.projectId)?.name
          : null) ??
        activeTaskDrawer.projectName ??
        null;
      const copy = formatTaskAssignAlertCopy({
        actorName,
        taskTitle: nextTitle,
        projectName: drawerProjName,
        customMessage: notificationMsg || null,
        action: assigneesChanged ? "reassigned" : "updated",
      });

      if (ids.length > 0) {
        if (assigneesChanged) {
          for (const workerId of ids) {
            await addDoc(collection(db, "alerts"), {
              recipients: [workerId],
              title: copy.alertTitle,
              message: copy.alertMessage,
              type: "task_assigned",
              taskId: activeTaskDrawer.id,
              projectId: activeTaskDrawer.projectId || null,
              projectName: drawerProjName,
              assignedByName: effectiveAssignerName,
              assignedByEmail: effectiveAssignerEmail,
              assignedByRole: actor.role,
              priority: updatedFields.priority || activeTaskDrawer.priority || "medium",
              isRead: false,
              createdAt: serverTimestamp(),
              sentAt: serverTimestamp(),
              sentBy: actorName,
            }).catch(() => {});
          }
        }
        void sendExpoPushToWorkers(db, {
          recipientUids: ids,
          title: copy.pushTitle,
          body: copy.pushBody,
          taskId: activeTaskDrawer.id,
          taskTitle: nextTitle,
        }).catch(() => {});
      }
      void notifyAdmins(db, {
        ...resolveAdminNotifyTarget(resolveTaskOwnerEmail(activeTaskDrawer)),
        category: "task",
        eventType: assigneesChanged ? "task_assigned" : "task_field_updated",
        title: assigneesChanged
          ? `Task Assigned by ${actorName}: ${nextTitle}`
          : `Task Updated by ${actorName}: ${nextTitle}`,
        body: copy.alertMessage,
        href: isSuperAdmin
          ? `/admin/tasks?task=${encodeURIComponent(activeTaskDrawer.id)}`
          : `/admin/workspace?tab=tasks&task=${encodeURIComponent(activeTaskDrawer.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        assignedByName: effectiveAssignerName,
        assignedByEmail: effectiveAssignerEmail,
        taskId: activeTaskDrawer.id,
        projectId: activeTaskDrawer.projectId,
      });
    } catch (err) {
      console.error("[workspace] update task field failed", err);
      toast.error("Failed to save update");
    }
  };

  const handleQuickUpdateStatus = async (taskId: string, newStatus: string) => {
    const pool = isSuperAdmin ? tasks : myTasks;
    const t = pool.find((x) => x.id === taskId);
    if (newStatus === "completed" && !isSuperAdmin) {
      toast.warning("Only Sherif can mark a task completed", {
        description: "Send this task to Review by Sherif first.",
      });
      return;
    }
    const callerRole: AdminRole = isSuperAdmin ? "super_admin" : "ops_admin";
    try {
      if (t && newStatus === "pending-approval" && t.status !== "pending-approval") {
        const statusProjName =
          (t.projectId ? projects.find((p) => p.id === t.projectId)?.name : null) ??
          t.projectName ??
          null;
        await sendTaskToSherifReview(db, {
          task: t,
          workers,
          projectName: statusProjName,
          currentUser: getAuth().currentUser,
          callerRole,
        });
        toast.success("Sent to Review by Sherif");
        return;
      }
      if (t && newStatus === "completed" && isSuperAdmin) {
        const statusProjName =
          (t.projectId ? projects.find((p) => p.id === t.projectId)?.name : null) ??
          t.projectName ??
          null;
        await approveTaskBySherif(db, {
          task: t,
          workers,
          projectName: statusProjName,
          currentUser: getAuth().currentUser,
          callerRole: "super_admin",
        });
        toast.success("Approved & marked completed by Sherif");
        return;
      }
      await updateDoc(doc(db, "tasks", taskId), {
        status: newStatus,
        updatedAt: serverTimestamp(),
      });
      if (t) {
        const currentAdmin = getAuth().currentUser;
        const actor = resolveTaskActor(currentAdmin);
        const existingAssigner = resolveTaskAssigner(t);
        const statusLabel = newStatus.replace(/-/g, " ");
        const statusProjName =
          (t.projectId ? projects.find((p) => p.id === t.projectId)?.name : null) ??
          t.projectName ??
          null;
        const copy = formatTaskAssignAlertCopy({
          actorName: actor.name,
          taskTitle: t.title,
          projectName: statusProjName,
          customMessage: `moved to ${statusLabel}`,
          action: "status",
        });
        const ids = getAssigneeIds(t.assignedTo);
        if (ids.length > 0) {
          void sendExpoPushToWorkers(db, {
            recipientUids: ids,
            title: copy.pushTitle,
            body: copy.pushBody,
            taskId,
            taskTitle: t.title,
          }).catch(() => {});
        }
        void notifyAdmins(db, {
          ...resolveAdminNotifyTarget(resolveTaskOwnerEmail(t)),
          category: "task",
          eventType: "task_status_changed",
          taskStage: newStatus as StatusCategory,
          title: `Task Status · ${actor.name}: ${t.title}`,
          body: `${actor.name} moved "${t.title}" to ${statusLabel}.`,
          href: isSuperAdmin
            ? `/admin/tasks?task=${encodeURIComponent(taskId)}`
            : `/admin/workspace?tab=tasks&task=${encodeURIComponent(taskId)}`,
          actorUid: currentAdmin?.uid,
          actorName: actor.name,
          assignedByName: existingAssigner.isLegacy ? null : existingAssigner.label,
          assignedByEmail: existingAssigner.email,
          taskId,
          projectId: t.projectId,
        });
      }
      void logActivity({
        action: "status",
        entity: "task",
        entityId: taskId,
        label: t?.title || taskId,
        detail: `→ ${newStatus}`,
      });
    } catch {
      toast.error("Could not update status");
    }
  };

  const handleQuickUpdatePriority = async (taskId: string, newPriority: string) => {
    try {
      await updateDoc(doc(db, "tasks", taskId), {
        priority: newPriority,
        updatedAt: serverTimestamp(),
      });
    } catch {
      toast.error("Could not update priority");
    }
  };

  const handleApproveTask = async (task: TaskRow) => {
    if (!isSuperAdmin) {
      toast.warning("Only Sherif can approve and mark a task completed", {
        description: "Send this task to Review by Sherif first.",
      });
      return;
    }
    try {
      const approveProjName =
        (task.projectId ? projects.find((p) => p.id === task.projectId)?.name : null) ??
        task.projectName ??
        null;
      await approveTaskBySherif(db, {
        task,
        workers,
        projectName: approveProjName,
        currentUser: getAuth().currentUser,
        callerRole: "super_admin",
      });

      if (task.projectId) {
        const pool = isSuperAdmin ? tasks : myTasks;
        const otherTasks = pool.filter((t) => t.projectId === task.projectId && t.id !== task.id);
        const allDone =
          otherTasks.length === 0 || otherTasks.every((t) => t.status === "completed");
        if (allDone && (isSuperAdmin || myProjectIdSet.has(task.projectId))) {
          void updateDoc(doc(db, "projects", task.projectId), {
            status: "completed",
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
      }
      toast.success("Task approved & completed by Sherif", { description: task.title });
    } catch (err) {
      console.error("[workspace] approve task failed", err);
      toast.error(err instanceof Error ? err.message : "Failed to approve task");
    }
  };

  const handleRejectTask = async (task: TaskRow) => {
    const reason = await promptDialog({
      title: isSuperAdmin
        ? `Edits by Sherif on "${task.title}"`
        : `Request edits on "${task.title}"`,
      message: isSuperAdmin
        ? "Task returns to AM Edit with Edits by Sherif and notifies Worker & Account Manager."
        : "Enter file edit notes to log on this task.",
      placeholder: "Which file and what edits are needed?",
      multiline: true,
      confirmLabel: isSuperAdmin ? "Send Edits by Sherif" : "Send Edits",
    });
    if (reason === null) return;

    try {
      const rejectProjName =
        (task.projectId ? projects.find((p) => p.id === task.projectId)?.name : null) ??
        task.projectName ??
        null;
      await returnTaskWithFileEdits(db, {
        task,
        workers,
        projectName: rejectProjName,
        currentUser: getAuth().currentUser,
        callerRole: isSuperAdmin ? "super_admin" : "ops_admin",
        newEdits: [
          {
            fileName: task.submissions?.[0]?.title || "General Deliverable",
            fileLink: task.submissions?.[0]?.link,
            notes: reason.trim() || "Needs revision",
          },
        ],
        targetStatus: "edit",
      });
      toast.success(isSuperAdmin ? "Returned to AM Edit (Edits by Sherif)" : "Edits logged", {
        description: task.title,
      });
    } catch (err) {
      console.error("[workspace] reject task failed", err);
      toast.error("Failed to return task with edits");
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    const pool = isSuperAdmin ? tasks : myTasks;
    const t = pool.find((x) => x.id === taskId);
    const ok = await confirmDialog({
      title: `Delete ${t?.title ? `"${t.title}"` : "this task"}?`,
      message: "The task and its history will be permanently removed.",
      tone: "danger",
      confirmLabel: "Delete task",
    });
    if (!ok) return;
    try {
      await deleteDoc(doc(db, "tasks", taskId));
      if (taskUrl === taskId) setTaskUrl("");
      toast.success("Task deleted");
      void logActivity({
        action: "deleted",
        entity: "task",
        entityId: taskId,
        label: t?.title || taskId,
      });
    } catch {
      toast.error("Could not delete task");
    }
  };

  const openAddAccountModal = (prefill?: Partial<WorkspaceAccountFormInput> | null) => {
    setModalPrefill(prefill ?? null);
    setShowAddModal(true);
  };

  if (loading) {
    return (
      <div className="space-y-4 py-4">
        <div className="h-16 w-full rounded-2xl mft-skeleton" />
        <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-28 rounded-2xl mft-skeleton" />
          ))}
        </div>
        <div className="h-72 w-full rounded-2xl mft-skeleton" />
      </div>
    );
  }

  const scopedProjectsForAccountView = isSuperAdmin ? projects : myProjects;
  const scopedTasksForAccountView = isSuperAdmin ? tasks : myTasks;

  const renderAccountCards = (list: WorkspaceAccount[]) => (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      {list.map((acc) => {
        const linkedProjs = getProjectsForAccount(acc, scopedProjectsForAccountView);
        const accTasks = getTasksForAccount(
          acc,
          scopedProjectsForAccountView,
          scopedTasksForAccountView,
        );
        const doneCount = accTasks.filter((t) => t.status === "completed").length;
        const reviewCount = accTasks.filter((t) => t.status === "pending-approval").length;
        const pct = accTasks.length > 0 ? Math.round((doneCount / accTasks.length) * 100) : 0;
        const ownerProf = getAccountManagerProfile(acc.ownerEmail, acc.ownerName);
        const statusCfg = ACCOUNT_STATUS_CONFIG[acc.status] ?? ACCOUNT_STATUS_CONFIG.active;
        const prioCfg = ACCOUNT_PRIORITY_CONFIG[acc.priority] ?? ACCOUNT_PRIORITY_CONFIG.normal;
        const manageable = canManageAccount(acc);
        const sharedInfo = isSuperAdmin ? sharedSummaryByAccountId.get(acc.id) : undefined;
        const sharedOwnerNames = sharedInfo
          ? sharedInfo.ownerEmails.map((e) => getAccountManagerProfile(e).name).join(" + ")
          : null;

        return (
          <div
            key={acc.id}
            onClick={() => setActiveAccountId(acc.id)}
            className={`ui-card ui-card-hover group flex cursor-pointer flex-col justify-between p-5 ${
              sharedInfo ? "border-violet-200/90" : ""
            }`}
          >
            <div>
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold uppercase ${statusCfg.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${statusCfg.dot}`} />
                    {statusCfg.label}
                  </span>
                  <span className={`rounded-full border px-2 py-0.5 text-[10px] ${prioCfg.badge}`}>
                    {prioCfg.label}
                  </span>
                  {sharedOwnerNames && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-800">
                      <span className="h-1.5 w-1.5 rounded-full bg-violet-500" />
                      Shared · {sharedOwnerNames}
                    </span>
                  )}
                </div>
                {reviewCount > 0 && (
                  <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-code text-[10px] font-bold text-amber-800">
                    {reviewCount} review
                  </span>
                )}
              </div>

              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-base font-bold text-zinc-950 transition-colors group-hover:text-red-600">
                    {acc.name}
                  </h3>
                  <p className="mt-0.5 truncate text-xs text-zinc-500">
                    {acc.industry || "Client Account"}
                    {acc.code ? ` · ${acc.code}` : ""}
                  </p>
                </div>
              </div>

              {/* Owner Pill + Inline Super Admin Reassign */}
              <div
                className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3 py-2"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg font-code text-[10px] font-bold ${ownerProf.accentClass}`}
                  >
                    {ownerProf.initials}
                  </span>
                  <span className="truncate text-xs font-semibold text-zinc-900">
                    {ownerProf.name}
                  </span>
                </div>
                {isSuperAdmin ? (
                  <select
                    aria-label={`Reassign ${acc.name}`}
                    disabled={busyAccountId === acc.id}
                    value={(acc.ownerEmail || "").toLowerCase()}
                    onChange={(e) => void handleReassignOwner(acc, e.target.value)}
                    className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-semibold text-zinc-700 disabled:opacity-50"
                  >
                    {amDirectory.map((am) => (
                      <option key={am.email} value={am.email}>
                        {am.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="font-code text-[10px] text-zinc-400">Your account</span>
                )}
              </div>

              {/* Linked Projects Pills */}
              <div className="mt-3 flex flex-wrap gap-1.5">
                {linkedProjs.length === 0 ? (
                  <span className="text-[11px] text-zinc-400">No linked projects yet</span>
                ) : (
                  <>
                    {linkedProjs.slice(0, 3).map((p) => {
                      const projShared = isProjectShared(p, accounts);
                      return (
                        <span
                          key={p.id}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium ${
                            projShared
                              ? "border-violet-200 bg-violet-50 text-violet-800"
                              : "border-zinc-200 bg-white text-zinc-700"
                          }`}
                        >
                          {projShared && <span className="h-1.5 w-1.5 rounded-full bg-violet-500" />}
                          {p.name}
                        </span>
                      );
                    })}
                    {linkedProjs.length > 3 && (
                      <span className="rounded-lg bg-zinc-100 px-2 py-0.5 font-code text-[10px] font-semibold text-zinc-600">
                        +{linkedProjs.length - 3} more
                      </span>
                    )}
                  </>
                )}
              </div>

              {/* Progress Bar */}
              <div className="mt-4 border-t border-zinc-100 pt-3">
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
                  <span>
                    {doneCount}/{accTasks.length} directives done
                  </span>
                  <span className="font-code font-semibold text-zinc-800">{pct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
                  <div
                    className="h-full rounded-full bg-emerald-500 transition-all"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Footer Controls */}
            <div
              className="mt-4 flex items-center justify-between border-t border-zinc-100 pt-3 text-xs"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-1.5">
                {manageable && (
                  <>
                    <button
                      type="button"
                      onClick={() => setEditingAccount(acc)}
                      className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const ok = await confirmDialog({
                          title: `Remove "${acc.name}"?`,
                          message:
                            "Projects and tasks stay intact; only the workspace link is removed.",
                          tone: "danger",
                          confirmLabel: "Remove",
                        });
                        if (ok) await handleDeleteAccount(acc);
                      }}
                      className="cursor-pointer rounded-lg px-2 py-1 text-[11px] font-semibold text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600"
                    >
                      Remove
                    </button>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setActiveAccountId(acc.id)}
                className="cursor-pointer font-semibold text-red-600 hover:text-red-700"
              >
                Open Account →
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderAccountTable = (list: WorkspaceAccount[]) => (
    <div
      tabIndex={0}
      role="region"
      aria-labelledby="workspace-accounts-table-caption"
      className="ui-card mft-table-wrapper"
    >
      <table className="w-full min-w-[760px] text-left text-xs">
        <caption id="workspace-accounts-table-caption" className="sr-only">
          Account Manager Workspace Accounts Matrix
        </caption>
        <thead>
          <tr className="border-b border-zinc-200 bg-zinc-50/95 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            <th scope="col" className="px-4 py-3">Account</th>
            <th scope="col" className="px-4 py-3">Owner AM</th>
            <th scope="col" className="px-4 py-3">Status &amp; Priority</th>
            <th scope="col" className="px-4 py-3">Linked Projects</th>
            <th scope="col" className="px-4 py-3">Task Progress</th>
            <th scope="col" className="px-4 py-3 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100">
          {list.map((acc) => {
            const linkedProjs = getProjectsForAccount(acc, scopedProjectsForAccountView);
            const accTasks = getTasksForAccount(
              acc,
              scopedProjectsForAccountView,
              scopedTasksForAccountView,
            );
            const doneCount = accTasks.filter((t) => t.status === "completed").length;
            const pct = accTasks.length > 0 ? Math.round((doneCount / accTasks.length) * 100) : 0;
            const ownerProf = getAccountManagerProfile(acc.ownerEmail, acc.ownerName);
            const statusCfg = ACCOUNT_STATUS_CONFIG[acc.status] ?? ACCOUNT_STATUS_CONFIG.active;
            const prioCfg = ACCOUNT_PRIORITY_CONFIG[acc.priority] ?? ACCOUNT_PRIORITY_CONFIG.normal;
            const manageable = canManageAccount(acc);
            const sharedInfo = isSuperAdmin ? sharedSummaryByAccountId.get(acc.id) : undefined;
            const sharedOwnerNames = sharedInfo
              ? sharedInfo.ownerEmails.map((e) => getAccountManagerProfile(e).name).join(" + ")
              : null;

            return (
              <tr
                key={acc.id}
                onClick={() => setActiveAccountId(acc.id)}
                className="cursor-pointer transition-colors hover:bg-zinc-50/80"
              >
                <td className="px-4 py-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="font-semibold text-zinc-950">{acc.name}</p>
                    {sharedOwnerNames && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-800">
                        <span className="h-1.5 w-1.5 rounded-full bg-violet-500" />
                        Shared · {sharedOwnerNames}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-500">
                    {acc.industry || "Client Account"}
                    {acc.code ? ` · ${acc.code}` : ""}
                  </p>
                </td>
                <td className="px-4 py-3.5" onClick={(e) => e.stopPropagation()}>
                  {isSuperAdmin ? (
                    <select
                      aria-label={`Reassign owner for ${acc.name}`}
                      disabled={busyAccountId === acc.id}
                      value={(acc.ownerEmail || "").toLowerCase()}
                      onChange={(e) => void handleReassignOwner(acc, e.target.value)}
                      className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-semibold text-zinc-800 disabled:opacity-50"
                    >
                      {amDirectory.map((am) => (
                        <option key={am.email} value={am.email}>
                          {am.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-800">
                      <span
                        className={`flex h-5 w-5 items-center justify-center rounded-md font-code text-[9.5px] font-bold ${ownerProf.accentClass}`}
                      >
                        {ownerProf.initials}
                      </span>
                      {ownerProf.name}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusCfg.badge}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${statusCfg.dot}`} />
                      {statusCfg.label}
                    </span>
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] ${prioCfg.badge}`}>
                      {prioCfg.label}
                    </span>
                  </div>
                </td>
                <td className="px-4 py-3.5">
                  {linkedProjs.length === 0 ? (
                    <span className="text-zinc-400">None</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {linkedProjs.slice(0, 2).map((p) =>
                        isSuperAdmin ? (
                          <Link
                            key={p.id}
                            href={`/admin/projects?project=${encodeURIComponent(p.id)}`}
                            onClick={(e) => e.stopPropagation()}
                            className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:border-zinc-300"
                          >
                            {p.name}
                          </Link>
                        ) : (
                          <button
                            key={p.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openProjectInline(p.id);
                            }}
                            className="cursor-pointer rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:border-zinc-300 hover:text-zinc-950"
                          >
                            {p.name}
                          </button>
                        ),
                      )}
                      {linkedProjs.length > 2 && (
                        <span className="font-code text-[10px] text-zinc-500">
                          +{linkedProjs.length - 2}
                        </span>
                      )}
                    </div>
                  )}
                </td>
                <td className="min-w-[140px] px-4 py-3.5">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100">
                      <div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="font-code text-[11px] font-semibold tabular-nums text-zinc-700">
                      {doneCount}/{accTasks.length}
                    </span>
                  </div>
                </td>
                <td className="px-4 py-3.5 text-right" onClick={(e) => e.stopPropagation()}>
                  <div className="inline-flex items-center gap-1.5">
                    {manageable && (
                      <button
                        type="button"
                        onClick={() => setEditingAccount(acc)}
                        className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-50"
                      >
                        Edit
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveAccountId(acc.id)}
                      className="cursor-pointer rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-zinc-800"
                    >
                      Inspect
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Slim Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-zinc-950">
            {isSuperAdmin ? "Account Managers & Workspaces" : `${currentProfile.name}\u2019s Workspace`}
          </h1>
          <p className="mt-0.5 text-xs text-zinc-500">
            {isSuperAdmin
              ? "Client accounts, linked projects, live AM shift status & directive attribution."
              : "Your client accounts, studio projects, group chats & team directives."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isSuperAdmin && (
            <button
              type="button"
              id="btn-workspace-settings"
              onClick={() => setSettingsPopoverOpen((v) => !v)}
              aria-expanded={settingsPopoverOpen}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                settingsPopoverOpen
                  ? "border-zinc-900 bg-zinc-900 text-white"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span>⚙ Settings</span>
              <span
                className={`rounded-full px-1.5 py-[1px] font-code text-[9.5px] font-bold ${
                  workspaceSettings.allowAmChooseProjects
                    ? "bg-emerald-500/20 text-emerald-700"
                    : "bg-zinc-200 text-zinc-600"
                }`}
              >
                Self-Pick: {workspaceSettings.allowAmChooseProjects ? "ON" : "OFF"}
              </span>
            </button>
          )}

          {!isSuperAdmin && canChooseProjects && availableToJoinProjects.length > 0 && (
            <button
              type="button"
              id="btn-header-choose-projects"
              onClick={() => setShowClaimModal(true)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100"
            >
              <span>Choose Projects</span>
              <span className="rounded-full bg-amber-600 px-1.5 py-[1px] font-code text-[10px] font-bold text-white">
                {availableToJoinProjects.length}
              </span>
            </button>
          )}

          {/* Compact Secondary + Menu */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setQuickCreateOpen((v) => !v)}
              aria-expanded={quickCreateOpen}
              className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
            >
              + More ▾
            </button>
            {quickCreateOpen && (
              <div className="absolute right-0 mt-1.5 w-48 rounded-xl border border-zinc-200 bg-white py-1 shadow-xl z-40 animate-scale-in">
                <button
                  type="button"
                  id="btn-add-workspace-project"
                  onClick={() => {
                    setQuickCreateOpen(false);
                    setProjectModalCtx({ editingProject: null });
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                >
                  <span>{isSuperAdmin ? "+ Add Project for AM" : "+ New Project"}</span>
                </button>
                {!isSuperAdmin && (
                  <button
                    type="button"
                    id="btn-add-workspace-task"
                    onClick={() => {
                      setQuickCreateOpen(false);
                      setTaskModalCtx({ editingTask: null });
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                  >
                    <span>+ Assign Task</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            id="btn-add-workspace-account"
            onClick={() => openAddAccountModal(null)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm shadow-red-600/20 transition-all hover:bg-red-700 active:scale-[0.99]"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.25}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
            <span>{isSuperAdmin ? "Add Account for AM" : "Add Account"}</span>
          </button>
        </div>
      </div>

      {/* Super Admin Settings Popover Panel (opened via ⚙ Settings button) */}
      {isSuperAdmin && settingsPopoverOpen && (
        <div
          id="am-project-selection-control"
          className="ui-card flex flex-col gap-3 border-zinc-200/90 bg-white p-4 sm:flex-row sm:items-center sm:justify-between animate-fade-in"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-bold text-zinc-950">
                Account Manager Project Selection
              </p>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-code text-[10px] font-semibold ${
                  workspaceSettings.allowAmChooseProjects
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                    : "border-zinc-200 bg-zinc-100 text-zinc-600"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    workspaceSettings.allowAmChooseProjects ? "bg-emerald-500" : "bg-zinc-400"
                  }`}
                />
                {workspaceSettings.allowAmChooseProjects ? "Enabled" : "Locked to Super Admin"}
              </span>
            </div>
            <p className="text-[11px] text-zinc-500">
              {workspaceSettings.allowAmChooseProjects
                ? workspaceSettings.allowedAmEmails.length === 0
                  ? "Both Account Managers can add/join any studio project into their workspace (including co-working on the same client)."
                  : `Only selected Account Managers (${workspaceSettings.allowedAmEmails.map((e) => getAccountManagerProfile(e).name).join(", ")}) can choose or join projects.`
                : "Only Super Admin can assign projects to workspaces. Account Managers still see all studio projects in the Projects tab."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50/80 px-3 py-1.5 text-xs font-semibold text-zinc-800">
              <input
                type="checkbox"
                checked={workspaceSettings.allowAmChooseProjects}
                disabled={savingSettings}
                onChange={(e) =>
                  void handleUpdateWorkspaceSettings({
                    allowAmChooseProjects: e.target.checked,
                  })
                }
                className="h-4 w-4 cursor-pointer accent-red-600"
              />
              <span>Allow AMs to choose projects</span>
            </label>

            {workspaceSettings.allowAmChooseProjects && (
              <>
                <div className="flex flex-wrap items-center gap-1 rounded-xl border border-zinc-200 bg-white p-1">
                  <button
                    type="button"
                    disabled={savingSettings}
                    onClick={() => void handleUpdateWorkspaceSettings({ allowedAmEmails: [] })}
                    className={`cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      workspaceSettings.allowedAmEmails.length === 0
                        ? "bg-zinc-900 text-white"
                        : "text-zinc-600 hover:bg-zinc-100"
                    }`}
                  >
                    All AMs
                  </button>
                  {opsManagers.map((am) => {
                    const isExplicit = workspaceSettings.allowedAmEmails.includes(am.email);
                    return (
                      <button
                        key={am.email}
                        type="button"
                        disabled={savingSettings}
                        onClick={() => {
                          const current = workspaceSettings.allowedAmEmails;
                          const next = current.includes(am.email)
                            ? current.filter((x) => x !== am.email)
                            : [...current, am.email];
                          const normalized =
                            next.length >= opsManagers.length &&
                            opsManagers.every((m) => next.includes(m.email))
                              ? []
                              : next;
                          void handleUpdateWorkspaceSettings({ allowedAmEmails: normalized });
                        }}
                        className={`cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                          isExplicit
                            ? "bg-sky-600 text-white"
                            : "text-zinc-600 hover:bg-zinc-100"
                        }`}
                      >
                        {am.name}
                      </button>
                    );
                  })}
                </div>

                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-zinc-700">
                  <input
                    type="checkbox"
                    checked={workspaceSettings.allowAmUnclaim}
                    disabled={savingSettings}
                    onChange={(e) =>
                      void handleUpdateWorkspaceSettings({
                        allowAmUnclaim: e.target.checked,
                      })
                    }
                    className="h-3.5 w-3.5 cursor-pointer accent-amber-600"
                  />
                  <span>Allow release</span>
                </label>
              </>
            )}

            <button
              type="button"
              onClick={() => setSettingsPopoverOpen(false)}
              className="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Top KPIs / Workload Cards */}
      {isSuperAdmin ? (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {workloads.map((wl) => {
            const selected =
              amFilterUrl.toLowerCase() === wl.profile.email &&
              (superTab === "who-works" || superTab === "who-assigned");
            const shiftSess = todayAmShiftByEmail.get(wl.profile.email.toLowerCase());
            const shiftMs = shiftSess
              ? effectiveSessionWorkMs(shiftSess, liveNowMs, {
                  standardHours:
                    typeof shiftSess.standardHours === "number" && shiftSess.standardHours > 0
                      ? shiftSess.standardHours
                      : 8,
                })
              : 0;
            const shiftBadge =
              wl.profile.role === "ops_admin"
                ? !shiftSess
                  ? {
                      label: "Not Clocked In",
                      cls: "border-zinc-200 bg-zinc-50 text-zinc-500",
                      dot: "bg-zinc-400",
                    }
                  : shiftSess.isActive
                    ? shiftSess.presenceStatus === "idle"
                      ? {
                          label: `Idle · ${formatHoursMinutes(shiftMs)}`,
                          cls: "border-red-200 bg-red-50 text-red-700",
                          dot: "bg-red-500",
                        }
                      : {
                          label: `On Shift · ${formatHoursMinutes(shiftMs)}`,
                          cls: "border-emerald-200 bg-emerald-50 text-emerald-700",
                          dot: "bg-emerald-500",
                        }
                    : {
                        label: `Shift Done · ${formatHoursMinutes(shiftMs)}`,
                        cls: "border-blue-200 bg-blue-50 text-blue-700",
                        dot: "bg-blue-500",
                      }
                : null;
            return (
              <button
                key={wl.profile.email}
                type="button"
                onClick={() => {
                  if (superTab !== "who-assigned") {
                    setTabUrl("who-works");
                  }
                  setAmFilterUrl(selected ? "all" : wl.profile.email);
                }}
                className={`ui-card ui-card-hover cursor-pointer p-4 text-left transition-all ${
                  selected ? "ring-2 ring-zinc-900 bg-zinc-50/70" : ""
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl font-code text-xs font-bold ${wl.profile.accentClass}`}
                    >
                      {wl.profile.initials}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-zinc-950">{wl.profile.name}</p>
                      <p className="truncate font-code text-[10px] text-zinc-500">
                        {wl.profile.email}
                      </p>
                    </div>
                  </div>
                  {wl.pendingReviewCount > 0 && (
                    <span className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-code text-[10px] font-bold text-amber-800">
                      {wl.pendingReviewCount} rev
                    </span>
                  )}
                </div>
                {shiftBadge && (
                  <div className="mt-2.5 flex items-center">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-code text-[10px] font-semibold ${shiftBadge.cls}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${shiftBadge.dot}`} />
                      {shiftBadge.label}
                    </span>
                  </div>
                )}
                <div className="mt-3.5 grid grid-cols-4 gap-1 rounded-xl border border-zinc-100 bg-zinc-50/80 py-2 text-center">
                  <div>
                    <p className="font-code text-sm font-bold tabular-nums text-zinc-950">
                      {wl.ownedAccounts.length}
                    </p>
                    <p className="text-[9px] font-semibold uppercase text-zinc-500">Accts</p>
                  </div>
                  <div>
                    <p className="font-code text-sm font-bold tabular-nums text-zinc-950">
                      {wl.linkedProjectsCount}
                    </p>
                    <p className="text-[9px] font-semibold uppercase text-zinc-500">Proj</p>
                  </div>
                  <div>
                    <p className="font-code text-sm font-bold tabular-nums text-sky-700">
                      {wl.tasksAssignedByCount}
                    </p>
                    <p className="text-[9px] font-semibold uppercase text-zinc-500">Assigned</p>
                  </div>
                  <div>
                    <p
                      className={`font-code text-sm font-bold tabular-nums ${
                        wl.openTasksCount > 0 ? "text-amber-700" : "text-zinc-400"
                      }`}
                    >
                      {wl.openTasksCount}
                    </p>
                    <p className="text-[9px] font-semibold uppercase text-zinc-500">Open</p>
                  </div>
                </div>
              </button>
            );
          })}

          {/* Shared (Both AMs) KPI Card */}
          <button
            type="button"
            id="kpi-shared-both-ams"
            onClick={() => {
              setTabUrl("who-works");
              setAmFilterUrl(amFilterUrl === "shared" ? "all" : "shared");
            }}
            className={`ui-card ui-card-hover cursor-pointer p-4 text-left transition-all ${
              amFilterUrl === "shared" && superTab === "who-works"
                ? "ring-2 ring-violet-600 bg-violet-50/50"
                : sharedAccounts.length > 0 || sharedProjects.length > 0
                  ? "border-violet-200 bg-violet-50/25"
                  : ""
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-violet-800">
                Shared (Both AMs)
              </span>
              <span className="rounded-lg bg-violet-100 px-2 py-0.5 font-code text-xs font-bold text-violet-900">
                {sharedAccounts.length}
              </span>
            </div>
            <p className="mt-2 font-code text-xs font-bold text-violet-950">
              {sharedAccounts.length} Shared Account{sharedAccounts.length === 1 ? "" : "s"} ·{" "}
              {sharedProjects.length} Shared Project{sharedProjects.length === 1 ? "" : "s"}
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-600">
              {sharedAccounts.length > 0 || sharedProjects.length > 0
                ? "Accounts or projects where both AMs are working together."
                : "No overlapping accounts or projects between AMs yet."}
            </p>
            <p className="mt-2 text-[11px] font-semibold text-violet-700">
              {amFilterUrl === "shared" ? "Showing shared →" : "Inspect overlap →"}
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setTabUrl("who-works");
              setAmFilterUrl(amFilterUrl === "unassigned" ? "all" : "unassigned");
            }}
            className={`ui-card ui-card-hover cursor-pointer p-4 text-left transition-all ${
              amFilterUrl === "unassigned" && superTab === "who-works"
                ? "ring-2 ring-amber-500 bg-amber-50/40"
                : unassignedProjects.length > 0
                  ? "border-amber-200 bg-amber-50/20"
                  : ""
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                Unassigned Projects
              </span>
              <span className="rounded-lg bg-amber-100 px-2 py-0.5 font-code text-xs font-bold text-amber-900">
                {unassignedProjects.length}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-zinc-600">
              {unassignedProjects.length > 0
                ? `${unassignedProjects.length} project(s) not linked to any AM account yet.`
                : "All studio projects have an Account Manager owner."}
            </p>
            <p className="mt-2.5 text-[11px] font-semibold text-amber-800">
              {amFilterUrl === "unassigned" ? "Showing unassigned →" : "Click to assign →"}
            </p>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => {
              setTabUrl("accounts");
              setProjectUrl("");
            }}
            className="ui-card ui-card-hover cursor-pointer p-4 text-left"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              My Accounts
            </span>
            <p className="mt-1.5 font-code text-2xl font-bold tabular-nums text-zinc-950">
              {myAccounts.length}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              {myAccounts.filter((a) => a.status === "active").length} active
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setTabUrl("projects");
              setProjectUrl("");
            }}
            className="ui-card ui-card-hover cursor-pointer p-4 text-left"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              My Projects
            </span>
            <p className="mt-1.5 font-code text-2xl font-bold tabular-nums text-blue-700">
              {myProjects.length}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              {myProjects.filter((p) => (p.status || "active") === "active").length} active
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setTabUrl("tasks");
              setTaskStatusUrl("all");
            }}
            className="ui-card ui-card-hover cursor-pointer p-4 text-left"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              My Tasks
            </span>
            <p className="mt-1.5 font-code text-2xl font-bold tabular-nums text-sky-700">
              {myTasks.length}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">{myOpenTasksCount} open</p>
          </button>

          <button
            type="button"
            onClick={() => {
              setTabUrl("tasks");
              setTaskStatusUrl("edit");
            }}
            className={`ui-card ui-card-hover cursor-pointer p-4 text-left ${
              myTasks.filter((t) => t.status === "edit").length > 0 ? "border-violet-200 bg-violet-50/25" : ""
            }`}
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              AM Edit Queue
            </span>
            <p
              className={`mt-1.5 font-code text-2xl font-bold tabular-nums ${
                myTasks.filter((t) => t.status === "edit").length > 0 ? "text-violet-700" : "text-zinc-400"
              }`}
            >
              {myTasks.filter((t) => t.status === "edit").length}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              {myPendingReviewCount > 0 ? `${myPendingReviewCount} in Review by Sherif` : "Click to review edits →"}
            </p>
          </button>
        </div>
      )}

      {/* Account Manager Studio Project Discovery Strip (Super Admin settings live in ⚙ Settings header button) */}
      {!isSuperAdmin && availableToJoinProjects.length > 0 ? (
        canChooseProjects ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200/80 bg-amber-50/50 px-3.5 py-2">
            <p className="text-xs font-semibold text-amber-950">
              {availableToJoinProjects.length} studio project
              {availableToJoinProjects.length === 1 ? "" : "s"} available to add or co-work
            </p>
            <button
              type="button"
              onClick={() => setShowClaimModal(true)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-amber-700"
            >
              <span>Choose Projects ({availableToJoinProjects.length})</span>
            </button>
          </div>
        ) : (
          <div className="rounded-xl border border-zinc-200 bg-zinc-50/80 px-3.5 py-2 text-[11px] text-zinc-600">
            Project workspace assignment is managed by Super Admin. You can still view all studio projects in the Projects tab.
          </div>
        )
      ) : null}

      {/* Accessible Role-Scoped Main Tabs (WAI-ARIA roving tabindex + keyboard navigation) */}
      {(() => {
        const activeTabs = isSuperAdmin
          ? ([
              { id: "who-works" as const, label: "Who Works On What", count: accounts.length },
              { id: "who-assigned" as const, label: "Who Assigned What", count: tasks.length },
              { id: "personal" as const, label: "My Personal Accounts", count: myAccounts.length },
            ] as const)
          : ([
              { id: "accounts" as const, label: "My Accounts", count: myAccounts.length },
              { id: "projects" as const, label: "My Projects", count: myProjects.length },
              { id: "tasks" as const, label: "My Tasks", count: myTasks.length },
            ] as const);
        const activeTabId = isSuperAdmin ? superTab : amTab;

        const activateTabById = (id: string) => {
          if (isSuperAdmin) {
            setTabUrl(id as SuperTab);
          } else {
            setTabUrl(id as AmTab);
            if (id !== "projects") setProjectUrl("");
          }
          tabRefs.current[id]?.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "smooth",
          });
        };

        const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
          if (
            e.key !== "ArrowRight" &&
            e.key !== "ArrowLeft" &&
            e.key !== "Home" &&
            e.key !== "End"
          ) {
            return;
          }
          e.preventDefault();
          let nextIdx = idx;
          if (e.key === "ArrowRight") nextIdx = (idx + 1) % activeTabs.length;
          else if (e.key === "ArrowLeft")
            nextIdx = (idx - 1 + activeTabs.length) % activeTabs.length;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = activeTabs.length - 1;
          const nextId = activeTabs[nextIdx].id;
          activateTabById(nextId);
          tabRefs.current[nextId]?.focus();
        };

        return (
          <div
            role="tablist"
            aria-label="Workspace sections"
            className="flex items-center gap-1 overflow-x-auto border-b border-zinc-200 pb-0.5"
          >
            {activeTabs.map((t, idx) => {
              const selected = activeTabId === t.id;
              return (
                <button
                  key={t.id}
                  ref={(el) => {
                    tabRefs.current[t.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`workspace-tab-${t.id}`}
                  aria-selected={selected}
                  aria-controls="workspace-tabpanel"
                  tabIndex={selected ? 0 : -1}
                  onClick={() => activateTabById(t.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`mft-tab-btn inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold transition-colors ${
                    selected ? "text-zinc-950" : "text-zinc-500 hover:text-zinc-900"
                  }`}
                >
                  <span>{t.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                      selected ? "bg-red-600 text-white" : "bg-zinc-100 text-zinc-600"
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>
        );
      })()}

      {/* TAB CONTENT */}
      <div
        id="workspace-tabpanel"
        role="tabpanel"
        aria-labelledby={`workspace-tab-${isSuperAdmin ? superTab : amTab}`}
      >
        {isSuperAdmin && superTab === "who-assigned" ? (
          <TaskAttributionLedger
            tasks={tasks}
            projects={projects}
            accounts={accounts}
            workers={workers}
            lockedAssignerEmail={null}
            externalAssignerFilter={
              amFilterUrl === "unassigned" || amFilterUrl === "shared" ? "all" : amFilterUrl
            }
            onExternalAssignerFilterChange={(next) => setAmFilterUrl(next)}
            isSuperAdmin={isSuperAdmin}
            actorName={currentProfile.name}
          />
        ) : !isSuperAdmin && amTab === "projects" ? (
          activeProject ? (
            <WorkspaceProjectDetail
              project={activeProject}
              tasks={activeProjectTasks}
              workers={workers}
              linkedAccount={activeProjectAccount}
              callerRole={isSuperAdmin ? "super_admin" : "ops_admin"}
              canDeleteProject={isSoleProjectOwner(activeProject, currentEmail, myAccountIdSet)}
              unreadTaskIdSet={unreadTaskIdSet}
              unreadChatCount={unreadByProject.get(activeProject.id) ?? 0}
              activeView={activeProjectView}
              onChangeView={(v) => setViewUrl(v)}
              onBack={() => setProjectUrl("")}
              onEditProject={() => setProjectModalCtx({ editingProject: activeProject })}
              onToggleProjectStatus={() => handleToggleProjectStatus(activeProject)}
              onDeleteProject={() => handleDeleteProject(activeProject.id)}
              onOpenAccount={(accId) => setActiveAccountId(accId)}
              onCreateTask={(prefill) =>
                setTaskModalCtx({
                  editingTask: null,
                  projectId: activeProject.id,
                  prefillStatus: prefill?.status,
                  prefillPriority: prefill?.priority,
                })
              }
              onSelectTask={(t) => setTaskUrl(t.id)}
              onOpenEditTask={(t) =>
                setTaskModalCtx({ editingTask: t, projectId: activeProject.id })
              }
              onDeleteTask={handleDeleteTask}
              onApproveTask={handleApproveTask}
              onRejectTask={handleRejectTask}
              onQuickUpdateStatus={handleQuickUpdateStatus}
              onQuickUpdatePriority={handleQuickUpdatePriority}
              onOpenGlobalVaultSearch={() => setShowGlobalVaultSearch(true)}
            />
          ) : (
            <WorkspaceMyProjectsTab
              projects={myProjects}
              tasks={myTasks}
              accounts={myAccounts}
              currentEmail={currentEmail}
              unreadByProject={unreadByProject}
              unassignedProjectsCount={availableToJoinProjects.length}
              canChooseProjects={canChooseProjects}
              canUnclaimProjects={canUnclaimProjects}
              onOpenProject={(pid) => openProjectInline(pid)}
              onCreateProject={() => setProjectModalCtx({ editingProject: null })}
              onEditProject={(p) => setProjectModalCtx({ editingProject: p })}
              onDeleteProject={handleDeleteProject}
              onReleaseProject={handleReleaseProject}
              onOpenClaimModal={() => setShowClaimModal(true)}
            />
          )
        ) : !isSuperAdmin && amTab === "tasks" ? (
          <WorkspaceMyTasksTab
            tasks={myTasks}
            projects={myProjects}
            accounts={myAccounts}
            workers={workers}
            unreadTaskIdSet={unreadTaskIdSet}
            callerRole={isSuperAdmin ? "super_admin" : "ops_admin"}
            statusFilter={taskStatusUrl || "all"}
            onStatusFilterChange={(next) => setTaskStatusUrl(next)}
            onOpenCreateTask={() => setTaskModalCtx({ editingTask: null })}
            onSelectTask={(t) => setTaskUrl(t.id)}
            onOpenEditTask={(t) => setTaskModalCtx({ editingTask: t })}
            onApproveTask={handleApproveTask}
            onRejectTask={handleRejectTask}
            onQuickUpdateStatus={handleQuickUpdateStatus}
            onDeleteTask={handleDeleteTask}
            onOpenProject={(pid) => openProjectInline(pid)}
          />
        ) : (
          <div className="space-y-5">
            {/* Super Admin ONLY: Collapsible Unassigned Clients & Projects Accordion */}
            {isSuperAdmin && unassignedClientSuggestions.length > 0 && (
              <div className="rounded-xl border border-amber-200/80 bg-amber-50/45 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setUnassignedOpen((v) => !v)}
                    aria-expanded={unassignedOpen}
                    className="inline-flex cursor-pointer items-center gap-2 text-left text-xs font-bold text-amber-950"
                  >
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-amber-200/80 text-[10px]">
                      {unassignedOpen ? "▾" : "▸"}
                    </span>
                    <span>
                      Unassigned Clients &amp; Projects ({unassignedProjects.length} project
                      {unassignedProjects.length === 1 ? "" : "s"} · {unassignedClientSuggestions.length} group
                      {unassignedClientSuggestions.length === 1 ? "" : "s"})
                    </span>
                  </button>
                  {unassignedOpen && unassignedClientSuggestions.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllUnassigned((prev) => !prev)}
                      className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100/70"
                    >
                      {showAllUnassigned
                        ? "Show fewer"
                        : `Show all (${unassignedClientSuggestions.length})`}
                    </button>
                  )}
                </div>
                {unassignedOpen && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {(showAllUnassigned
                    ? unassignedClientSuggestions
                    : unassignedClientSuggestions.slice(0, 8)
                  ).map((s) => {
                    const projectSummary =
                      s.projectNames.length === 1 &&
                      s.projectNames[0].trim().toLowerCase() === s.clientName.trim().toLowerCase()
                        ? null
                        : s.projectNames.slice(0, 2).join(", ") +
                          (s.projectNames.length > 2 ? ` +${s.projectNames.length - 2}` : "");
                    return (
                      <div
                        key={`${s.clientName}-${s.projectIds[0]}`}
                        className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-white px-3 py-2 text-xs shadow-2xs"
                      >
                        <div>
                          <span className="font-semibold text-zinc-950">{s.clientName}</span>
                          {projectSummary && (
                            <span className="ml-1.5 text-[11px] text-zinc-500">
                              ({projectSummary})
                            </span>
                          )}
                          <span className="ml-1.5 font-code text-[10px] text-zinc-500">
                            {s.projectIds.length} proj · {s.openTasksCount} open
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          {opsManagers.map((am) => (
                            <button
                              key={am.email}
                              type="button"
                              onClick={() =>
                                void handleQuickAssignUnassignedDirect(
                                  s.clientName,
                                  s.projectIds,
                                  s.projectNames,
                                  am.email,
                                )
                              }
                              className="cursor-pointer rounded-lg border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10.5px] font-semibold text-sky-800 transition-colors hover:bg-sky-600 hover:text-white"
                            >
                              Assign → {am.name}
                            </button>
                          ))}
                          {opsManagers.length >= 2 && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleQuickAssignUnassignedDirect(
                                  s.clientName,
                                  s.projectIds,
                                  s.projectNames,
                                  opsManagers.map((m) => m.email),
                                )
                              }
                              className="cursor-pointer rounded-lg border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10.5px] font-semibold text-violet-800 transition-colors hover:bg-violet-600 hover:text-white"
                              title={`Assign to ${opsManagers.map((m) => m.name).join(" + ")} together`}
                            >
                              Both
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                )}
              </div>
            )}

            {/* Filter Toolbar */}
            <div className="ui-card flex flex-wrap items-center justify-between gap-3 p-3.5">
              <div className="flex flex-1 flex-wrap items-center gap-2 min-w-[240px]">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search accounts, projects, industry, services..."
                  aria-label="Search workspace accounts"
                  className="min-w-[200px] flex-1 max-w-sm rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
                />

                {isSuperAdmin && superTab === "who-works" && (
                  <>
                    <select
                      value={amFilterUrl}
                      onChange={(e) => setAmFilterUrl(e.target.value)}
                      aria-label="Filter by Account Manager"
                      className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-semibold text-zinc-700"
                    >
                      <option value="all">All Account Managers</option>
                      <option value="shared">
                        Shared · Both AMs ({sharedAccounts.length})
                      </option>
                      {amDirectory.map((am) => (
                        <option key={am.email} value={am.email}>
                          {am.name} ({am.email})
                        </option>
                      ))}
                      <option value="unassigned">Unassigned Projects Only</option>
                    </select>
                    <button
                      type="button"
                      onClick={() =>
                        setAmFilterUrl(amFilterUrl === "shared" ? "all" : "shared")
                      }
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                        amFilterUrl === "shared"
                          ? "border-violet-600 bg-violet-600 text-white"
                          : sharedAccounts.length > 0
                            ? "border-violet-200 bg-violet-50 text-violet-800 hover:bg-violet-100"
                            : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100"
                      }`}
                    >
                      <span>Shared · Both AMs</span>
                      <span
                        className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                          amFilterUrl === "shared"
                            ? "bg-white/20 text-white"
                            : "bg-white text-violet-800"
                        }`}
                      >
                        {sharedAccounts.length}
                      </span>
                    </button>
                  </>
                )}

                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
                  aria-label="Filter by account status"
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-medium text-zinc-700"
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="onboarding">Onboarding</option>
                  <option value="paused">Paused</option>
                  <option value="archived">Archived</option>
                </select>

                <select
                  value={priorityFilter}
                  onChange={(e) => setPriorityFilter(e.target.value as typeof priorityFilter)}
                  aria-label="Filter by account priority"
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-medium text-zinc-700"
                >
                  <option value="all">All Priorities</option>
                  <option value="high">High Priority</option>
                  <option value="normal">Normal</option>
                  <option value="low">Low</option>
                </select>

                {(search ||
                  statusFilter !== "all" ||
                  priorityFilter !== "all" ||
                  (isSuperAdmin && amFilterUrl !== "all")) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("all");
                      setPriorityFilter("all");
                      if (isSuperAdmin) setAmFilterUrl("all");
                    }}
                    className="cursor-pointer px-2 text-xs font-semibold text-red-600 hover:underline"
                  >
                    Reset
                  </button>
                )}
              </div>

              <div className="inline-flex items-center rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode("cards")}
                  className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition-all ${
                    viewMode === "cards"
                      ? "bg-white text-zinc-950 shadow-2xs"
                      : "text-zinc-500 hover:text-zinc-900"
                  }`}
                >
                  Cards
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("table")}
                  className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition-all ${
                    viewMode === "table"
                      ? "bg-white text-zinc-950 shadow-2xs"
                      : "text-zinc-500 hover:text-zinc-900"
                  }`}
                >
                  Table
                </button>
              </div>
            </div>

            {/* Super Admin ONLY: Collapsible Shared Accounts & Projects Accordion */}
            {isSuperAdmin &&
              superTab === "who-works" &&
              amFilterUrl !== "unassigned" &&
              (amFilterUrl === "shared" || filteredSharedAccounts.length > 0) && (() => {
                const isSharedExpanded = sharedPanelOpen || amFilterUrl === "shared";
                return (
                <div
                  id="shared-accounts-projects-panel"
                  className="rounded-xl border border-violet-200/80 bg-violet-50/35 px-3.5 py-2.5 space-y-3"
                >
                  <button
                    type="button"
                    onClick={() => setSharedPanelOpen((v) => !v)}
                    aria-expanded={isSharedExpanded}
                    className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-violet-200/80 text-[10px] text-violet-900">
                        {isSharedExpanded ? "▾" : "▸"}
                      </span>
                      <h2 className="text-xs font-bold text-violet-950">
                        Shared Accounts &amp; Projects (Working Together)
                      </h2>
                      <span className="rounded-full bg-violet-600 px-2 py-0.5 font-code text-[10px] font-bold text-white">
                        {filteredSharedAccounts.length} shared
                      </span>
                    </div>
                    <span className="text-[11px] font-medium text-violet-700">
                      {isSharedExpanded ? "Collapse" : "Expand overlap"}
                    </span>
                  </button>

                  {isSharedExpanded && (filteredSharedAccounts.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-violet-200 bg-white/80 p-6 text-center">
                      <p className="text-xs font-semibold text-zinc-900">
                        No shared accounts or overlapping projects yet
                      </p>
                      <p className="mt-1 text-[11px] text-zinc-500">
                        When Doaa and Gloria both add the same client account or co-work on a project, it will appear here with per-AM task counts.
                      </p>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                      {filteredSharedAccounts.map((s) => {
                        const reasonLabel =
                          s.matchReason === "both"
                            ? "Same Account + Shared Projects"
                            : s.matchReason === "same_account_name"
                              ? "Same Account Name"
                              : "Shared Project";
                        const sharedProjSet = new Set(s.sharedProjectIds);
                        return (
                          <div
                            key={s.key}
                            className="rounded-xl border border-violet-200/80 bg-white p-4 shadow-2xs space-y-3"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p className="text-sm font-bold text-zinc-950">
                                    {s.displayName}
                                  </p>
                                  <span className="rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-800">
                                    Shared · {s.ownerEmails.length} AMs
                                  </span>
                                </div>
                                <p className="mt-0.5 text-[11px] font-medium text-violet-700">
                                  {reasonLabel}
                                </p>
                              </div>
                              <span className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-code text-[10px] font-semibold text-zinc-700">
                                {s.openTasksCount} open task{s.openTasksCount === 1 ? "" : "s"}
                              </span>
                            </div>

                            {/* Co-working AM Badges & Per-AM Task Breakdown */}
                            <div className="flex flex-wrap items-center gap-2">
                              {s.ownerEmails.map((email) => {
                                const prof = getAccountManagerProfile(email);
                                const count = s.tasksByAm[email] ?? 0;
                                return (
                                  <span
                                    key={email}
                                    className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-800"
                                  >
                                    <span
                                      className={`flex h-4 w-4 items-center justify-center rounded font-code text-[9px] font-bold ${prof.accentClass}`}
                                    >
                                      {prof.initials}
                                    </span>
                                    <span>{prof.name}:</span>
                                    <span className="font-code font-bold text-zinc-950">
                                      {count} task{count === 1 ? "" : "s"}
                                    </span>
                                  </span>
                                );
                              })}
                            </div>

                            {/* Linked Workspace Accounts */}
                            {s.accounts.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                <span className="font-semibold text-zinc-500">Accounts:</span>
                                {s.accounts.map((acc) => {
                                  const p = getAccountManagerProfile(acc.ownerEmail, acc.ownerName);
                                  return (
                                    <button
                                      key={acc.id}
                                      type="button"
                                      onClick={() => setActiveAccountId(acc.id)}
                                      className="cursor-pointer rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-semibold text-zinc-800 hover:border-violet-300 hover:bg-violet-50"
                                    >
                                      {acc.name} ({p.name})
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {/* Linked & Shared Projects with Quick Doaa / Gloria / Both Toggle */}
                            {s.projects.length > 0 && (
                              <div className="space-y-1.5 border-t border-zinc-100 pt-2.5">
                                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                                  Linked Projects ({s.projects.length})
                                </p>
                                <div className="space-y-1.5">
                                  {s.projects.map((projLike) => {
                                    const fullProj = projects.find((x) => x.id === projLike.id);
                                    if (!fullProj) return null;
                                    const currentAms = getProjectAmEmails(fullProj, accounts);
                                    const isBoth =
                                      opsManagers.length >= 2 &&
                                      opsManagers.every((m) => currentAms.includes(m.email));
                                    const isSharedRow = sharedProjSet.has(fullProj.id);
                                    return (
                                      <div
                                        key={fullProj.id}
                                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-2.5 py-1.5"
                                      >
                                        <div className="flex min-w-0 items-center gap-1.5">
                                          <Link
                                            href={`/admin/projects?project=${encodeURIComponent(fullProj.id)}`}
                                            className="truncate text-xs font-semibold text-zinc-900 hover:text-red-600"
                                          >
                                            {fullProj.name}
                                          </Link>
                                          {isSharedRow && (
                                            <span className="shrink-0 rounded bg-violet-100 px-1.5 py-[1px] text-[9.5px] font-semibold text-violet-800">
                                              Shared
                                            </span>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-1">
                                          {opsManagers.map((am) => {
                                            const onlyThis =
                                              currentAms.length === 1 &&
                                              currentAms[0] === am.email;
                                            return (
                                              <button
                                                key={am.email}
                                                type="button"
                                                disabled={busyProjectId === fullProj.id}
                                                onClick={() =>
                                                  void handleSetProjectManagers(fullProj, [
                                                    am.email,
                                                  ])
                                                }
                                                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[10px] font-semibold transition-colors disabled:opacity-50 ${
                                                  onlyThis
                                                    ? "border-sky-600 bg-sky-600 text-white"
                                                    : "border-zinc-200 bg-white text-zinc-600 hover:border-sky-300 hover:text-sky-700"
                                                }`}
                                              >
                                                {am.name}
                                              </button>
                                            );
                                          })}
                                          {opsManagers.length >= 2 && (
                                            <button
                                              type="button"
                                              disabled={busyProjectId === fullProj.id}
                                              onClick={() =>
                                                void handleSetProjectManagers(
                                                  fullProj,
                                                  opsManagers.map((m) => m.email),
                                                )
                                              }
                                              className={`cursor-pointer rounded-md border px-2 py-0.5 text-[10px] font-semibold transition-colors disabled:opacity-50 ${
                                                isBoth
                                                  ? "border-violet-600 bg-violet-600 text-white"
                                                  : "border-zinc-200 bg-white text-zinc-600 hover:border-violet-300 hover:text-violet-700"
                                              }`}
                                            >
                                              Both
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
                );
              })()}

            {/* Unassigned Projects Detail List (Super Admin ONLY) */}
            {isSuperAdmin && amFilterUrl === "unassigned" && superTab === "who-works" ? (
              unassignedProjects.length === 0 ? (
                <div className="ui-card p-12 text-center">
                  <p className="text-sm font-semibold text-zinc-900">All projects are assigned</p>
                  <p className="mt-1 text-xs text-zinc-500">
                    Every project in the studio is linked to an Account Manager workspace.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
                  {unassignedProjects.map((p) => {
                    const displayClient = resolveDisplayClientLabel(p.clientName, p.name);
                    return (
                      <div key={p.id} className="ui-card flex flex-col justify-between p-4">
                        <div>
                          <p className="text-sm font-bold text-zinc-950">{p.name}</p>
                          <p className="mt-0.5 text-xs text-zinc-500">
                            {displayClient.toLowerCase() !== p.name.trim().toLowerCase()
                              ? `${displayClient} · `
                              : ""}
                            {p.status || "active"}
                          </p>
                        </div>
                        <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-3">
                          {opsManagers.map((am) => (
                            <button
                              key={am.email}
                              type="button"
                              onClick={() =>
                                void handleQuickAssignUnassignedDirect(
                                  displayClient,
                                  [p.id],
                                  [p.name],
                                  am.email,
                                )
                              }
                              className="cursor-pointer rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-[11px] font-semibold text-sky-800 transition-colors hover:bg-sky-600 hover:text-white"
                            >
                              Assign → {am.name}
                            </button>
                          ))}
                          {opsManagers.length >= 2 && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleQuickAssignUnassignedDirect(
                                  displayClient,
                                  [p.id],
                                  [p.name],
                                  opsManagers.map((m) => m.email),
                                )
                              }
                              className="cursor-pointer rounded-lg border border-violet-200 bg-violet-50 px-2.5 py-1 text-[11px] font-semibold text-violet-800 transition-colors hover:bg-violet-600 hover:text-white"
                            >
                              Assign → Both
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : isSuperAdmin && amFilterUrl === "shared" && superTab === "who-works" && visibleAccounts.length === 0 ? null : visibleAccounts.length === 0 ? (
              <div className="ui-card p-12 text-center">
                <p className="text-sm font-semibold text-zinc-900">
                  {(isSuperAdmin ? accounts.length : myAccounts.length) === 0
                    ? "No workspace accounts yet"
                    : "No accounts match your current filters"}
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  {isSuperAdmin
                    ? "Add a client account for Doaa, Gloria, or yourself — or assign an unassigned project above."
                    : "Click \"Add Account\" to add a client brand to your workspace and start creating its projects."}
                </p>
                <button
                  type="button"
                  onClick={() => openAddAccountModal(null)}
                  className="mt-4 brutal-btn"
                >
                  + Add Account
                </button>
              </div>
            ) : viewMode === "cards" ? (
              renderAccountCards(visibleAccounts)
            ) : (
              renderAccountTable(visibleAccounts)
            )}
          </div>
        )}
      </div>

      {/* Add Account Modal */}
      {showAddModal && authUser && (
        <AccountModalForm
          prefill={modalPrefill}
          projects={isSuperAdmin || canChooseProjects ? projects : myProjects}
          portals={isSuperAdmin ? portals : []}
          currentEmail={currentEmail}
          isSuperAdmin={isSuperAdmin}
          canChooseProjects={canChooseProjects}
          onClose={() => {
            setShowAddModal(false);
            setModalPrefill(null);
          }}
          onSubmit={handleCreateAccount}
        />
      )}

      {/* Edit Account Modal */}
      {editingAccount && authUser && (
        <AccountModalForm
          initialAccount={editingAccount}
          projects={isSuperAdmin || canChooseProjects ? projects : myProjects}
          portals={isSuperAdmin ? portals : []}
          currentEmail={currentEmail}
          isSuperAdmin={isSuperAdmin}
          canChooseProjects={canChooseProjects}
          onClose={() => setEditingAccount(null)}
          onSubmit={handleUpdateAccount}
        />
      )}

      {/* Account Detail Drawer */}
      {activeAccount && (
        <AccountDetailDrawer
          key={activeAccount.id}
          account={activeAccount}
          projects={scopedProjectsForAccountView}
          tasks={scopedTasksForAccountView}
          workers={workers}
          portals={isSuperAdmin ? portals : []}
          canManage={canManageAccount(activeAccount)}
          isSuperAdmin={isSuperAdmin}
          onClose={() => setActiveAccountId(null)}
          onEdit={(acc) => {
            setActiveAccountId(null);
            setEditingAccount(acc);
          }}
          onDelete={handleDeleteAccount}
          onReassignOwner={handleReassignOwner}
          onCreateProjectInAccount={(acc) => {
            setActiveAccountId(null);
            setProjectModalCtx({
              editingProject: null,
              prefillAccountId: acc.id,
              prefillClientName: acc.name,
              prefillOwnerEmail: acc.ownerEmail,
            });
          }}
          onOpenProject={!isSuperAdmin ? (pid) => openProjectInline(pid) : undefined}
          onOpenTask={!isSuperAdmin ? (tid) => openTaskInline(tid) : undefined}
        />
      )}

      {/* Create / Edit Project Modal (Both AM Private Workspace & Super Admin "+ Add Project for AM") */}
      {effectiveProjectModalCtx && authUser && (
        <ProjectModalForm
          initialProject={effectiveProjectModalCtx.editingProject}
          prefillAccountId={effectiveProjectModalCtx.prefillAccountId}
          prefillClientName={effectiveProjectModalCtx.prefillClientName}
          prefillOwnerEmail={effectiveProjectModalCtx.prefillOwnerEmail}
          workers={workers}
          workspaceAccounts={isSuperAdmin ? accounts : myAccounts}
          isSuperAdmin={isSuperAdmin}
          canChooseProjects={canChooseProjects}
          currentEmail={currentEmail}
          onClose={() => {
            setProjectModalCtx(null);
            if (newUrl === "1") setNewUrl("");
          }}
          onSubmit={handleSaveProject}
        />
      )}

      {/* Choose / Join Studio Projects Modal (Account Manager ONLY, gated by settings/workspace) */}
      {showClaimModal && !isSuperAdmin && canChooseProjects && authUser && (
        <ClaimUnassignedProjectsModal
          unassignedProjects={availableToJoinProjects}
          tasks={tasks}
          myAccounts={myAccounts}
          currentUid={authUser.uid}
          currentEmail={currentEmail}
          currentName={currentProfile.name}
          onClose={() => setShowClaimModal(false)}
        />
      )}

      {/* Create / Edit Task Modal (Inside My Projects OR My Tasks) */}
      {effectiveTaskModalCtx && authUser && (
        <TaskModalForm
          initialTask={effectiveTaskModalCtx.editingTask}
          callerRole={isSuperAdmin ? "super_admin" : "ops_admin"}
          projectId={effectiveTaskModalCtx.projectId}
          projectName={
            effectiveTaskModalCtx.projectId
              ? myProjects.find((p) => p.id === effectiveTaskModalCtx.projectId)?.name
              : undefined
          }
          selectableProjects={effectiveTaskModalCtx.projectId ? undefined : myProjects}
          selectableAccounts={effectiveTaskModalCtx.projectId ? undefined : myAccounts}
          prefillStatus={effectiveTaskModalCtx.prefillStatus}
          prefillPriority={effectiveTaskModalCtx.prefillPriority}
          workers={workers}
          onClose={() => {
            setTaskModalCtx(null);
            if (newUrl === "1") setNewUrl("");
          }}
          onSubmit={handleSaveTaskFromModal}
        />
      )}

      {/* Full Task Detail Drawer (Live Task Chat, Assignees, Brief & Strategy, Submissions, Edits) */}
      {activeTaskDrawer && (
        <TaskDetailDrawer
          task={activeTaskDrawer}
          workers={workers}
          callerRole={isSuperAdmin ? "super_admin" : "ops_admin"}
          projectName={
            (activeTaskDrawer.projectId
              ? (isSuperAdmin ? projects : myProjects).find(
                  (p) => p.id === activeTaskDrawer.projectId,
                )?.name
              : undefined) || activeTaskDrawer.projectName
          }
          onClose={() => setTaskUrl("")}
          onUpdateTask={handleUpdateTaskField}
          onApproveTask={handleApproveTask}
          onRejectTask={handleRejectTask}
          onDeleteTask={handleDeleteTask}
        />
      )}
      {/* Global Smart Vault Search Modal */}
      {showGlobalVaultSearch && (
        <GlobalVaultSearchModal
          projects={projects}
          callerRole={isSuperAdmin ? "super_admin" : "ops_admin"}
          onClose={() => setShowGlobalVaultSearch(false)}
          onOpenProjectVault={(pid) => {
            if (!isSuperAdmin && myProjects.some((p) => p.id === pid)) {
              setTabUrl("projects");
              setProjectUrl(pid);
              setViewUrl("vault");
            } else {
              window.location.href = `/admin/projects?project=${encodeURIComponent(pid)}&view=vault`;
            }
          }}
        />
      )}
    </div>
  );
}
