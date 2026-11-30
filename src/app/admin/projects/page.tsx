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
  resolveTaskActor,
} from "@/lib/admin/taskAttribution";
import {
  WORKSPACE_ACCOUNTS_COLLECTION,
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
import { releaseProjectFromAm } from "@/lib/admin/workspaceStore";
import ClaimUnassignedProjectsModal from "@/components/admin/workspace/ClaimUnassignedProjectsModal";

// ClickUp Components
import {
  Project,
  TaskRow,
  Worker,
  ProjectViewMode,
  getAssigneeIds,
  parseDate,
  SubtaskItem,
  sanitizeSubtasks,
} from "@/components/admin/projects/types";
import ProjectHeaderBar from "@/components/admin/projects/ProjectHeaderBar";
import ProjectFilterToolbar from "@/components/admin/projects/ProjectFilterToolbar";
import ProjectListView from "@/components/admin/projects/ProjectListView";
import ProjectBoardView from "@/components/admin/projects/ProjectBoardView";
import ProjectCalendarView from "@/components/admin/projects/ProjectCalendarView";
import ProjectOverviewView from "@/components/admin/projects/ProjectOverviewView";
import ProjectGroupChatView from "@/components/admin/projects/ProjectGroupChatView";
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

  // Deep link: /admin/projects?new=1 or /admin/projects?project=<id>&view=chat
  useEffect(() => {
    const checkUrlParams = () => {
      if (typeof window === "undefined") return;
      const params = new URLSearchParams(window.location.search);
      if (params.get("new") === "1") {
        setShowCreateProject(true);
        window.history.replaceState(null, "", window.location.pathname);
      }
      const projParam = params.get("project");
      if (projParam) {
        setDetailId(projParam);
      }
      const viewParam = params.get("view") as ProjectViewMode | null;
      if (viewParam && ["list", "board", "calendar", "chat", "overview"].includes(viewParam)) {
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
        list.sort((a, b) => a.name.localeCompare(b.name));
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

  // Strict per-AM project & task scoping (mirrors firestore.rules `isOwnedProject`)
  const ownedAccountIdSet = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return new Set(workspaceAccounts.map((a) => a.id));
    return new Set(
      workspaceAccounts
        .filter((a) => (a.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email)
        .map((a) => a.id),
    );
  }, [workspaceAccounts, currentAdminInfo.isSuperAdmin, currentAdminInfo.email]);

  const scopedProjects = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return projects;
    if (!currentAdminInfo.email) return [];
    return projects.filter(
      (p) =>
        (p.accountManagerEmail || "").trim().toLowerCase() === currentAdminInfo.email ||
        (Boolean(p.accountId) && ownedAccountIdSet.has(p.accountId!)),
    );
  }, [projects, currentAdminInfo.isSuperAdmin, currentAdminInfo.email, ownedAccountIdSet]);

  const scopedProjectIdSet = useMemo(
    () => new Set(scopedProjects.map((p) => p.id)),
    [scopedProjects],
  );

  const unassignedProjects = useMemo(
    () =>
      projects.filter(
        (p) => !(p.accountManagerEmail || "").trim() && !(p.accountId || "").trim(),
      ),
    [projects],
  );

  const scopedTasks = useMemo(() => {
    if (currentAdminInfo.isSuperAdmin) return tasks;
    return tasks.filter((t) => Boolean(t.projectId) && scopedProjectIdSet.has(t.projectId!));
  }, [tasks, currentAdminInfo.isSuperAdmin, scopedProjectIdSet]);

  const activeTaskDrawer = useMemo(
    () => (activeTaskId ? scopedTasks.find((t) => t.id === activeTaskId) ?? null : null),
    [scopedTasks, activeTaskId],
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

  // Scoped unread counts mapped by Project ID & Task ID (zero cross-AM chat badge leaks)
  const scopedUnreadByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const notif of chatNotifications) {
      const nAny = notif as ChatNotification & { projectId?: string };
      if (nAny.projectId) {
        if (currentAdminInfo.isSuperAdmin || scopedProjectIdSet.has(nAny.projectId)) {
          map.set(nAny.projectId, (map.get(nAny.projectId) ?? 0) + 1);
        }
        continue;
      }
      if (typeof notif.taskId === "string" && notif.taskId.startsWith("project:")) {
        const pid = notif.taskId.slice("project:".length);
        if (currentAdminInfo.isSuperAdmin || scopedProjectIdSet.has(pid)) {
          map.set(pid, (map.get(pid) ?? 0) + 1);
        }
        continue;
      }
      const task = scopedTasks.find((t) => t.id === notif.taskId);
      if (task?.projectId) {
        map.set(task.projectId, (map.get(task.projectId) ?? 0) + 1);
      }
    }
    return map;
  }, [chatNotifications, scopedTasks, currentAdminInfo.isSuperAdmin, scopedProjectIdSet]);

  const unreadTaskIdSet = useMemo(() => {
    const allowedTaskIds = new Set(scopedTasks.map((t) => t.id));
    return new Set(
      chatNotifications
        .map((n) => n.taskId)
        .filter((tid) => currentAdminInfo.isSuperAdmin || allowedTaskIds.has(tid)),
    );
  }, [chatNotifications, scopedTasks, currentAdminInfo.isSuperAdmin]);

  // Current Active Project — strictly restricted to `scopedProjects` so AMs can NEVER open a foreign `?project=<id>`
  const detailProject = useMemo(() => {
    return detailId ? scopedProjects.find((p) => p.id === detailId) || null : null;
  }, [detailId, scopedProjects]);

  // Tasks for Current Project
  const currentProjectTasks = useMemo(() => {
    if (!detailProject) return [];
    return scopedTasks.filter((t) => t.projectId === detailProject.id);
  }, [detailProject, scopedTasks]);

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
    ownerEmail?: string | null,
  ): { targetRoles: ("super_admin" | "ops_admin")[]; targetEmails?: string[] } => {
    if (!currentAdminInfo.isSuperAdmin) return { targetRoles: ["super_admin"] };
    const clean = (ownerEmail || "").trim().toLowerCase();
    if (clean && clean !== currentAdminInfo.email) {
      return { targetRoles: ["super_admin", "ops_admin"], targetEmails: [clean] };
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
    // For Account Managers (`!isSuperAdmin`), ALWAYS stamp their own email so firestore.rules passes.
    const amEmail = currentAdminInfo.isSuperAdmin
      ? ((allowedLinkedAccount?.ownerEmail || formData.accountManagerEmail || "").trim().toLowerCase() || null)
      : currentAdminInfo.email;
    const amName = amEmail ? getAccountManagerProfile(amEmail, allowedLinkedAccount?.ownerName).name : null;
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
      accountId: allowedLinkedAccount?.id ?? null,
      accountManagerEmail: amEmail,
      accountManagerName: amName,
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

    // Notify Super Admin & owning Account Manager ONLY (zero cross-AM leak)
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(amEmail),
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
  }) => {
    if (!editingProject) return;
    const existingOwnerEmail = (editingProject.accountManagerEmail || "").trim().toLowerCase();
    const isForeignOwned =
      !currentAdminInfo.isSuperAdmin &&
      Boolean(existingOwnerEmail) &&
      existingOwnerEmail !== currentAdminInfo.email;
    const canSyncAccount = (acc: WorkspaceAccount | null | undefined) =>
      Boolean(
        acc &&
          (currentAdminInfo.isSuperAdmin ||
            (acc.ownerEmail || "").trim().toLowerCase() === currentAdminInfo.email),
      );
    const requestedAccount = formData.accountId
      ? workspaceAccounts.find((a) => a.id === formData.accountId) ?? null
      : null;
    const nextAccountId = isForeignOwned
      ? (editingProject.accountId ?? null)
      : canSyncAccount(requestedAccount)
        ? requestedAccount!.id
        : null;
    const linkedAccount = nextAccountId
      ? workspaceAccounts.find((a) => a.id === nextAccountId) ?? null
      : null;
    const amEmail = isForeignOwned
      ? existingOwnerEmail || null
      : currentAdminInfo.isSuperAdmin
        ? ((linkedAccount?.ownerEmail || formData.accountManagerEmail || "").trim().toLowerCase() || null)
        : currentAdminInfo.email;
    const amName = amEmail ? getAccountManagerProfile(amEmail, linkedAccount?.ownerName ?? editingProject.accountManagerName).name : null;

    await updateDoc(doc(db, "projects", editingProject.id), {
      name: formData.name,
      clientName: formData.clientName || linkedAccount?.name || null,
      description: formData.description,
      projectTypes: formData.projectTypes,
      status: formData.status,
      startDate: formData.startDate || null,
      endDate: formData.endDate || null,
      memberIds: formData.memberIds || [],
      accountId: nextAccountId,
      accountManagerEmail: amEmail,
      accountManagerName: amName,
      updatedAt: serverTimestamp(),
    });

    if (!isForeignOwned) {
      const oldAccount = editingProject.accountId
        ? workspaceAccounts.find((a) => a.id === editingProject.accountId) ?? null
        : null;
      if (oldAccount && oldAccount.id !== nextAccountId && canSyncAccount(oldAccount)) {
        await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, oldAccount.id), {
          linkedProjectIds: arrayRemove(editingProject.id),
          updatedAt: serverTimestamp(),
        });
      }
      if (linkedAccount && editingProject.accountId !== linkedAccount.id && canSyncAccount(linkedAccount)) {
        await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, linkedAccount.id), {
          linkedProjectIds: arrayUnion(editingProject.id),
          updatedAt: serverTimestamp(),
        });
      }
    }
    if (formData.memberIds && formData.memberIds.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: formData.memberIds,
        title: `📁 Project Updated: ${formData.name}`,
        body: `Project details or team assignments were updated for "${formData.name}".`,
        tab: "tasks",
      }).catch(() => {});
    }
    const currentAdmin = getAuth().currentUser;
    const actorName = currentAdmin?.displayName || currentAdmin?.email || "Admin";
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(amEmail),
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
    const linked = scopedTasks.filter((t) => t.projectId === projectId);
    const proj = scopedProjects.find((p) => p.id === projectId);
    if (!proj) return;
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
      if (proj.accountId) {
        const linkedAcc = workspaceAccounts.find((a) => a.id === proj.accountId);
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

  const handleReleaseProject = async (proj: Project) => {
    const ok = await confirmDialog({
      title: `Release "${proj.name}" back to unassigned?`,
      message:
        "This moves the project back to unassigned so you or another Account Manager (or Super Admin) can reassign it.",
      confirmLabel: "Release project",
    });
    if (!ok) return;
    try {
      await releaseProjectFromAm({
        project: proj,
        actorName: currentAdminInfo.name,
        actorEmail: currentAdminInfo.email,
        ownedAccounts: workspaceAccounts,
      });
      if (detailId === proj.id) setDetailId(null);
      toast.success(`Released "${proj.name}" back to unassigned`);
    } catch (err) {
      console.error("[projects] release project failed", err);
      toast.error("Could not release project", {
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
    const actorName = currentAdmin?.displayName || currentAdmin?.email || "Admin";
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
    subtasks?: SubtaskItem[];
  }) => {
    if (!detailId) return;

    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    const linkedAccount = detailProject?.accountId
      ? workspaceAccounts.find((a) => a.id === detailProject.accountId) ?? null
      : null;

    const assignedWorkerNames = formData.workerIds
      .map((id) => {
        const w = workers.find((x) => x.id === id);
        return w ? `${w.firstName} ${w.lastName}` : id;
      })
      .join(", ");

    const assignedToVal = formData.workerIds.length === 1 ? formData.workerIds[0] : formData.workerIds;
    const attribution = buildTaskCreateAttribution({
      actor,
      assignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      accountId: linkedAccount?.id ?? detailProject?.accountId ?? null,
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
      status: formData.status || "assigned",
      startDate: formData.startDate ? new Date(`${formData.startDate}T12:00:00Z`) : null,
      dueDate: formData.dueDate ? new Date(`${formData.dueDate}T12:00:00Z`) : null,
      photo: formData.photo || null,
      subtasks: sanitizeSubtasks(formData.subtasks),
      ...attribution,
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
      for (const workerId of formData.workerIds) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: `New Task in ${detailProject?.name || "Project"}`,
          message: formData.notificationMessage || `You have been assigned to: ${formData.title}`,
          type: "schedule",
          priority: formData.priority || "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {});
      }

      void sendExpoPushToWorkers(db, {
        recipientUids: formData.workerIds,
        title: `New Task in ${detailProject?.name || "Project"}`,
        body: formData.notificationMessage || formData.title,
        taskId: taskRef.id,
        taskTitle: formData.title,
      }).catch(() => {});
    }
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail),
      category: "task",
      eventType: "task_created",
      title: `📋 New Task in ${detailProject?.name || "Project"}: ${formData.title}`,
      body: `${actorName} assigned "${formData.title}" to ${assignedWorkerNames || "Unassigned"}.`,
      href: `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(taskRef.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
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
    subtasks?: SubtaskItem[];
  }) => {
    if (!editingTaskModal) return;

    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;

    const assignedWorkerNames = formData.workerIds
      .map((id) => {
        const w = workers.find((x) => x.id === id);
        return w ? `${w.firstName} ${w.lastName}` : id;
      })
      .join(", ");

    const assignedToVal = formData.workerIds.length === 1 ? formData.workerIds[0] : formData.workerIds;
    const reassignAttribution = buildTaskReassignAttribution({
      actor,
      prevAssignedTo: editingTaskModal.assignedTo,
      nextAssignedTo: assignedToVal,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
      prevHistory: editingTaskModal.assignmentHistory,
      assignedAtValue: serverTimestamp(),
    });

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
      subtasks: sanitizeSubtasks(formData.subtasks),
      ...reassignAttribution,
      updatedAt: serverTimestamp(),
    });

    const updateMsg = formData.notificationMessage || `Task details updated: ${formData.title}`;
    if (formData.workerIds.length > 0) {
      for (const workerId of formData.workerIds) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: "Task Directive Updated",
          message: updateMsg,
          type: "schedule",
          priority: formData.priority || "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {});
      }
      void sendExpoPushToWorkers(db, {
        recipientUids: formData.workerIds,
        title: "Task Directive Updated",
        body: updateMsg,
        taskId: editingTaskModal.id,
        taskTitle: formData.title,
      }).catch(() => {});
    }
    void notifyAdmins(db, {
      ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? editingTaskModal.assignedByEmail),
      category: "task",
      eventType: "task_updated",
      title: `✏️ Task Updated: ${formData.title}`,
      body: `${actorName} updated "${formData.title}" (assigned to ${assignedWorkerNames || "Unassigned"}).`,
      href: detailId
        ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(editingTaskModal.id)}`
        : `/admin/tasks?task=${encodeURIComponent(editingTaskModal.id)}`,
      actorUid: currentAdmin?.uid,
      actorName,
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
      if (updatedFields.subtasks !== undefined) {
        payload.subtasks = sanitizeSubtasks(updatedFields.subtasks);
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

      const ids = getAssigneeIds(updatedFields.assignedTo ?? activeTaskDrawer.assignedTo);
      const msgBody =
        notificationMsg ||
        `Task "${updatedFields.title || activeTaskDrawer.title}" was updated.`;
      if (ids.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: ids,
          title: `Update: ${updatedFields.title || activeTaskDrawer.title}`,
          body: msgBody,
          taskId: activeTaskDrawer.id,
          taskTitle: updatedFields.title || activeTaskDrawer.title,
        }).catch(() => {});
      }
      void notifyAdmins(db, {
        ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? activeTaskDrawer.assignedByEmail),
        category: "task",
        eventType: "task_field_updated",
        title: `✏️ Task Updated: ${updatedFields.title || activeTaskDrawer.title}`,
        body: `${actorName}: ${msgBody}`,
        href: detailId
          ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(activeTaskDrawer.id)}`
          : `/admin/tasks?task=${encodeURIComponent(activeTaskDrawer.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        taskId: activeTaskDrawer.id,
        projectId: detailId || activeTaskDrawer.projectId,
      });
    } catch (err) {
      console.error("Failed to update task field:", err);
      toast.error("Failed to save update");
    }
  };

  const handleQuickUpdateStatus = async (taskId: string, newStatus: string) => {
    try {
      await updateDoc(doc(db, "tasks", taskId), {
        status: newStatus,
        updatedAt: serverTimestamp(),
      });
      const t = tasks.find((x) => x.id === taskId);
      if (t) {
        const ids = getAssigneeIds(t.assignedTo);
        if (ids.length > 0) {
          void sendExpoPushToWorkers(db, {
            recipientUids: ids,
            title: `Task Status: ${newStatus.replace(/-/g, " ").toUpperCase()}`,
            body: `"${t.title}" moved to ${newStatus.replace(/-/g, " ")}.`,
            taskId,
            taskTitle: t.title,
          }).catch(() => {});
        }
        const currentAdmin = getAuth().currentUser;
        const actorName = currentAdmin?.displayName || currentAdmin?.email || "Admin";
        void notifyAdmins(db, {
          ...scopedAdminNotifyTarget(detailProject?.accountManagerEmail ?? t.assignedByEmail),
          category: "task",
          eventType: "task_status_changed",
          title: `🔄 Task Status: ${t.title}`,
          body: `${actorName} moved "${t.title}" to ${newStatus.replace(/-/g, " ")}.`,
          href: detailId
            ? `/admin/projects?project=${encodeURIComponent(detailId)}&task=${encodeURIComponent(taskId)}`
            : `/admin/tasks?task=${encodeURIComponent(taskId)}`,
          actorUid: currentAdmin?.uid,
          actorName,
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
    try {
      const currentAdmin = getAuth().currentUser;
      const actor = resolveTaskActor(currentAdmin);
      const actorName = actor.name;
      await updateDoc(doc(db, "tasks", task.id), {
        status: "completed",
        approvedAt: serverTimestamp(),
        approvedBy: actorName,
        approvedByEmail: actor.email,
        updatedAt: serverTimestamp(),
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

      const ids = getAssigneeIds(task.assignedTo);
      for (const workerId of ids) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: "Task Approved ✅",
          message: `Your task "${task.title}" has been approved!`,
          type: "task",
          priority: "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {});
      }

      if (ids.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: ids,
          title: "Task Approved ✅",
          body: `Your task "${task.title}" has been approved!`,
          taskId: task.id,
          taskTitle: task.title,
        }).catch(() => {});
      }
      void notifyAdmins(db, {
        ...scopedAdminNotifyTarget(
          (task.projectId ? projects.find((p) => p.id === task.projectId)?.accountManagerEmail : null) ??
            task.assignedByEmail,
        ),
        category: "task",
        eventType: "task_approved",
        title: `✅ Task Approved: ${task.title}`,
        body: `${actorName} approved task "${task.title}".`,
        href: task.projectId
          ? `/admin/projects?project=${encodeURIComponent(task.projectId)}&task=${encodeURIComponent(task.id)}`
          : `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        taskId: task.id,
        projectId: task.projectId,
      });
      toast.success("Task approved", { description: task.title });
      void logActivity({ action: "approved", entity: "task", entityId: task.id, label: task.title });
    } catch (err) {
      console.error("Failed to approve task:", err);
      toast.error("Failed to approve task");
    }
  };

  const handleRejectTask = async (task: TaskRow) => {
    const reason = await promptDialog({
      title: `Request changes on "${task.title}"`,
      message: "The task goes back to In progress and assignees are notified with your feedback.",
      placeholder: "What needs to be revised? (optional)",
      multiline: true,
      confirmLabel: "Send back",
    });
    if (reason === null) return;

    try {
      const currentAdmin = getAuth().currentUser;
      const actor = resolveTaskActor(currentAdmin);
      const actorName = actor.name;
      await updateDoc(doc(db, "tasks", task.id), {
        status: "in-progress",
        rejectedAt: serverTimestamp(),
        rejectedBy: actorName,
        rejectedByEmail: actor.email,
        rejectionReason: reason.trim() || "Needs revision",
        updatedAt: serverTimestamp(),
      });

      if (task.projectId) {
        void updateDoc(doc(db, "projects", task.projectId), {
          status: "active",
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }

      const ids = getAssigneeIds(task.assignedTo);
      for (const workerId of ids) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: "Task Needs Revision ⚠️",
          message: `Task "${task.title}" rejected: ${reason.trim() || "Needs revision"}`,
          type: "task",
          priority: "high",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {});
      }

      if (ids.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: ids,
          title: "Task Needs Revision ⚠️",
          body: `Task "${task.title}" rejected: ${reason.trim() || "Needs revision"}`,
          taskId: task.id,
          taskTitle: task.title,
        }).catch(() => {});
      }
      void notifyAdmins(db, {
        ...scopedAdminNotifyTarget(
          (task.projectId ? projects.find((p) => p.id === task.projectId)?.accountManagerEmail : null) ??
            task.assignedByEmail,
        ),
        category: "task",
        eventType: "task_rejected",
        title: `⚠️ Changes Requested: ${task.title}`,
        body: `${actorName} requested changes on "${task.title}": ${reason.trim() || "Needs revision"}`,
        href: task.projectId
          ? `/admin/projects?project=${encodeURIComponent(task.projectId)}&task=${encodeURIComponent(task.id)}`
          : `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: currentAdmin?.uid,
        actorName,
        taskId: task.id,
        projectId: task.projectId,
        urgent: true,
      });
      toast.warning("Changes requested", { description: task.title });
      void logActivity({ action: "rejected", entity: "task", entityId: task.id, label: task.title, detail: reason.trim() || "Needs revision" });
    } catch (err) {
      console.error("Failed to reject task:", err);
      toast.error("Failed to reject task");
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
    return (
      <div className="space-y-6">
        {/* Project Header Bar with Switcher, Status & View Tabs */}
        <ProjectHeaderBar
          project={detailProject}
          allProjects={scopedProjects}
          tasks={currentProjectTasks}
          workers={workers}
          viewMode={viewMode}
          unreadChatCount={scopedUnreadByProject.get(detailProject.id) ?? 0}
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

        {/* View Mode 5: Overview / Dashboard View */}
        {viewMode === "overview" && (
          <ProjectOverviewView
            project={detailProject}
            tasks={currentProjectTasks}
            workers={workers}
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
            currentEmail={currentAdminInfo.email}
            onClose={() => setEditingProject(null)}
            onSubmit={handleEditProject}
          />
        )}
      </div>
    );
  }

  // ─── RENDER: Projects Hub (Scoped to own projects for AMs, full studio for Super Admin) ───
  return (
    <div className="space-y-6">
      <ProjectsHubView
        projects={scopedProjects}
        tasks={scopedTasks}
        workers={workers}
        workspaceAccounts={workspaceAccounts}
        unreadByProject={scopedUnreadByProject}
        isSuperAdmin={currentAdminInfo.isSuperAdmin}
        canChooseProjects={canChooseProjects}
        canUnclaimProjects={canUnclaimProjects}
        unassignedProjectsCount={unassignedProjects.length}
        onOpenChooseProjects={() => setShowChooseModal(true)}
        onReleaseProject={handleReleaseProject}
        onSelectProject={(pid) => {
          setDetailId(pid);
          setViewMode("list");
        }}
        onOpenProjectChat={(p) => {
          setDetailId(p.id);
          setViewMode("chat");
        }}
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

      {/* Choose Unassigned Projects Modal (Account Manager ONLY, gated by settings/workspace) */}
      {showChooseModal && !currentAdminInfo.isSuperAdmin && canChooseProjects && (
        <ClaimUnassignedProjectsModal
          unassignedProjects={unassignedProjects}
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
          currentEmail={currentAdminInfo.email}
          onClose={() => setEditingProject(null)}
          onSubmit={handleEditProject}
        />
      )}
    </div>
  );
}
