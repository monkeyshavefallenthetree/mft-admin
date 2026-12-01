"use client";

import { useEffect, useState, useMemo } from "react";
import {
  collection,
  onSnapshot,
  query,
  where,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  serverTimestamp,
  arrayUnion,
  arrayRemove,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import {
  sendExpoPushToWorkers,
  subscribeAdminChatNotifications,
  type ChatNotification,
} from "@/lib/chatNotifications";
import { getAuth, onAuthStateChanged } from "firebase/auth";
import { toast, confirmDialog, promptDialog } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import { getAccountManagerProfile, resolveAdminRole } from "@/lib/admin/nav";
import {
  buildTaskCreateAttribution,
  buildTaskReassignAttribution,
  didAssigneesChange,
  formatTaskAssignAlertCopy,
  resolveTaskActor,
  resolveTaskAssigner,
} from "@/lib/admin/taskAttribution";
import {
  WORKSPACE_ACCOUNTS_COLLECTION,
  computeProjectEditOwnershipSync,
  getProjectAccountIds,
  getProjectAmEmails,
  isProjectManagedByAm,
  isSoleProjectOwner,
  type WorkspaceAccount,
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
import { claimProjectsForAm, releaseProjectFromAm } from "@/lib/admin/workspaceStore";
import ClaimUnassignedProjectsModal from "@/components/admin/workspace/ClaimUnassignedProjectsModal";

// ClickUp Components
import {
  Project,
  TaskRow,
  Worker,
  ProjectViewMode,
  StatusCategory,
  BriefStrategyItem,
  getAssigneeIds,
  getWorkerDisplayName,
  parseDate,
  SubtaskItem,
  sanitizeBriefItems,
  sanitizeSubmissions,
  sanitizeTaskEdits,
  sanitizeSubtasks,
} from "@/components/admin/projects/types";
import {
  approveTaskBySherif,
  returnTaskWithFileEdits,
  sendTaskToSherifReview,
} from "@/lib/admin/taskWorkflow";
import ProjectHeaderBar from "@/components/admin/projects/ProjectHeaderBar";
import ProjectFilterToolbar from "@/components/admin/projects/ProjectFilterToolbar";
import ProjectListView from "@/components/admin/projects/ProjectListView";
import ProjectBoardView from "@/components/admin/projects/ProjectBoardView";
import ProjectCalendarView from "@/components/admin/projects/ProjectCalendarView";
import ProjectOverviewView from "@/components/admin/projects/ProjectOverviewView";
import ProjectGroupChatView from "@/components/admin/projects/ProjectGroupChatView";
import ProjectClientVaultView from "@/components/admin/projects/ProjectClientVaultView";
import GlobalVaultSearchModal from "@/components/admin/projects/GlobalVaultSearchModal";
import TaskDetailDrawer from "@/components/admin/projects/TaskDetailDrawer";
import TaskModalForm from "@/components/admin/projects/TaskModalForm";
import ProjectModalForm from "@/components/admin/projects/ProjectModalForm";
import ProjectsHubView from "@/components/admin/projects/ProjectsHubView";
import { sendProjectMessage } from "@/lib/projectChat";
import { notifyAdmins } from "@/lib/adminNotifications";

export default function AdminProjectsPage() {
  // Realtime Data
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [workspaceAccounts, setWorkspaceAccounts] = useState<WorkspaceAccount[]>([]);
  const [chatNotifications, setChatNotifications] = useState<ChatNotification[]>([]);
  const [workspaceSettings, setWorkspaceSettings] = useState<WorkspaceSettings>(
    DEFAULT_WORKSPACE_SETTINGS,
  );
  const [authResolved, setAuthResolved] = useState(false);
  const [currentAdminInfo, setCurrentAdminInfo] = useState<{
    uid: string;
    email: string;
    name: string;
    isSuperAdmin: boolean;
  }>({
    uid: "",
    email: "",
    name: "Admin",
    isSuperAdmin: false,
  });
  const [showChooseModal, setShowChooseModal] = useState(false);

  // Navigation & Workspace State
  const [detailId, setDetailId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ProjectViewMode>("list");

  // Filtering, Searching, Grouping & Sorting inside Project
  const [taskSearch, setTaskSearch] = useState("");
  const [selectedWorkerId, setSelectedWorkerId] = useState("");
  const [selectedPriority, setSelectedPriority] = useState("all");
  const [selectedDepartment, setSelectedDepartment] = useState("all");
  const [groupBy, setGroupBy] = useState<"status" | "priority" | "none">("status");
  const [sortBy, setSortBy] = useState<"dueDate" | "priority" | "createdAt" | "title">("dueDate");
  const [selectedCalendarDate, setSelectedCalendarDate] = useState<Date | null>(null);

  // Modals & Drawers State
  const [showCreateProject, setShowCreateProject] = useState(() => {
    if (typeof window === "undefined") return false;
    return new URLSearchParams(window.location.search).get("new") === "1";
  });
  const [editingProject, setEditingProject] = useState<Project | null>(null);

  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [showCreateTask, setShowCreateTask] = useState(false);
  const [taskModalPrefill, setTaskModalPrefill] = useState<{
    status?: string;
    priority?: string;
    dueDate?: string;
  }>({});
  const [editingTaskModal, setEditingTaskModal] = useState<TaskRow | null>(null);
  const [showGlobalVaultSearch, setShowGlobalVaultSearch] = useState(false);

  // Deep link: /admin/projects?new=1 or /admin/projects?project=<id>&view=chat|vault or /admin/projects?task=<id> or ?vaultSearch=1
  useEffect(() => {
    const checkUrlParams = (e?: Event) => {
      if (typeof window === "undefined") return;
      const detailSearch =
        e && "detail" in e && typeof (e as CustomEvent<{ search?: unknown }>).detail?.search === "string"
          ? (e as CustomEvent<{ search: string }>).detail.search
          : window.location.search;
      const params = new URLSearchParams(detailSearch);
      if (params.get("new") === "1") {
        setShowCreateProject(true);
        window.history.replaceState(null, "", window.location.pathname);
      }
      if (params.get("vaultSearch") === "1") {
        setShowGlobalVaultSearch(true);
        window.history.replaceState(null, "", window.location.pathname);
      }
      const projParam = params.get("project");
      if (projParam) {
        setDetailId(projParam);
      }
      const viewParam = params.get("view") as ProjectViewMode | null;
      if (viewParam && ["list", "board", "calendar", "chat", "vault", "overview"].includes(viewParam)) {
        setViewMode(viewParam);
      }
      const taskParam = params.get("task");
      if (taskParam) {
        setActiveTaskId(taskParam);
      }
    };
    checkUrlParams();
    window.addEventListener("popstate", checkUrlParams);
    window.addEventListener("mft:urlsync", checkUrlParams);
    return () => {
      window.removeEventListener("popstate", checkUrlParams);
      window.removeEventListener("mft:urlsync", checkUrlParams);
    };
  }, []);

  // 1. Subscribe to Projects
  useEffect(() => {
    return onSnapshot(collection(db, "projects"), (snap) => {
      const list: Project[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as Project));
      list.sort((a, b) => (parseDate(b.createdAt)?.getTime() ?? 0) - (parseDate(a.createdAt)?.getTime() ?? 0));
      setProjects(list);
    });
  }, []);

  // 2. Subscribe to Tasks
  useEffect(() => {
    return onSnapshot(collection(db, "tasks"), (snap) => {
      const list: TaskRow[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as TaskRow));
      list.sort((a, b) => (parseDate(b.createdAt)?.getTime() ?? 0) - (parseDate(a.createdAt)?.getTime() ?? 0));
      setTasks(list);
    });
  }, []);

  // 3. Subscribe to Workers
  useEffect(() => {
    return onSnapshot(collection(db, "workers"), (snap) => {
      const list: Worker[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as Worker));
      setWorkers(list);
    });
  }, []);

  // 3b. Subscribe to Workspace Accounts (strictly Query-Prover safe: wait for authResolved,
  // and filter by `where("ownerEmail", "==", email)` for Account Managers!)
  useEffect(() => {
    if (!authResolved || !currentAdminInfo.email) return;
    const accountsSource = currentAdminInfo.isSuperAdmin
      ? collection(db, WORKSPACE_ACCOUNTS_COLLECTION)
      : query(
          collection(db, WORKSPACE_ACCOUNTS_COLLECTION),
          where("ownerEmail", "==", currentAdminInfo.email),
        );
    return onSnapshot(
      accountsSource,
      (snap) => {
        const list: WorkspaceAccount[] = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() } as WorkspaceAccount));
        list.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
        setWorkspaceAccounts(list);
      },
      () => {},
    );
  }, [authResolved, currentAdminInfo.isSuperAdmin, currentAdminInfo.email]);

  // 3c. Subscribe to Workspace Settings (`settings/workspace`) so AMs know live choose/unclaim rules
  useEffect(() => {
    if (!authResolved) return;
    return onSnapshot(
      doc(db, WORKSPACE_SETTINGS_COLLECTION, WORKSPACE_SETTINGS_DOC_ID),
      (snap) => {
        setWorkspaceSettings(
          snap.exists() ? normalizeWorkspaceSettings(snap.data()) : DEFAULT_WORKSPACE_SETTINGS,
        );
      },
      () => setWorkspaceSettings(DEFAULT_WORKSPACE_SETTINGS),
    );
  }, [authResolved]);

  // 4. Subscribe to Admin Chat Notifications & resolve signed-in admin role
  useEffect(() => {
    let active = true;
    let chatUnsub: (() => void) | null = null;
    const authUnsub = onAuthStateChanged(getAuth(), (user) => {
      if (!user) {
        if (active) setAuthResolved(true);
        return;
      }
      void user
        .getIdTokenResult()
        .then((res) => {
          if (!active) return;
          const role = resolveAdminRole(user.email, res.claims);
          const cleanEmail = (user.email || "").trim().toLowerCase();
          const profile = getAccountManagerProfile(cleanEmail, user.displayName, role ?? "ops_admin");
          setCurrentAdminInfo({
            uid: user.uid,
            email: cleanEmail,
            name: profile.name,
            isSuperAdmin: role === "super_admin",
          });
          setAuthResolved(true);
        })
        .catch(() => {
          if (active) setAuthResolved(true);
        });
      chatUnsub = subscribeAdminChatNotifications(db, (notifs) => {
        setChatNotifications(notifs);
      });
    });
    return () => {
      active = false;
      authUnsub();
      chatUnsub?.();
    };
  }, []);

  // ALL studio projects are visible to BOTH Account Managers & Super Admin in `/admin/projects`,
  // while `workspaceAccounts` remains strictly per-AM private (`where("ownerEmail", "==", email)`).
  const ownedAccountIdSet = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return new Set(workspaceAccounts.map((a) => a.id));
    return new Set(
      workspaceAccounts
        .filter((a) => (a.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email)
        .map((a) => a.id),
    );
  }, [workspaceAccounts, currentAdminInfo.isSuperAdmin, currentAdminInfo.email]);

  const myWorkspaceProjectIdSet = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return new Set(projects.map((p) => p.id));
    if (!currentAdminInfo.email) return new Set<string>();
    return new Set(
      projects
        .filter((p) =>
          isProjectManagedByAm(p, currentAdminInfo.email, ownedAccountIdSet),
        )
        .map((p) => p.id),
    );
  }, [projects, currentAdminInfo.isSuperAdmin, currentAdminInfo.email, ownedAccountIdSet]);

  // Projects not yet in THIS Account Manager's workspace (both unassigned & co-workable projects with another AM)
  const availableToJoinProjects = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return [];
    return projects.filter((p) => !myWorkspaceProjectIdSet.has(p.id));
  }, [projects, currentAdminInfo.isSuperAdmin, myWorkspaceProjectIdSet]);

  const activeTaskDrawer = useMemo(
    () => (activeTaskId ? tasks.find((t) => t.id === activeTaskId) ?? null : null),
    [tasks, activeTaskId],
  );
  const setActiveTaskDrawer = (task: TaskRow | null) => setActiveTaskId(task ? task.id : null);

  const canChooseProjects = useMemo(
    () => canAmEmailChooseProjects(workspaceSettings, currentAdminInfo.email),
    [workspaceSettings, currentAdminInfo.email],
  );
  const canUnclaimProjects = useMemo(
    () => canAmEmailUnclaimProjects(workspaceSettings, currentAdminInfo.email),
    [workspaceSettings, currentAdminInfo.email],
  );

  // Unread counts mapped by Project ID & Task ID across all visible studio projects
  const unreadByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const notif of chatNotifications) {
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
      const task = tasks.find((t) => t.id === notif.taskId);
      if (task?.projectId) {
        map.set(task.projectId, (map.get(task.projectId) ?? 0) + 1);
      }
    }
    return map;
  }, [chatNotifications, tasks]);

  const unreadTaskIdSet = useMemo(() => {
    return new Set(chatNotifications.map((n) => n.taskId));
  }, [chatNotifications]);

  // Current Active Project — any studio project visible in `/admin/projects`
  const detailProject = useMemo(() => {
    return detailId ? projects.find((p) => p.id === detailId) || null : null;
  }, [detailId, projects]);

  // Tasks for Current Project
  const currentProjectTasks = useMemo(() => {
    if (!detailProject) return [];
    return tasks.filter((t) => t.projectId === detailProject.id);
  }, [detailProject, tasks]);

  // Filtered and Sorted Tasks for Current Project View
  const filteredProjectTasks = useMemo(() => {
    let list = [...currentProjectTasks];

    // Search query
    const q = taskSearch.trim().toLowerCase();
    if (q) {
      list = list.filter((t) => {
        const titleMatch = (t.title || "").toLowerCase().includes(q);
        const descMatch = (t.description || "").toLowerCase().includes(q);
        const deptMatch = (t.department || "").toLowerCase().includes(q);
        return titleMatch || descMatch || deptMatch;
      });
    }

    // Assignee filter
    if (selectedWorkerId) {
      list = list.filter((t) => getAssigneeIds(t.assignedTo).includes(selectedWorkerId));
    }

    // Priority filter
    if (selectedPriority !== "all") {
      list = list.filter((t) => t.priority === selectedPriority);
    }

    // Department filter
    if (selectedDepartment !== "all") {
      list = list.filter((t) => (t.department || "general") === selectedDepartment);
    }

    // Sorting
    list.sort((a, b) => {
      if (sortBy === "priority") {
        const priorityOrder: Record<string, number> = { urgent: 4, high: 3, medium: 2, low: 1 };
        return (priorityOrder[b.priority] || 0) - (priorityOrder[a.priority] || 0);
      }
      if (sortBy === "dueDate") {
        const da = parseDate(a.dueDate)?.getTime() ?? 9999999999999;
        const dbTime = parseDate(b.dueDate)?.getTime() ?? 9999999999999;
        return da - dbTime;
      }
      if (sortBy === "title") {
        return (a.title || "").localeCompare(b.title || "");
      }
      // createdAt default
      const ca = parseDate(a.createdAt)?.getTime() ?? 0;
      const cb = parseDate(b.createdAt)?.getTime() ?? 0;
      return cb - ca;
    });

    return list;
  }, [currentProjectTasks, taskSearch, selectedWorkerId, selectedPriority, selectedDepartment, sortBy]);

  // ─── Handlers ───
  const scopedAdminNotifyTarget = (
    ownerEmails?: string | string[] | null,
  ): { targetRoles: ("super_admin" | "ops_admin")[]; targetEmails?: string[] } => {
    const list = Array.isArray(ownerEmails)
      ? ownerEmails
      : ownerEmails
        ? [ownerEmails]
        : [];
    const others = Array.from(
      new Set(
        list
          .map((e) => (e || "").trim().toLowerCase())
          .filter((e) => Boolean(e) && e !== currentAdminInfo.email),
      ),
    );
    if (others.length > 0) {
      return { targetRoles: ["super_admin", "ops_admin"], targetEmails: others };
    }
    return { targetRoles: ["super_admin"] };
  };

  // Project CRUD
  const handleCreateProject = async (formData: {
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
    const canSyncAccount = (acc: WorkspaceAccount | null | undefined) =>
      Boolean(
        acc &&
          (currentAdminInfo.isSuperAdmin ||
            (acc.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email),
      );
    const linkedAccount = formData.accountId
      ? workspaceAccounts.find((a) => a.id === formData.accountId) ?? null
      : null;
    const allowedLinkedAccount = canSyncAccount(linkedAccount) ? linkedAccount : null;

    // Build multi-AM co-ownership arrays + legacy single fields synced to index 0
    const nextAmEmails: string[] = [];
    if (currentAdminInfo.isSuperAdmin) {
      const requested = [
        ...(formData.accountManagerEmails ?? []),
        ...(formData.accountManagerEmail ? [formData.accountManagerEmail] : []),
        ...(allowedLinkedAccount?.ownerEmail ? [allowedLinkedAccount.ownerEmail] : []),
      ];
      for (const raw of requested) {
        const clean = (raw || "").trim().toLowerCase();
        if (clean && !nextAmEmails.includes(clean)) nextAmEmails.push(clean);
      }
    } else if (currentAdminInfo.email) {
      nextAmEmails.push(currentAdminInfo.email);
    }
    const nextAmNames = nextAmEmails.map((em) =>
      getAccountManagerProfile(
        em,
        allowedLinkedAccount?.ownerEmail?.trim().toLowerCase() === em
          ? allowedLinkedAccount.ownerName
          : undefined,
      ).name,
    );
    const nextAccountIds = allowedLinkedAccount ? [allowedLinkedAccount.id] : [];
    const amEmail = nextAmEmails[0] ?? null;
    const amName = nextAmNames[0] ?? null;
    const resolvedClientName = formData.clientName || allowedLinkedAccount?.name || "";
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
      accountId: nextAccountIds[0] ?? null,
      accountIds: nextAccountIds,
      accountManagerEmail: amEmail,
      accountManagerEmails: nextAmEmails,
      accountManagerName: amName,
      accountManagerNames: nextAmNames,
      createdByUid: actor.uid,
      createdByEmail: currentAdminInfo.isSuperAdmin ? actor.email : currentAdminInfo.email,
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

    // Initialize the Project Group Chat connected to this project
    await sendProjectMessage(db, {
      projectId: docRef.id,
      projectName: formData.name,
      text: kickoffText,
      senderUid: currentAdmin?.uid || "admin",
      senderName: actorName,
      senderRole: "admin",
      isSystem: !formData.initialChatMessage,
      recipientWorkerIds: formData.memberIds || [],
      ownerEmail: amEmail,
      senderIsOpsAdmin: !currentAdminInfo.isSuperAdmin,
    }).catch(() => {});

    // Notify assigned team members about the new project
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
        title: `📁 New Project: ${formData.name}`,
        body: kickoffText,
        tab: "tasks",
      }).catch(() => {});
    }

    // Notify Super Admin & assigned Account Managers
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(nextAmEmails),
      category: "project",
      eventType: "project_created",
      title: `📁 New Project Created: ${formData.name}`,
      body: `${actorName} created project "${formData.name}"${formData.clientName ? ` (${formData.clientName})` : ""} with group chat.`,
      href: `/admin/projects?project=${encodeURIComponent(docRef.id)}&view=chat`,
      actorUid: currentAdmin?.uid,
      actorName,
      projectId: docRef.id,
    });

    setDetailId(docRef.id);
    toast.success("Project & Group Chat created", { description: formData.name });
    void logActivity({ action: "created", entity: "project", entityId: docRef.id, label: formData.name });
  };

  const handleEditProject = async (formData: {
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
  }) => {
    if (!editingProject) return;
    const sync = computeProjectEditOwnershipSync({
      existingProject: editingProject,
      isSuperAdmin: currentAdminInfo.isSuperAdmin,
      actorEmail: currentAdminInfo.email,
      canChooseProjects,
      requestedAccountId: formData.accountId,
      requestedAmEmails: formData.accountManagerEmails,
      requestedAmEmail: formData.accountManagerEmail,
      allAccounts: workspaceAccounts,
    });
    const resolvedAccountName = formData.accountId
      ? workspaceAccounts.find((a) => a.id === formData.accountId)?.name ?? null
      : null;

    await updateDoc(doc(db, "projects", editingProject.id), {
      name: formData.name,
      clientName: formData.clientName || resolvedAccountName || null,
      description: formData.description,
      projectTypes: formData.projectTypes,
      status: formData.status,
      startDate: formData.startDate || null,
      endDate: formData.endDate || null,
      memberIds: formData.memberIds || [],
      ...(sync.shouldWriteOwnership ? sync.patch : {}),
      updatedAt: serverTimestamp(),
    });

    // Sync workspaceAccounts.linkedProjectIds strictly from the exact ownership diff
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
    const notifyEmails = sync.patch.accountManagerEmails;

    if (formData.memberIds && formData.memberIds.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: formData.memberIds,
        title: `📁 Project Updated: ${formData.name}`,
        body: `Project details or team assignments were updated for "${formData.name}".`,
        tab: "tasks",
      }).catch(() => {});
    }
    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(notifyEmails),
      category: "project",
      eventType: "project_updated",
      title: `✏️ Project Updated: ${formData.name}`,
      body: `${actorName} updated project "${formData.name}".`,
      href: `/admin/projects?project=${encodeURIComponent(editingProject.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      projectId: editingProject.id,
    });
    toast.success("Project updated");
    void logActivity({ action: "updated", entity: "project", entityId: editingProject.id, label: formData.name });
  };

  const handleDeleteProject = async (projectId: string) => {
    const linked = tasks.filter((t) => t.projectId === projectId);
    const proj = projects.find((p) => p.id === projectId);
    if (!proj) return;
    const canDelete =
      currentAdminInfo.isSuperAdmin ||
      isSoleProjectOwner(proj, currentAdminInfo.email, ownedAccountIdSet);
    if (!canDelete) {
      toast.error("Only Super Admin or the sole Account Manager can delete this project", {
        description: "Remove it from your workspace instead if you no longer manage it.",
      });
      return;
    }
    const ok = await confirmDialog({
      title: `Delete ${proj.name ? `"${proj.name}"` : "this project"}?`,
      message:
        linked.length > 0
          ? `This project has ${linked.length} task(s). They will be permanently deleted too.`
          : "This action cannot be undone.",
      tone: "danger",
      confirmLabel: "Delete project",
      requireText: linked.length > 0 ? "DELETE" : undefined,
    });
    if (!ok) return;

    try {
      for (const t of linked) {
        await deleteDoc(doc(db, "tasks", t.id));
      }
      for (const accId of getProjectAccountIds(proj)) {
        const linkedAcc = workspaceAccounts.find((a) => a.id === accId);
        if (
          linkedAcc &&
          (currentAdminInfo.isSuperAdmin ||
            (linkedAcc.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email)
        ) {
          await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, linkedAcc.id), {
            linkedProjectIds: arrayRemove(projectId),
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
      }
      await deleteDoc(doc(db, "projects", projectId));
      if (detailId === projectId) setDetailId(null);
      toast.success("Project deleted", { description: linked.length ? `${linked.length} task(s) removed` : undefined });
      void logActivity({ action: "deleted", entity: "project", entityId: projectId, label: proj.name || projectId, detail: linked.length ? `${linked.length} tasks` : undefined });
    } catch (err) {
      console.error(err);
      toast.error("Could not delete project");
    }
  };

  const handleQuickJoinProject = async (proj: Project) => {
    if (!currentAdminInfo.email || currentAdminInfo.isSuperAdmin) return;
    if (!canChooseProjects) {
      toast.error("Project assignment is managed by Super Admin");
      return;
    }
    try {
      await claimProjectsForAm({
        projectIds: [proj.id],
        projects: [proj],
        projectNames: [proj.name],
        actor: {
          uid: currentAdminInfo.uid,
          email: currentAdminInfo.email,
          name: currentAdminInfo.name,
          isSuperAdmin: false,
        },
      });
      const existingAms = getProjectAmEmails(proj, workspaceAccounts).filter(
        (e) => e !== currentAdminInfo.email,
      );
      toast.success(`Added "${proj.name}" to your workspace`, {
        description:
          existingAms.length > 0
            ? "You are now co-managing this project together."
            : undefined,
      });
    } catch (err) {
      console.error("[projects] join project failed", err);
      toast.error("Could not add project to your workspace");
    }
  };

  const handleReleaseProject = async (proj: Project) => {
    const otherAms = getProjectAmEmails(proj, workspaceAccounts).filter(
      (e) => e !== currentAdminInfo.email,
    );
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
        actorName: currentAdminInfo.name,
        actorEmail: currentAdminInfo.email,
        ownedAccounts: workspaceAccounts,
      });
      toast.success(`Removed "${proj.name}" from your workspace`);
    } catch (err) {
      console.error("[projects] release project failed", err);
      toast.error("Could not remove project from your workspace", {
        description: "Super Admin must enable project release in workspace settings.",
      });
    }
  };

  const handleToggleProjectStatus = async (projectId: string, currentStatus: string) => {
    const nextStatus = currentStatus === "completed" ? "active" : "completed";
    await updateDoc(doc(db, "projects", projectId), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    const proj = projects.find((p) => p.id === projectId);
    if (proj?.memberIds && proj.memberIds.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: proj.memberIds,
        title: nextStatus === "completed" ? `✅ Project Completed: ${proj.name}` : `🔄 Project Reopened: ${proj.name}`,
        body: `Project "${proj.name}" is now marked as ${nextStatus}.`,
        tab: "tasks",
      }).catch(() => {});
    }
    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(proj?.accountManagerEmail),
      category: "project",
      eventType: "project_status",
      title: nextStatus === "completed" ? `✅ Project Completed: ${proj?.name || projectId}` : `🔄 Project Reopened: ${proj?.name || projectId}`,
      body: `${actorName} marked "${proj?.name || projectId}" as ${nextStatus}.`,
      href: `/admin/projects?project=${encodeURIComponent(projectId)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      projectId,
    });
    toast.success(nextStatus === "completed" ? "Project marked complete" : "Project reopened");
    void logActivity({ action: "status", entity: "project", entityId: projectId, label: proj?.name || projectId, detail: nextStatus === "completed" ? "→ completed" : "→ reopened" });
  };

  // Task CRUD & Quick Actions
  const handleCreateTask = async (formData: {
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
  }) => {
    if (!detailId) return;

    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    // Only link an account owned by THIS actor (prevents PERMISSION_DENIED when collaborating on another AM's project)
    const projectAccountIds = detailProject ? getProjectAccountIds(detailProject) : [];
    const linkedAccount =
      workspaceAccounts.find(
        (a) =>
          projectAccountIds.includes(a.id) &&
          (currentAdminInfo.isSuperAdmin ||
            (a.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email),
      ) ?? null;

    const assignedWorkerNamesList = formData.workerIds.map((id) => {
      const w = workers.find((x) => x.id === id);
      return w ? getWorkerDisplayName(w, id) : id;
    });
    const assignedWorkerNames = assignedWorkerNamesList.join(", ");

    const safeStatus =
      !currentAdminInfo.isSuperAdmin && formData.status === "completed"
        ? "assigned"
        : formData.status || "assigned";

    const assignedToVal = formData.workerIds.length === 1 ? formData.workerIds[0] : formData.workerIds;
    const attribution = buildTaskCreateAttribution({
      actor,
      assignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      accountId: linkedAccount?.id ?? (currentAdminInfo.isSuperAdmin ? detailProject?.accountId ?? null : null),
      accountName: linkedAccount?.name ?? detailProject?.clientName ?? null,
      assignedAtValue: serverTimestamp(),
    });

    const taskRef = await addDoc(collection(db, "tasks"), {
      projectId: detailId,
      projectName: detailProject?.name || "",
      title: formData.title,
      description: formData.description,
      department: formData.department,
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
    });

    // If project was marked completed, reactive reopen
    if (detailProject && detailProject.status === "completed") {
      await updateDoc(doc(db, "projects", detailId), {
        status: "active",
        updatedAt: serverTimestamp(),
      });
    }

    // Send push notifications & alerts
    if (formData.workerIds.length > 0) {
      const copy = formatTaskAssignAlertCopy({
        actorName,
        taskTitle: formData.title,
        projectName: detailProject?.name || null,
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
          projectId: detailId,
          projectName: detailProject?.name || null,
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
      ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail),
      category: "task",
      eventType: "task_created",
      taskStage: safeStatus as StatusCategory,
      title: `📋 Task Assigned by ${actorName}${detailProject?.name ? ` (${detailProject.name})` : ""}: ${formData.title}`,
      body: `${actorName} assigned "${formData.title}" to ${assignedWorkerNames || "Unassigned"}.`,
      href: `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(taskRef.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      assignedByName: actorName,
      assignedByEmail: actor.email,
      workerNames: assignedWorkerNamesList,
      taskId: taskRef.id,
      projectId: detailId,
    });
    toast.success("Task created", { description: formData.workerIds.length ? `Assigned to ${assignedWorkerNames}` : formData.title });
    void logActivity({ action: "created", entity: "task", entityId: taskRef.id, label: formData.title, detail: detailProject?.name });
  };

  const handleEditTaskFromModal = async (formData: {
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
  }) => {
    if (!editingTaskModal) return;

    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;

    if (
      !currentAdminInfo.isSuperAdmin &&
      formData.status === "completed" &&
      editingTaskModal.status !== "completed"
    ) {
      toast.warning("Only Sherif can mark a task completed");
      return;
    }

    const assignedWorkerNamesList = formData.workerIds.map((id) => {
      const w = workers.find((x) => x.id === id);
      return w ? getWorkerDisplayName(w, id) : id;
    });
    const assignedWorkerNames = assignedWorkerNamesList.join(", ");

    const assignedToVal = formData.workerIds.length === 1 ? formData.workerIds[0] : formData.workerIds;
    const reassignAttribution = buildTaskReassignAttribution({
      actor,
      prevAssignedTo: editingTaskModal.assignedTo,
      nextAssignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      prevHistory: editingTaskModal.assignmentHistory,
      assignedAtValue: serverTimestamp(),
    });

    const cleanBrief = sanitizeBriefItems(formData.briefItems);
    await updateDoc(doc(db, "tasks", editingTaskModal.id), {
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
      ...(formData.status === "pending-approval" && editingTaskModal.status !== "pending-approval"
        ? { sentToSherifReviewAt: serverTimestamp(), sentToSherifByName: actorName, returnedBySherif: false }
        : {}),
      ...reassignAttribution,
      updatedAt: serverTimestamp(),
    });

    const assigneesChanged = didAssigneesChange(editingTaskModal.assignedTo, assignedToVal);
    const existingAssigner = resolveTaskAssigner(editingTaskModal);
    const effectiveAssignerName = assigneesChanged
      ? actorName
      : existingAssigner.isLegacy
        ? actorName
        : existingAssigner.label;
    const effectiveAssignerEmail = assigneesChanged
      ? actor.email
      : existingAssigner.email || actor.email;
    const editProjName = detailProject?.name || editingTaskModal.projectName || null;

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
          taskId: editingTaskModal.id,
          projectId: detailId || editingTaskModal.projectId || null,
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
        taskId: editingTaskModal.id,
        taskTitle: formData.title,
      }).catch(() => {});
    }
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? editingTaskModal.assignedByEmail),
      category: "task",
      eventType: assigneesChanged ? "task_assigned" : "task_updated",
      title: assigneesChanged
        ? `📋 Task Assigned by ${actorName}: ${formData.title}`
        : `✏️ Task Updated by ${actorName}: ${formData.title}`,
      body: assigneesChanged
        ? `${actorName} assigned "${formData.title}" to ${assignedWorkerNames || "Unassigned"}.`
        : `${actorName} updated "${formData.title}" (assigned to ${assignedWorkerNames || "Unassigned"}).`,
      href: detailId
        ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(editingTaskModal.id)}`
        : `/admin/tasks?task=${encodeURIComponent(editingTaskModal.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      assignedByName: effectiveAssignerName,
      assignedByEmail: effectiveAssignerEmail,
      taskId: editingTaskModal.id,
      projectId: detailId || undefined,
    });
    toast.success("Task updated");
    void logActivity({ action: "updated", entity: "task", entityId: editingTaskModal.id, label: formData.title });
  };

  const handleUpdateTaskField = async (
    updatedFields: Partial<TaskRow>,
    notificationMsg?: string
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
      if (updatedFields.status === "completed" && !currentAdminInfo.isSuperAdmin) {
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
          assignedWorkerName: updatedFields.assignedWorkerName ?? activeTaskDrawer.assignedWorkerName ?? "Unassigned",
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
      const drawerProjName = detailProject?.name || activeTaskDrawer.projectName || null;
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
              projectId: detailId || activeTaskDrawer.projectId || null,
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
        ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? activeTaskDrawer.assignedByEmail),
        category: "task",
        eventType: assigneesChanged ? "task_assigned" : "task_field_updated",
        title: assigneesChanged
          ? `📋 Task Assigned by ${actorName}: ${nextTitle}`
          : `✏️ Task Updated by ${actorName}: ${nextTitle}`,
        body: copy.alertMessage,
        href: detailId
          ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(activeTaskDrawer.id)}`
          : `/admin/tasks?task=${encodeURIComponent(activeTaskDrawer.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        assignedByName: effectiveAssignerName,
        assignedByEmail: effectiveAssignerEmail,
        taskId: activeTaskDrawer.id,
        projectId: detailId || activeTaskDrawer.projectId,
      });
    } catch (err) {
      console.error("Failed to update task field:", err);
      toast.error("Failed to save update");
    }
  };

  const handleQuickUpdateStatus = async (taskId: string, newStatus: string) => {
    const t = tasks.find((x) => x.id === taskId);
    if (newStatus === "completed" && !currentAdminInfo.isSuperAdmin) {
      toast.warning("Only Sherif can mark a task completed", {
        description: "Send this task to Review by Sherif first.",
      });
      return;
    }
    const callerRole = currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin";
    try {
      if (t && newStatus === "pending-approval" && t.status !== "pending-approval") {
        await sendTaskToSherifReview(db, {
          task: t,
          workers,
          projectName: detailProject?.name || t.projectName || null,
          currentUser: getAuth().currentUser,
          callerRole,
        });
        toast.success("Sent to Review by Sherif");
        return;
      }
      if (t && newStatus === "completed" && currentAdminInfo.isSuperAdmin) {
        await approveTaskBySherif(db, {
          task: t,
          workers,
          projectName: detailProject?.name || t.projectName || null,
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
        const actorName = actor.name;
        const existingAssigner = resolveTaskAssigner(t);
        const statusLabel = newStatus.replace(/-/g, " ");
        const copy = formatTaskAssignAlertCopy({
          actorName,
          taskTitle: t.title,
          projectName: detailProject?.name || t.projectName || null,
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
          ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? t.assignedByEmail),
          category: "task",
          eventType: "task_status_changed",
          taskStage: newStatus as StatusCategory,
          title: `🔄 Task Status · ${actorName}: ${t.title}`,
          body: `${actorName} moved "${t.title}" to ${statusLabel}.`,
          href: detailId
            ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(taskId)}`
            : `/admin/tasks?task=${encodeURIComponent(taskId)}`,
          actorUid: currentAdmin?.uid,
          actorName,
          assignedByName: existingAssigner.isLegacy ? null : existingAssigner.label,
          assignedByEmail: existingAssigner.email,
          taskId,
          projectId: t.projectId,
        });
      }
      void logActivity({ action: "status", entity: "task", entityId: taskId, label: t?.title || taskId, detail: `→ ${newStatus}` });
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

  const handleDeleteTask = async (taskId: string) => {
    const t = tasks.find((x) => x.id === taskId);
    const ok = await confirmDialog({
      title: `Delete ${t?.title ? `"${t.title}"` : "this task"}?`,
      message: "The task and its history will be permanently removed.",
      tone: "danger",
      confirmLabel: "Delete task",
    });
    if (!ok) return;
    try {
      await deleteDoc(doc(db, "tasks", taskId));
      if (activeTaskDrawer?.id === taskId) setActiveTaskDrawer(null);
      toast.success("Task deleted");
      void logActivity({ action: "deleted", entity: "task", entityId: taskId, label: t?.title || taskId });
    } catch {
      toast.error("Could not delete task");
    }
  };

  const handleApproveTask = async (task: TaskRow) => {
    if (!currentAdminInfo.isSuperAdmin) {
      toast.warning("Only Sherif can approve and mark a task completed");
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

      // Auto-check if all tasks for this project are complete
      if (task.projectId) {
        const otherTasks = tasks.filter((t) => t.projectId === task.projectId && t.id !== task.id);
        const allDone = otherTasks.length === 0 || otherTasks.every((t) => t.status === "completed");
        if (allDone) {
          void updateDoc(doc(db, "projects", task.projectId), {
            status: "completed",
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
      }
      toast.success("Task approved & completed by Sherif", { description: task.title });
    } catch (err) {
      console.error("Failed to approve task:", err);
      toast.error(err instanceof Error ? err.message : "Failed to approve task");
    }
  };

  const handleRejectTask = async (task: TaskRow) => {
    const reason = await promptDialog({
      title: currentAdminInfo.isSuperAdmin
        ? `Edits by Sherif on "${task.title}"`
        : `Request edits on "${task.title}"`,
      message: currentAdminInfo.isSuperAdmin
        ? "Task returns to AM Edit with Edits by Sherif and notifies both Worker & Account Manager."
        : "Enter revision notes to log on this task.",
      placeholder: "Which file and what edits are needed?",
      multiline: true,
      confirmLabel: currentAdminInfo.isSuperAdmin ? "Send Edits by Sherif" : "Send Edits",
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
        callerRole: currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin",
        newEdits: [
          {
            fileName: task.submissions?.[0]?.title || "General Deliverable",
            fileLink: task.submissions?.[0]?.link,
            notes: reason.trim() || "Needs revision",
          },
        ],
        targetStatus: "edit",
      });

      if (task.projectId) {
        void updateDoc(doc(db, "projects", task.projectId), {
          status: "active",
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
      toast.warning(currentAdminInfo.isSuperAdmin ? "Returned to AM Edit (Edits by Sherif)" : "Edits requested", {
        description: task.title,
      });
    } catch (err) {
      console.error("Failed to reject task:", err);
      toast.error("Failed to return task with edits");
    }
  };

  // Auth hydration gate so Account Managers never flash 0 projects or fire premature queries
  if (!authResolved) {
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

  // ─── RENDER: Project Detail Workspace ───
  if (detailProject) {
    const detailInMyWorkspace = myWorkspaceProjectIdSet.has(detailProject.id);
    const canDeleteDetailProject =
      currentAdminInfo.isSuperAdmin ||
      isSoleProjectOwner(detailProject, currentAdminInfo.email, ownedAccountIdSet);

    return (
      <div className="space-y-6">
        {/* Project Header Bar with Switcher, Status & View Tabs */}
        <ProjectHeaderBar
          project={detailProject}
          allProjects={projects}
          tasks={currentProjectTasks}
          workers={workers}
          viewMode={viewMode}
          unreadChatCount={unreadByProject.get(detailProject.id) ?? 0}
          isSuperAdmin={currentAdminInfo.isSuperAdmin}
          currentEmail={currentAdminInfo.email}
          workspaceAccounts={workspaceAccounts}
          canChooseProjects={canChooseProjects}
          canUnclaimProjects={canUnclaimProjects}
          isInMyWorkspace={detailInMyWorkspace}
          canDeleteProject={canDeleteDetailProject}
          onAddToMyWorkspace={() => void handleQuickJoinProject(detailProject)}
          onReleaseProject={() => void handleReleaseProject(detailProject)}
          onSelectViewMode={setViewMode}
          onBackToProjects={() => setDetailId(null)}
          onSelectProject={(pid) => setDetailId(pid)}
          onOpenCreateTask={() => {
            setTaskModalPrefill({});
            setShowCreateTask(true);
          }}
          onOpenEditProject={() => setEditingProject(detailProject)}
          onToggleProjectStatus={handleToggleProjectStatus}
          onDeleteProject={handleDeleteProject}
        />

        {/* Filter and Group Toolbar (For List & Board views) */}
        {(viewMode === "list" || viewMode === "board") && (
          <ProjectFilterToolbar
            search={taskSearch}
            onSearchChange={setTaskSearch}
            selectedWorkerId={selectedWorkerId}
            onSelectWorkerId={setSelectedWorkerId}
            selectedPriority={selectedPriority}
            onSelectPriority={setSelectedPriority}
            selectedDepartment={selectedDepartment}
            onSelectDepartment={setSelectedDepartment}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
            sortBy={sortBy}
            onSortByChange={setSortBy}
            workers={workers}
            onOpenCreateTask={() => {
              setTaskModalPrefill({});
              setShowCreateTask(true);
            }}
            totalFilteredCount={filteredProjectTasks.length}
          />
        )}

        {/* View Mode 1: List View */}
        {viewMode === "list" && (
          <ProjectListView
            tasks={filteredProjectTasks}
            workers={workers}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            groupBy={groupBy}
            unreadTaskIdSet={unreadTaskIdSet}
            onSelectTask={(task) => setActiveTaskDrawer(task)}
            onOpenEditTask={(task) => setEditingTaskModal(task)}
            onDeleteTask={handleDeleteTask}
            onApproveTask={handleApproveTask}
            onRejectTask={handleRejectTask}
            onQuickUpdateStatus={handleQuickUpdateStatus}
            onQuickUpdatePriority={handleQuickUpdatePriority}
            onQuickAddTask={(prefill) => {
              setTaskModalPrefill(prefill);
              setShowCreateTask(true);
            }}
          />
        )}

        {/* View Mode 2: Board (Kanban) View */}
        {viewMode === "board" && (
          <ProjectBoardView
            tasks={filteredProjectTasks}
            workers={workers}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            unreadTaskIdSet={unreadTaskIdSet}
            onSelectTask={(task) => setActiveTaskDrawer(task)}
            onOpenEditTask={(task) => setEditingTaskModal(task)}
            onDeleteTask={handleDeleteTask}
            onApproveTask={handleApproveTask}
            onRejectTask={handleRejectTask}
            onQuickUpdateStatus={handleQuickUpdateStatus}
            onQuickAddTask={(prefill) => {
              setTaskModalPrefill(prefill);
              setShowCreateTask(true);
            }}
          />
        )}

        {/* View Mode 3: Calendar View */}
        {viewMode === "calendar" && (
          <ProjectCalendarView
            tasks={currentProjectTasks}
            workers={workers}
            selectedDate={selectedCalendarDate}
            onSelectDate={setSelectedCalendarDate}
            onSelectTask={(task) => setActiveTaskDrawer(task)}
            onOpenCreateTask={(prefillDate) => {
              setTaskModalPrefill({ dueDate: prefillDate });
              setShowCreateTask(true);
            }}
          />
        )}

        {/* View Mode 4: Project Group Chat View */}
        {viewMode === "chat" && (
          <ProjectGroupChatView
            project={detailProject}
            tasks={currentProjectTasks}
            workers={workers}
            onSelectTask={(task) => setActiveTaskDrawer(task)}
          />
        )}

        {/* View Mode 4b: Project Client Data Vault */}
        {viewMode === "vault" && (
          <ProjectClientVaultView
            project={detailProject}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            onOpenGlobalSearch={() => setShowGlobalVaultSearch(true)}
          />
        )}

        {/* View Mode 5: Overview / Dashboard View */}
        {viewMode === "overview" && (
          <ProjectOverviewView
            project={detailProject}
            tasks={currentProjectTasks}
            workers={workers}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            onSelectTask={(task) => setActiveTaskDrawer(task)}
            onApproveTask={handleApproveTask}
            onRejectTask={handleRejectTask}
            onOpenCreateTask={() => {
              setTaskModalPrefill({});
              setShowCreateTask(true);
            }}
          />
        )}

        {/* Task Detail Inspector Drawer / Modal */}
        {activeTaskDrawer && (
          <TaskDetailDrawer
            task={activeTaskDrawer}
            workers={workers}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            projectName={detailProject.name}
            onClose={() => setActiveTaskDrawer(null)}
            onUpdateTask={handleUpdateTaskField}
            onApproveTask={handleApproveTask}
            onRejectTask={handleRejectTask}
            onDeleteTask={handleDeleteTask}
          />
        )}

        {/* Create Task Modal */}
        {showCreateTask && (
          <TaskModalForm
            projectName={detailProject.name}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            prefillStatus={taskModalPrefill.status}
            prefillPriority={taskModalPrefill.priority}
            prefillDueDate={taskModalPrefill.dueDate}
            workers={workers}
            onClose={() => setShowCreateTask(false)}
            onSubmit={handleCreateTask}
          />
        )}

        {/* Edit Task Modal */}
        {editingTaskModal && (
          <TaskModalForm
            initialTask={editingTaskModal}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            projectName={detailProject.name}
            workers={workers}
            onClose={() => setEditingTaskModal(null)}
            onSubmit={handleEditTaskFromModal}
          />
        )}

        {/* Edit Project Modal */}
        {editingProject && (
          <ProjectModalForm
            initialProject={editingProject}
            workers={workers}
            workspaceAccounts={workspaceAccounts}
            isSuperAdmin={currentAdminInfo.isSuperAdmin}
            canChooseProjects={canChooseProjects}
            currentEmail={currentAdminInfo.email}
            onClose={() => setEditingProject(null)}
            onSubmit={handleEditProject}
          />
        )}

        {/* Global Smart Vault Search Modal (accessible from inside any project vault too) */}
        {showGlobalVaultSearch && (
          <GlobalVaultSearchModal
            projects={projects}
            callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
            onClose={() => setShowGlobalVaultSearch(false)}
            onOpenProjectVault={(pid) => {
              setDetailId(pid);
              setViewMode("vault");
            }}
          />
        )}
      </div>
    );
  }

  // ─── RENDER: Projects Hub (ALL studio projects visible to both AMs & Super Admin) ───
  return (
    <div className="space-y-6">
      <ProjectsHubView
        projects={projects}
        tasks={tasks}
        workers={workers}
        workspaceAccounts={workspaceAccounts}
        unreadByProject={unreadByProject}
        isSuperAdmin={currentAdminInfo.isSuperAdmin}
        currentEmail={currentAdminInfo.email}
        canChooseProjects={canChooseProjects}
        canUnclaimProjects={canUnclaimProjects}
        unassignedProjectsCount={availableToJoinProjects.length}
        onOpenChooseProjects={() => setShowChooseModal(true)}
        onAddToMyWorkspace={handleQuickJoinProject}
        onReleaseProject={handleReleaseProject}
        onSelectProject={(pid) => {
          setDetailId(pid);
          setViewMode("list");
        }}
        onOpenProjectChat={(p) => {
          setDetailId(p.id);
          setViewMode("chat");
        }}
        onOpenVaultSearch={() => setShowGlobalVaultSearch(true)}
        onOpenCreateProject={() => setShowCreateProject(true)}
        onOpenEditProject={(p) => setEditingProject(p)}
        onDeleteProject={handleDeleteProject}
        onOpenCreateTaskForProject={(p) => {
          setDetailId(p.id);
          setTaskModalPrefill({});
          setShowCreateTask(true);
        }}
        onToggleProjectStatus={handleToggleProjectStatus}
      />

      {/* Choose / Join Studio Projects Modal (Account Manager ONLY, gated by settings/workspace) */}
      {showChooseModal && !currentAdminInfo.isSuperAdmin && canChooseProjects && (
        <ClaimUnassignedProjectsModal
          unassignedProjects={availableToJoinProjects}
          tasks={tasks}
          myAccounts={workspaceAccounts}
          currentUid={currentAdminInfo.uid}
          currentEmail={currentAdminInfo.email}
          currentName={currentAdminInfo.name}
          onClose={() => setShowChooseModal(false)}
        />
      )}

      {/* Create Project Modal */}
      {showCreateProject && (
        <ProjectModalForm
          workers={workers}
          workspaceAccounts={workspaceAccounts}
          isSuperAdmin={currentAdminInfo.isSuperAdmin}
          canChooseProjects={canChooseProjects}
          currentEmail={currentAdminInfo.email}
          onClose={() => setShowCreateProject(false)}
          onSubmit={handleCreateProject}
        />
      )}

      {/* Edit Project Modal */}
      {editingProject && (
        <ProjectModalForm
          initialProject={editingProject}
          workers={workers}
          workspaceAccounts={workspaceAccounts}
          isSuperAdmin={currentAdminInfo.isSuperAdmin}
          canChooseProjects={canChooseProjects}
          currentEmail={currentAdminInfo.email}
          onClose={() => setEditingProject(null)}
          onSubmit={handleEditProject}
        />
      )}
      {/* Direct ?task=<id> Deep-Link Drawer even when opened from Projects Hub without ?project= */}
      {activeTaskDrawer && (
        <TaskDetailDrawer
          task={activeTaskDrawer}
          workers={workers}
          callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
          projectName={
            (activeTaskDrawer.projectId
              ? projects.find((p) => p.id === activeTaskDrawer.projectId)?.name
              : undefined) || activeTaskDrawer.projectName
          }
          onClose={() => setActiveTaskDrawer(null)}
          onUpdateTask={handleUpdateTaskField}
          onApproveTask={handleApproveTask}
          onRejectTask={handleRejectTask}
          onDeleteTask={handleDeleteTask}
        />
      )}

      {/* Global Smart Vault Search Modal (Hub view) */}
      {showGlobalVaultSearch && (
        <GlobalVaultSearchModal
          projects={projects}
          callerRole={currentAdminInfo.isSuperAdmin ? "super_admin" : "ops_admin"}
          onClose={() => setShowGlobalVaultSearch(false)}
          onOpenProjectVault={(pid) => {
            setDetailId(pid);
            setViewMode("vault");
          }}
        />
      )}
    </div>
  );
}
