"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addDoc, collection, getDocs, query, serverTimestamp, where } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { getAdminRoleMeta, isPathAllowedForRole, resolveHrefForRole, type AdminRole } from "@/lib/admin/nav";
import { WORKSPACE_ACCOUNTS_COLLECTION } from "@/lib/admin/workspace";
import { TASK_DEPARTMENTS } from "@/lib/admin/constants";
import { confirmDialog, toast } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import {
  buildTaskCreateAttribution,
  formatTaskAssignAlertCopy,
  resolveTaskActor,
} from "@/lib/admin/taskAttribution";
import { sanitizeBriefItems, sanitizeSubtasks } from "@/components/admin/projects/types";
import { notifyAdmins } from "@/lib/adminNotifications";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import type {
  AdminAiAction,
  AdminAiChatResponse,
  AdminAiClientReplyDraft,
  AdminAiCreateTaskDraft,
  AdminAiDialect,
  AdminAiDraft,
  AdminAiGenerateReportDraft,
  AdminAiHistoryTurn,
  AdminAiHrNoticeDraft,
  AdminAiProviderInfo,
  AdminAiSendHrAlertDraft,
  AdminAiStatusResponse,
  AdminAiToolCallDiagnostic,
} from "@/lib/admin/adminAiTypes";
import {
  buildSavedSessionObject,
  createNewSessionId,
  deleteAdminAiSessionFromCloud,
  exportSessionsDebugJson,
  listAdminAiSessionsFromCloud,
  loadLocalAdminSessions,
  removeLocalAdminSession,
  saveAdminAiSessionToCloud,
  upsertLocalAdminSession,
  type SavedAiChatSession,
} from "@/lib/admin/aiChatStorage";
import {
  buildSessionMemorySignature,
  extractChatSessionMemory,
  type ChatSessionMemory,
} from "@/lib/admin/aiChatMemory";
import AiReportCard from "@/components/admin/AiReportCard";
import AiActionCard, {
  executeAgentActionDraft,
  type ExecutableAgentDraft,
} from "@/components/admin/AiActionCards";
import {
  isBrowserSpeechRecognitionSupported,
  isMediaRecorderSupported,
  speakTextWithNeuralTts,
  startAudioRecording,
  startBrowserSpeechRecognition,
  stopSpeaking,
  unlockAudioPlayback,
  type ActiveAudioRecorder,
  type BrowserSpeechRecognitionInstance,
  type RecordedAudioPayload,
} from "@/lib/admin/voiceSpeech";

interface Props {
  open: boolean;
  onClose: () => void;
  onNavigate: (href: string) => void;
  role: AdminRole;
  pathname: string;
}

interface UiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: number;
  provider?: string;
  model?: string;
  mode?: "llm" | "local";
  actions?: AdminAiAction[];
  draft?: AdminAiDraft | null;
  drafts?: AdminAiDraft[];
  draftDone?: boolean;
  actionDoneByKey?: Record<string, boolean>;
  createdByIndex?: Record<number, { taskId?: string; href?: string }>;
  setupHint?: boolean;
  inputSource?: "text" | "voice";
  sttProvider?: string;
  sttModel?: string;
  latencyMs?: number;
  toolCalls?: AdminAiToolCallDiagnostic[];
  feedback?: "up" | "down";
  feedbackNote?: string;
}

const MAX_PERSISTED_TURNS = 30;

function isExecutableAgentDraft(d: AdminAiDraft): d is ExecutableAgentDraft {
  return (
    d.type === "update_task" ||
    d.type === "edit_task_details" ||
    d.type === "create_project" ||
    d.type === "create_workspace_account" ||
    d.type === "assign_project_am" ||
    d.type === "review_exception" ||
    d.type === "review_reimbursement" ||
    d.type === "add_payroll_adjustment" ||
    d.type === "review_worker"
  );
}

const ADMIN_AI_STORAGE_PREFIX = "mft_admin_ai_v1_";
const ADMIN_AI_SESSIONS_PREFIX = "mft_admin_ai_sessions_v2_";

function getStorageKey(uid: string | undefined, role: AdminRole): string | null {
  if (!uid) return null;
  return `${ADMIN_AI_STORAGE_PREFIX}${uid}_${role}`;
}

/**
 * Clears persisted Admin Super AI chat transcripts from localStorage.
 * Called on sign-out and unauthorized auth fallbacks so sensitive HR/payroll/studio
 * conversations never linger on shared studio machines (cloud sessions stay in Firestore).
 */
export function clearAdminAiHistory(uid?: string): void {
  if (typeof window === "undefined") return;
  try {
    const prefixes = [
      uid ? `${ADMIN_AI_STORAGE_PREFIX}${uid}_` : ADMIN_AI_STORAGE_PREFIX,
      uid ? `${ADMIN_AI_SESSIONS_PREFIX}${uid}_` : ADMIN_AI_SESSIONS_PREFIX,
    ];
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && prefixes.some((p) => key.startsWith(p))) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    /* ignore storage errors */
  }
}

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const ARABIC_RE = /[\u0600-\u06FF]/;

function isRtl(text: string): boolean {
  return ARABIC_RE.test(text);
}

/** Safe inline markdown formatter (bold + inline code; zero dangerouslySetInnerHTML). */
function renderInlineMarkdown(line: string, keyPrefix: string) {
  const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-zinc-950 dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded bg-zinc-200/80 px-1 py-0.5 font-code text-[11px] text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={key}>{part}</Fragment>;
  });
}

function SafeMarkdown({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  return (
    <div className="space-y-1.5 text-[13px] leading-relaxed">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;
        const bulletMatch = line.match(/^[-*•]\s+(.*)$/);
        if (bulletMatch) {
          return (
            <div key={idx} className="flex items-start gap-2">
              <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
              <span className="min-w-0 flex-1">{renderInlineMarkdown(bulletMatch[1], `b-${idx}`)}</span>
            </div>
          );
        }
        const numMatch = line.match(/^(\d+)\.\s+(.*)$/);
        if (numMatch) {
          return (
            <div key={idx} className="flex items-start gap-2">
              <span className="shrink-0 font-code text-[11px] font-bold text-red-600">{numMatch[1]}.</span>
              <span className="min-w-0 flex-1">{renderInlineMarkdown(numMatch[2], `n-${idx}`)}</span>
            </div>
          );
        }
        const headingMatch = line.match(/^#{1,3}\s+(.*)$/);
        if (headingMatch) {
          return (
            <p key={idx} className="font-bold text-zinc-950 dark:text-white">
              {renderInlineMarkdown(headingMatch[1], `h-${idx}`)}
            </p>
          );
        }
        return <p key={idx}>{renderInlineMarkdown(line, `p-${idx}`)}</p>;
      })}
    </div>
  );
}

function quickPromptsFor(role: AdminRole, pathname: string): Array<{ label: string; prompt: string }> {
  if (role === "ops_admin") {
    return [
      { label: "📊 تقرير مشاريعي", prompt: "طلعلي تقرير المشاريع والتاسكات بتاعتي" },
      { label: "My Workspace briefing", prompt: "Give me a briefing of my accounts, my projects, and my overdue or pending tasks" },
      { label: "Draft task", prompt: "Create task for marketing to prepare social media delivery assets" },
      { label: "مشروع جديد", prompt: "اعملي مشروع جديد باسم Q2 Campaign" },
      { label: "ملخص حساباتي", prompt: "اعرض ملخص حساباتي ومشاريعي والمهام المتأخرة أو المعلقة للاعتماد" },
    ];
  }

  if (role === "hr_admin") {
    if (pathname.startsWith("/admin/exceptions")) {
      return [
        { label: "📊 تقرير الاستثناءات", prompt: "طلعلي تقرير الاستثناءات والمصاريف" },
        { label: "Pending exceptions", prompt: "Summarize all pending exceptions, overtime, and leave requests" },
        { label: "HR-POL-2026 rules", prompt: "Explain HR-POL-2026 overtime, lateness, and 240m permission quota rules" },
        { label: "Draft HR alert", prompt: "Draft an HR alert reminding staff about 10:00–11:00 clock-in and 2h check-in" },
      ];
    }
    return [
      { label: "📊 تقرير الحضور", prompt: "طلعلي تقرير الحضور للشهر ده" },
      { label: "💰 تقرير المرتبات", prompt: "طلعلي تقرير المرتبات HR-POL-2026" },
      { label: "ملخص الحضور", prompt: "مين متصل أونلاين ومين متأخر أو خامل اليوم؟" },
      { label: "Pending reviews", prompt: "Show pending exceptions, overtime requests, and reimbursements" },
      { label: "Draft HR alert", prompt: "Draft an HR announcement reminding the team about 2h presence check-ins" },
    ];
  }

  return [
    { label: "Studio briefing", prompt: "Give me today's full studio briefing across Operations, HR attendance, and pending approvals" },
    { label: "📊 تقرير المرتبات", prompt: "طلعلي تقرير المرتبات HR-POL-2026" },
    { label: "📊 تقرير المشاريع", prompt: "طلعلي تقرير المشاريع والتاسكات وحجم شغل الأكونت مانجرز" },
    { label: "ملخص الحضور والمهام", prompt: "اعرض ملخص الحضور اليوم والمتأخرين مع المهام المعلقة للاعتماد" },
    { label: "Draft task", prompt: "Create task for development team to audit client portal delivery" },
  ];
}

interface AiScopedProjectOption {
  id: string;
  name: string;
  accountId?: string | null;
  accountManagerEmail?: string | null;
}

interface AiScopedAccountOption {
  id: string;
  name: string;
  ownerEmail?: string | null;
}

interface AiWorkerOption {
  id: string;
  name: string;
  department: string;
  role?: string;
}

interface EditableTaskDraftState {
  title: string;
  description: string;
  department: string;
  priority: AdminAiCreateTaskDraft["priority"];
  dueDate: string;
  projectId: string;
  projectName: string;
  accountId: string;
  accountName: string;
  workerIds: string[];
  workerNamesById: Record<string, string>;
  briefItems: Array<{ title: string; link?: string; description?: string }>;
}

function toEditableTaskState(draft: AdminAiCreateTaskDraft): EditableTaskDraftState {
  const initialWorkers = Array.from(
    new Set([...(draft.workerIds ?? []), ...(draft.assignedTo ?? [])].filter(Boolean)),
  );
  const workerNamesById: Record<string, string> = {};
  const names = Array.isArray(draft.assignedWorkerNames) ? draft.assignedWorkerNames : [];
  for (let i = 0; i < initialWorkers.length; i++) {
    const id = initialWorkers[i];
    const name = names[i]?.trim();
    if (id && name) {
      workerNamesById[id] = name;
    }
  }
  const initialBriefItems =
    Array.isArray(draft.briefItems) && draft.briefItems.length > 0
      ? draft.briefItems
          .filter((b) => b && typeof b.title === "string" && b.title.trim())
          .map((b) => ({
            title: b.title.trim(),
            ...(b.link ? { link: b.link } : {}),
            ...(b.description ? { description: b.description } : {}),
          }))
      : Array.isArray(draft.subtasks)
        ? draft.subtasks.filter(Boolean).map((title) => ({ title }))
        : [];
  return {
    title: draft.title || "",
    description: draft.description || "",
    department: draft.department || "general",
    priority: draft.priority || "medium",
    dueDate: draft.dueDate ?? "",
    projectId: draft.projectId ?? "",
    projectName: draft.projectName ?? "",
    accountId: draft.accountId ?? "",
    accountName: draft.accountName ?? "",
    workerIds: initialWorkers,
    workerNamesById,
    briefItems: initialBriefItems,
  };
}

async function executeCreateTaskFromDraft(params: {
  state: EditableTaskDraftState;
  role: AdminRole;
  scopedProjects: AiScopedProjectOption[];
  scopedAccounts: AiScopedAccountOption[];
  approvedWorkers: AiWorkerOption[];
}): Promise<{ taskId: string; openHref: string }> {
  const { state, role, scopedProjects, scopedAccounts, approvedWorkers } = params;
  const cleanTitle = state.title.trim();
  if (!cleanTitle) {
    throw new Error("Task title is required");
  }

  const currentAdmin = auth.currentUser;
  const actor = resolveTaskActor(currentAdmin);
  const actorName = actor.name;

  const workerNameById = new Map<string, string>(Object.entries(state.workerNamesById));
  for (const w of approvedWorkers) {
    workerNameById.set(w.id, w.name);
  }
  const workerIds = Array.from(new Set(state.workerIds.filter(Boolean)));
  const assignedTo =
    workerIds.length === 0 ? "" : workerIds.length === 1 ? workerIds[0] : workerIds;
  const assignedWorkerName =
    workerIds.length > 0
      ? workerIds.map((id) => workerNameById.get(id) || id).join(", ")
      : "Unassigned";

  // Fall back to server-validated `{ id, name }` when client picker hydration is still in flight
  // (Firestore rules independently enforce ownership on write).
  const matchedProject = state.projectId
    ? scopedProjects.find((p) => p.id === state.projectId) ?? null
    : null;
  const chosenProject: AiScopedProjectOption | null =
    matchedProject ??
    (state.projectId
      ? { id: state.projectId, name: state.projectName || "" }
      : null);

  const chosenAccountId = state.accountId || chosenProject?.accountId || "";
  const matchedAccount = chosenAccountId
    ? scopedAccounts.find((a) => a.id === chosenAccountId) ?? null
    : null;
  const chosenAccount: AiScopedAccountOption | null =
    matchedAccount ??
    (chosenAccountId
      ? { id: chosenAccountId, name: state.accountName || "" }
      : null);

  const attribution = buildTaskCreateAttribution({
    actor,
    assignedTo,
    assignedWorkerName,
    accountId: chosenAccount?.id ?? null,
    accountName: chosenAccount?.name ?? null,
    assignedAtValue: serverTimestamp(),
  });

  const cleanBriefItems = sanitizeBriefItems(
    state.briefItems.map((item, idx) => ({
      id: `ai_brief_${Date.now()}_${idx}`,
      title: item.title,
      link: item.link ?? "",
      description: item.description ?? "",
    })),
  );

  const cleanSubtasks = sanitizeSubtasks(
    cleanBriefItems.map((item, idx) => ({
      id: `ai_sub_${Date.now()}_${idx}`,
      title: item.title,
      completed: false,
    })),
  );

  const workerNames = workerIds.map((id) => workerNameById.get(id) || id);

  const payload: Record<string, unknown> = {
    title: cleanTitle,
    description: state.description.trim(),
    projectName: chosenProject?.name || "",
    department: state.department || "general",
    photo: null,
    assignedTo,
    assignedWorkerName,
    priority: state.priority || "medium",
    status: "assigned",
    startDate: null,
    dueDate: state.dueDate ? new Date(`${state.dueDate}T12:00:00Z`) : null,
    briefItems: cleanBriefItems,
    subtasks: cleanSubtasks,
    ...attribution,
    createdAt: serverTimestamp(),
  };
  if (chosenProject) {
    payload.projectId = chosenProject.id;
  }

  const ref = await addDoc(collection(db, "tasks"), payload);

  // Write real worker in-app `alerts` docs + Expo push notifications
  if (workerIds.length > 0) {
    const copy = formatTaskAssignAlertCopy({
      actorName,
      taskTitle: cleanTitle,
      projectName: chosenProject?.name ?? chosenAccount?.name ?? null,
      action: "assigned",
    });
    await Promise.all(
      workerIds.map((workerId) =>
        addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: "task_assigned",
          taskId: ref.id,
          taskStage: "assigned",
          projectId: chosenProject?.id || null,
          projectName: chosenProject?.name || chosenAccount?.name || null,
          assignedByName: actorName,
          assignedByEmail: actor.email,
          assignedByRole: actor.role,
          workerNames,
          priority: state.priority || "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actorName,
        }).catch(() => {}),
      ),
    );

    void sendExpoPushToWorkers(db, {
      recipientUids: workerIds,
      title: copy.pushTitle,
      body: copy.pushBody,
      taskId: ref.id,
      taskTitle: cleanTitle,
    }).catch(() => {});
  }

  const targetOwnerEmail = (
    chosenAccount?.ownerEmail ||
    chosenProject?.accountManagerEmail ||
    ""
  )
    .trim()
    .toLowerCase();
  const notifyTarget =
    role === "ops_admin"
      ? { targetRoles: ["super_admin"] as AdminRole[] }
      : targetOwnerEmail && targetOwnerEmail !== (actor.email || "").trim().toLowerCase()
        ? {
            targetRoles: ["super_admin", "ops_admin"] as AdminRole[],
            targetEmails: [targetOwnerEmail],
          }
        : { targetRoles: ["super_admin"] as AdminRole[] };

  const openHref = resolveHrefForRole(
    role === "ops_admin"
      ? `/admin/workspace?tab=tasks&task=${encodeURIComponent(ref.id)}`
      : `/admin/tasks?task=${encodeURIComponent(ref.id)}`,
    role,
  );

  void notifyAdmins(db, {
    ...notifyTarget,
    category: "task",
    eventType: "task_created",
    title: `📋 Task Assigned by ${actorName}: ${cleanTitle}`,
    body: `${actorName} assigned "${cleanTitle}" to ${assignedWorkerName} via MFT Super AI.`,
    href: openHref,
    actorUid: currentAdmin?.uid,
    actorName,
    assignedByName: actorName,
    assignedByEmail: actor.email,
    taskId: ref.id,
    projectId: chosenProject?.id,
    taskStage: "assigned",
    workerNames,
  });

  void logActivity({
    action: "created",
    entity: "task",
    entityId: ref.id,
    label: cleanTitle,
    detail: `Created via MFT Super AI · To: ${assignedWorkerName}`,
  });

  return { taskId: ref.id, openHref };
}

function CreateTaskDraftCard({
  index,
  total,
  state,
  onChange,
  scopedProjects,
  scopedAccounts,
  approvedWorkers,
  createdInfo,
  busy,
  onCreate,
  onOpenCreated,
}: {
  index: number;
  total: number;
  state: EditableTaskDraftState;
  onChange: (next: EditableTaskDraftState) => void;
  scopedProjects: AiScopedProjectOption[];
  scopedAccounts: AiScopedAccountOption[];
  approvedWorkers: AiWorkerOption[];
  createdInfo?: { taskId?: string; href?: string };
  busy: boolean;
  onCreate: () => void;
  onOpenCreated: (href: string) => void;
}) {
  const done = Boolean(createdInfo);
  const workerNameById = useMemo(
    () => new Map(approvedWorkers.map((w) => [w.id, w.name])),
    [approvedWorkers],
  );
  const availableToAdd = useMemo(
    () => approvedWorkers.filter((w) => !state.workerIds.includes(w.id)),
    [approvedWorkers, state.workerIds],
  );

  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-3 text-xs shadow-xs dark:border-zinc-700 dark:bg-zinc-900">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-code text-[10px] font-bold uppercase tracking-wider text-red-600">
          {total > 1 ? `Task ${index + 1} of ${total} · Create Task` : "Ready Action · Create Task"}
        </span>
        {done && (
          <div className="flex items-center gap-1.5">
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
              Created ✓
            </span>
            {createdInfo?.href && (
              <button
                type="button"
                onClick={() => onOpenCreated(createdInfo.href!)}
                className="cursor-pointer rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                Open Task →
              </button>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <input
          type="text"
          value={state.title}
          disabled={done || busy}
          onChange={(e) => onChange({ ...state, title: e.target.value })}
          placeholder="Task title"
          className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
        />
        <textarea
          rows={2}
          value={state.description}
          disabled={done || busy}
          onChange={(e) => onChange({ ...state, description: e.target.value })}
          placeholder="Description"
          className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
        />

        {/* Scoped Project & Account Pickers */}
        <div className="grid grid-cols-2 gap-1.5">
          <select
            value={state.projectId}
            disabled={done || busy}
            onChange={(e) => {
              const nextPid = e.target.value;
              const proj = scopedProjects.find((p) => p.id === nextPid);
              const linkedAcc = proj?.accountId
                ? scopedAccounts.find((a) => a.id === proj.accountId) ?? null
                : null;
              onChange({
                ...state,
                projectId: nextPid,
                projectName: proj?.name ?? "",
                accountId: linkedAcc ? linkedAcc.id : state.accountId,
                accountName: linkedAcc ? linkedAcc.name : state.accountName,
              });
            }}
            aria-label="Task project"
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          >
            <option value="">No project</option>
            {state.projectId && !scopedProjects.some((p) => p.id === state.projectId) && (
              <option value={state.projectId}>{state.projectName || "Linked Project"}</option>
            )}
            {scopedProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={state.accountId}
            disabled={done || busy}
            onChange={(e) => {
              const nextAid = e.target.value;
              const acc = scopedAccounts.find((a) => a.id === nextAid);
              onChange({ ...state, accountId: nextAid, accountName: acc?.name ?? "" });
            }}
            aria-label="Workspace account"
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          >
            <option value="">No account</option>
            {state.accountId && !scopedAccounts.some((a) => a.id === state.accountId) && (
              <option value={state.accountId}>{state.accountName || "Linked Account"}</option>
            )}
            {scopedAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>

        {/* Approved Worker Multi-Picker */}
        <div className="space-y-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-2 dark:border-zinc-700 dark:bg-zinc-800/50">
          <div className="flex flex-wrap items-center gap-1">
            {state.workerIds.length === 0 ? (
              <span className="text-[10.5px] text-zinc-400">Assignees: Unassigned</span>
            ) : (
              state.workerIds.map((wid) => (
                <span
                  key={wid}
                  className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[10.5px] font-semibold text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200"
                >
                  <span>{workerNameById.get(wid) || state.workerNamesById[wid] || wid}</span>
                  {!done && !busy && (
                    <button
                      type="button"
                      aria-label={`Remove ${workerNameById.get(wid) || state.workerNamesById[wid] || wid}`}
                      onClick={() =>
                        onChange({
                          ...state,
                          workerIds: state.workerIds.filter((x) => x !== wid),
                        })
                      }
                      className="cursor-pointer font-bold text-red-500 hover:text-red-700"
                    >
                      ×
                    </button>
                  )}
                </span>
              ))
            )}
          </div>
          {!done && availableToAdd.length > 0 && (
            <select
              value=""
              disabled={busy}
              aria-label="Add worker assignee"
              onChange={(e) => {
                const picked = e.target.value;
                if (!picked || state.workerIds.includes(picked)) return;
                const pickedName = workerNameById.get(picked);
                onChange({
                  ...state,
                  workerIds: [...state.workerIds, picked],
                  workerNamesById: pickedName
                    ? { ...state.workerNamesById, [picked]: pickedName }
                    : state.workerNamesById,
                });
              }}
              className="w-full cursor-pointer rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
            >
              <option value="">+ Add assignee…</option>
              {availableToAdd.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.role && w.role !== "member" ? w.role : w.department})
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Brief & Strategy Preview (when extracted) */}
        {state.briefItems.length > 0 && (
          <div className="space-y-1 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-2 dark:border-zinc-700 dark:bg-zinc-800/50">
            <p className="font-code text-[9.5px] font-semibold uppercase tracking-wider text-zinc-500">
              🧭 Brief &amp; Strategy ({state.briefItems.length})
            </p>
            <div className="flex flex-wrap gap-1">
              {state.briefItems.map((item, stIdx) => (
                <span
                  key={`${item.title}-${stIdx}`}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                >
                  <span>{item.title}</span>
                  {item.link && <span className="text-[9px] text-blue-600 dark:text-blue-400">↗</span>}
                  {!done && !busy && (
                    <button
                      type="button"
                      aria-label={`Remove brief item ${item.title}`}
                      onClick={() =>
                        onChange({
                          ...state,
                          briefItems: state.briefItems.filter((_, i) => i !== stIdx),
                        })
                      }
                      className="cursor-pointer text-zinc-400 hover:text-red-600"
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Department, Priority, Due Date */}
        <div className="grid grid-cols-3 gap-1.5">
          <select
            value={state.department}
            disabled={done || busy}
            onChange={(e) => onChange({ ...state, department: e.target.value })}
            aria-label="Task department"
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          >
            {TASK_DEPARTMENTS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          <select
            value={state.priority}
            disabled={done || busy}
            onChange={(e) =>
              onChange({
                ...state,
                priority: e.target.value as AdminAiCreateTaskDraft["priority"],
              })
            }
            aria-label="Task priority"
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          >
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="urgent">urgent</option>
          </select>
          <input
            type="date"
            value={state.dueDate}
            disabled={done || busy}
            onChange={(e) => onChange({ ...state, dueDate: e.target.value })}
            aria-label="Task due date"
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          />
        </div>

        {!done && (
          <button
            type="button"
            disabled={busy || !state.title.trim()}
            onClick={onCreate}
            className="w-full cursor-pointer rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create Task"}
          </button>
        )}
      </div>
    </div>
  );
}

function TaskDraftBatchBlock({
  taskDrafts,
  role,
  scopedProjects,
  scopedAccounts,
  approvedWorkers,
  createdByIndex,
  onMarkCreated,
  onOpenHref,
}: {
  taskDrafts: AdminAiCreateTaskDraft[];
  role: AdminRole;
  scopedProjects: AiScopedProjectOption[];
  scopedAccounts: AiScopedAccountOption[];
  approvedWorkers: AiWorkerOption[];
  createdByIndex: Record<number, { taskId?: string; href?: string }>;
  onMarkCreated: (idx: number, info: { taskId: string; href: string }) => void;
  onOpenHref: (href: string) => void;
}) {
  const [items, setItems] = useState<EditableTaskDraftState[]>(() =>
    taskDrafts.map(toEditableTaskState),
  );
  const [busyByIdx, setBusyByIdx] = useState<Record<number, boolean>>({});
  const [creatingAll, setCreatingAll] = useState(false);

  const remainingIndices = items
    .map((_, idx) => idx)
    .filter((idx) => !createdByIndex[idx]);

  const handleCreateSingle = async (idx: number) => {
    if (busyByIdx[idx] || createdByIndex[idx]) return;
    setBusyByIdx((prev) => ({ ...prev, [idx]: true }));
    try {
      const { taskId, openHref } = await executeCreateTaskFromDraft({
        state: items[idx],
        role,
        scopedProjects,
        scopedAccounts,
        approvedWorkers,
      });
      onMarkCreated(idx, { taskId, href: openHref });
      toast.success("Task created", { description: items[idx].title.trim() });
    } catch (err) {
      toast.error("Failed to create task", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyByIdx((prev) => ({ ...prev, [idx]: false }));
    }
  };

  const handleCreateAll = async () => {
    if (creatingAll || remainingIndices.length === 0) return;
    setCreatingAll(true);
    let createdCount = 0;
    try {
      for (const idx of remainingIndices) {
        if (!items[idx].title.trim()) continue;
        setBusyByIdx((prev) => ({ ...prev, [idx]: true }));
        try {
          const { taskId, openHref } = await executeCreateTaskFromDraft({
            state: items[idx],
            role,
            scopedProjects,
            scopedAccounts,
            approvedWorkers,
          });
          onMarkCreated(idx, { taskId, href: openHref });
          createdCount += 1;
        } catch (err) {
          toast.error(`Failed creating "${items[idx].title}"`, {
            description: err instanceof Error ? err.message : String(err),
          });
        } finally {
          setBusyByIdx((prev) => ({ ...prev, [idx]: false }));
        }
      }
      if (createdCount > 0) {
        toast.success(`Created ${createdCount} task${createdCount === 1 ? "" : "s"}`);
      }
    } finally {
      setCreatingAll(false);
    }
  };

  return (
    <div dir="ltr" className="mt-3 space-y-2.5">
      {items.length > 1 && remainingIndices.length > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-red-200/80 bg-red-50/70 px-3 py-2 dark:border-red-900/60 dark:bg-red-950/30">
          <span className="font-code text-[10.5px] font-bold text-red-800 dark:text-red-300">
            {remainingIndices.length} of {items.length} tasks ready
          </span>
          <button
            type="button"
            disabled={creatingAll}
            onClick={() => void handleCreateAll()}
            className="cursor-pointer rounded-lg bg-red-600 px-3 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
          >
            {creatingAll ? "Creating All…" : `Create All (${remainingIndices.length}) Tasks`}
          </button>
        </div>
      )}

      {items.map((itemState, idx) => (
        <CreateTaskDraftCard
          key={idx}
          index={idx}
          total={items.length}
          state={itemState}
          onChange={(next) =>
            setItems((prev) => prev.map((cur, i) => (i === idx ? next : cur)))
          }
          scopedProjects={scopedProjects}
          scopedAccounts={scopedAccounts}
          approvedWorkers={approvedWorkers}
          createdInfo={createdByIndex[idx]}
          busy={Boolean(busyByIdx[idx]) || creatingAll}
          onCreate={() => void handleCreateSingle(idx)}
          onOpenCreated={onOpenHref}
        />
      ))}
    </div>
  );
}

function DraftCard({
  draft,
  role,
  done,
  onMarkDone,
  onPromoteNoticeToAlert,
}: {
  draft: AdminAiSendHrAlertDraft | AdminAiClientReplyDraft | AdminAiHrNoticeDraft;
  role: AdminRole;
  done?: boolean;
  onMarkDone: () => void;
  onPromoteNoticeToAlert: (notice: AdminAiHrNoticeDraft) => void;
}) {
  const [busy, setBusy] = useState(false);
  const isOpsTeamReminder = role === "ops_admin";

  // HR Alert / Team Reminder draft editable state
  const [alertTitle, setAlertTitle] = useState(draft.type === "send_hr_alert" ? draft.title : "");
  const [alertMsg, setAlertMsg] = useState(draft.type === "send_hr_alert" ? draft.message : "");
  const [alertRecip, setAlertRecip] = useState<AdminAiSendHrAlertDraft["recipient"]>(
    draft.type === "send_hr_alert"
      ? isOpsTeamReminder
        ? "individual"
        : draft.recipient
      : "all",
  );
  const [alertDept, setAlertDept] = useState(draft.type === "send_hr_alert" ? (draft.department ?? "general") : "general");
  const [alertPrio, setAlertPrio] = useState<AdminAiSendHrAlertDraft["priority"]>(
    draft.type === "send_hr_alert" ? draft.priority : "high",
  );

  // Copyable drafts editable state
  const [replySubject, setReplySubject] = useState(
    draft.type === "client_reply_draft" ? draft.subject : draft.type === "hr_notice_draft" ? draft.title : "",
  );
  const [replyBody, setReplyBody] = useState(
    draft.type === "client_reply_draft" || draft.type === "hr_notice_draft" ? draft.body : "",
  );

  const handleConfirmSendAlert = async () => {
    if (draft.type !== "send_hr_alert") return;
    if (!alertTitle.trim() || !alertMsg.trim()) {
      toast.warning("Alert title and message are required");
      return;
    }

    const ok = await confirmDialog({
      title: isOpsTeamReminder ? "Send team reminder to selected workers?" : "Send HR alert to workers?",
      message: isOpsTeamReminder
        ? `Send "${alertTitle.trim()}" to ${draft.workerIds?.length ?? 0} selected team member(s)?`
        : `Broadcast "${alertTitle.trim()}" to ${alertRecip === "all" ? "all approved workers" : alertRecip === "department" ? `${alertDept} department` : "selected workers"}?`,
      confirmLabel: isOpsTeamReminder ? "Send Reminder" : "Send Alert",
    });
    if (!ok) return;

    setBusy(true);
    try {
      let recipients: string[] = [];
      if ((isOpsTeamReminder || alertRecip === "individual") && draft.workerIds && draft.workerIds.length > 0) {
        recipients = draft.workerIds;
      } else if (!isOpsTeamReminder) {
        const snap = await getDocs(query(collection(db, "workers"), where("status", "==", "approved")));
        snap.forEach((d) => {
          const data = d.data();
          if (alertRecip === "department" && String(data.department || "") !== alertDept) return;
          recipients.push(d.id);
        });
      }

      if (recipients.length === 0) {
        toast.warning("No matching approved workers found for this audience");
        setBusy(false);
        return;
      }

      const actor = resolveTaskActor(auth.currentUser);
      const actorName = actor.name;
      await addDoc(collection(db, "alerts"), {
        type: isOpsTeamReminder ? "schedule" : draft.alertType || "system_announcement",
        title: alertTitle.trim(),
        message: alertMsg.trim(),
        recipient: isOpsTeamReminder ? "individual" : alertRecip,
        department: !isOpsTeamReminder && alertRecip === "department" ? alertDept : "",
        workerId: recipients.length === 1 ? recipients[0] : "",
        priority: isOpsTeamReminder ? "medium" : alertPrio,
        recipients,
        sentBy: actorName,
        ...(isOpsTeamReminder
          ? {
              assignedByName: actorName,
              assignedByEmail: actor.email,
              assignedByRole: actor.role,
            }
          : {}),
        sentAt: serverTimestamp(),
        createdAt: serverTimestamp(),
        recipientCount: recipients.length,
        isRead: false,
        readBy: [],
      });

      void sendExpoPushToWorkers(db, {
        recipientUids: recipients,
        title: isOpsTeamReminder ? `${actorName} · ${alertTitle.trim()}` : `HR Alert · ${actorName}: ${alertTitle.trim()}`,
        body: alertMsg.trim(),
        tab: isOpsTeamReminder ? "tasks" : "alerts",
        urgent: !isOpsTeamReminder && alertPrio === "high",
      });

      void notifyAdmins(db, {
        targetRoles: isOpsTeamReminder ? ["super_admin"] : ["super_admin", "hr_admin"],
        category: isOpsTeamReminder ? "task" : "hr",
        eventType: isOpsTeamReminder ? "team_reminder_sent" : "hr_alert_sent",
        title: isOpsTeamReminder
          ? `💬 Team Reminder by ${actorName}: ${alertTitle.trim()}`
          : `📢 HR Alert by ${actorName}: ${alertTitle.trim()}`,
        body: `${actorName} sent "${alertTitle.trim()}" to ${recipients.length} worker(s) via MFT Super AI.`,
        href: isOpsTeamReminder ? "/admin/workspace?tab=tasks" : "/admin/hr?tab=announcements",
        actorUid: auth.currentUser?.uid,
        actorName,
        ...(isOpsTeamReminder
          ? {
              assignedByName: actorName,
              assignedByEmail: actor.email,
            }
          : {}),
        urgent: !isOpsTeamReminder && alertPrio === "high",
      });

      void logActivity({
        action: "created",
        entity: isOpsTeamReminder ? "task" : "hr",
        label: `Sent ${isOpsTeamReminder ? "team reminder" : "alert"}: ${alertTitle.trim()} to ${recipients.length} workers`,
        detail: `Sent by ${actorName} via MFT Super AI`,
      });

      toast.success(`Alert sent to ${recipients.length} worker(s)`);
      onMarkDone();
    } catch (err) {
      toast.error("Failed to send alert", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied to clipboard");
    } catch {
      toast.warning("Unable to copy automatically — please copy from the text box");
    }
  };

  if (draft.type === "send_hr_alert") {
    return (
      <div className="mt-3 rounded-xl border border-zinc-200 bg-white p-3 text-xs shadow-xs dark:border-zinc-700 dark:bg-zinc-900">
        <div className="mb-2 flex items-center justify-between">
          <span className="font-code text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
            Confirmed Action · Send HR Alert
          </span>
          {done && (
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
              ✓ Sent
            </span>
          )}
        </div>
        <div className="space-y-2">
          <input
            type="text"
            value={alertTitle}
            disabled={done || busy}
            onChange={(e) => setAlertTitle(e.target.value)}
            placeholder="Alert title"
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 focus:border-emerald-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
          />
          <textarea
            rows={3}
            value={alertMsg}
            disabled={done || busy}
            onChange={(e) => setAlertMsg(e.target.value)}
            placeholder="Alert message"
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-700 focus:border-emerald-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
          />
          <div className="grid grid-cols-3 gap-1.5">
            <select
              value={alertRecip}
              disabled={done || busy || isOpsTeamReminder}
              onChange={(e) => setAlertRecip(e.target.value as AdminAiSendHrAlertDraft["recipient"])}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
            >
              {!isOpsTeamReminder && <option value="all">All Approved</option>}
              {!isOpsTeamReminder && <option value="department">Department</option>}
              {draft.workerIds && draft.workerIds.length > 0 && (
                <option value="individual">Selected ({draft.workerIds.length})</option>
              )}
            </select>
            {alertRecip === "department" ? (
              <select
                value={alertDept}
                disabled={done || busy}
                onChange={(e) => setAlertDept(e.target.value)}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                {TASK_DEPARTMENTS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            ) : (
              <div className="flex items-center rounded-lg border border-zinc-200 bg-zinc-100 px-2 py-1 text-[10px] text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/50">
                Push + Bell
              </div>
            )}
            <select
              value={alertPrio}
              disabled={done || busy}
              onChange={(e) => setAlertPrio(e.target.value as AdminAiSendHrAlertDraft["priority"])}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
            >
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </div>
          {!done && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleConfirmSendAlert()}
              className="w-full rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {busy ? "Sending…" : "Confirm & Send Alert"}
            </button>
          )}
        </div>
      </div>
    );
  }

  const isClientReply = draft.type === "client_reply_draft";
  const noticeDraft = draft.type === "hr_notice_draft" ? draft : null;
  const replyDraft = draft.type === "client_reply_draft" ? (draft as AdminAiClientReplyDraft) : null;

  return (
    <div
      dir={isRtl(replyBody) ? "rtl" : "ltr"}
      className="mt-3 rounded-xl border border-zinc-200 bg-white p-3 text-xs shadow-xs dark:border-zinc-700 dark:bg-zinc-900"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-code text-[10px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400">
          {isClientReply ? "Draft · Client Reply" : "Draft · HR Policy Notice"}
        </span>
        {noticeDraft?.policyClause && (
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-code text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
            {noticeDraft.policyClause}
          </span>
        )}
      </div>
      <div className="space-y-2">
        <input
          type="text"
          value={replySubject}
          onChange={(e) => setReplySubject(e.target.value)}
          className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
        />
        <textarea
          rows={4}
          value={replyBody}
          onChange={(e) => setReplyBody(e.target.value)}
          className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs leading-relaxed text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
        />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() =>
              void handleCopy(
                replyDraft ? `Subject: ${replySubject}\n\n${replyBody}` : `${replySubject}\n\n${replyBody}`,
              )
            }
            className="flex-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-200 cursor-pointer"
          >
            Copy Draft
          </button>
          {noticeDraft && (
            <button
              type="button"
              onClick={() =>
                onPromoteNoticeToAlert({
                  ...noticeDraft,
                  title: replySubject,
                  body: replyBody,
                })
              }
              className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 cursor-pointer"
            >
              Promote to HR Alert
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AdminAiDrawer({ open, onClose, onNavigate, role, pathname }: Props) {
  const roleMeta = getAdminRoleMeta(role);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<AdminAiStatusResponse | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [scopedProjects, setScopedProjects] = useState<AiScopedProjectOption[]>([]);
  const [scopedAccounts, setScopedAccounts] = useState<AiScopedAccountOption[]>([]);
  const [approvedWorkers, setApprovedWorkers] = useState<AiWorkerOption[]>([]);
  const [executingAllMsgId, setExecutingAllMsgId] = useState<string | null>(null);

  // Saved multi-session archive, per-chat isolated memory & Problem review state
  const [activeSessionId, setActiveSessionId] = useState<string>(() => createNewSessionId("adm"));
  const [activeSessionCreatedAt, setActiveSessionCreatedAt] = useState<number>(() => Date.now());
  const [savedSessions, setSavedSessions] = useState<SavedAiChatSession[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<"all" | "flagged">("all");
  const [historyScope, setHistoryScope] = useState<"mine" | "workers" | "all">("mine");
  const [historySearch, setHistorySearch] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [openToolsMsgIds, setOpenToolsMsgIds] = useState<Record<string, boolean>>({});
  const [openFeedbackMsgIds, setOpenFeedbackMsgIds] = useState<Record<string, boolean>>({});
  const [feedbackDraftNotes, setFeedbackDraftNotes] = useState<Record<string, string>>({});
  const [loadedSessionMemory, setLoadedSessionMemory] = useState<ChatSessionMemory | null>(null);
  const [sessionPinnedNotes, setSessionPinnedNotes] = useState<string[]>([]);
  const [memoryOffset, setMemoryOffset] = useState(0);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryNoteInput, setMemoryNoteInput] = useState("");
  const [inspectingForeignSession, setInspectingForeignSession] = useState<SavedAiChatSession | null>(null);
  const lastCloudSyncedSigRef = useRef<string>("");

  // Voice Assistant state (Egyptian Arabic مصري default + Server AI Voice [Whisper + Gemini] + Neural TTS)
  const [dialect, setDialect] = useState<AdminAiDialect>("ar-EG");
  const [useWhisperMode, setUseWhisperMode] = useState(true);
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [recordingSec, setRecordingSec] = useState(0);
  const [micVolume, setMicVolume] = useState(0);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const voiceMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!voiceMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (voiceMenuRef.current && !voiceMenuRef.current.contains(e.target as Node)) {
        setVoiceMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [voiceMenuOpen]);
  const recognitionRef = useRef<BrowserSpeechRecognitionInstance | null>(null);
  const recorderRef = useRef<ActiveAudioRecorder | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const handsFreeTimerRef = useRef<number | null>(null);
  const loadedStorageKeyRef = useRef<string | null>(null);
  const handsFreeRef = useRef(false);
  const openRef = useRef(open);
  const startListeningRef = useRef<() => void>(() => {});

  useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const quickPrompts = useMemo(() => quickPromptsFor(role, pathname), [role, pathname]);

  const activeSessionMemory = useMemo<ChatSessionMemory | null>(() => {
    if (inspectingForeignSession) {
      if (inspectingForeignSession.memory) return inspectingForeignSession.memory;
      if (inspectingForeignSession.messages.length > 0) {
        return extractChatSessionMemory(inspectingForeignSession.messages);
      }
      return null;
    }
    const baseMemory: ChatSessionMemory = {
      summary: loadedSessionMemory?.summary || "",
      facts: loadedSessionMemory?.facts ?? [],
      pinnedNotes: sessionPinnedNotes,
      activeTopics: loadedSessionMemory?.activeTopics ?? [],
      activeDateRange: loadedSessionMemory?.activeDateRange ?? null,
      updatedAt: loadedSessionMemory?.updatedAt ?? activeSessionCreatedAt,
    };
    const slice = messages.slice(memoryOffset);
    if (slice.length === 0) {
      return sessionPinnedNotes.length > 0 || loadedSessionMemory ? baseMemory : null;
    }
    return extractChatSessionMemory(slice, baseMemory);
  }, [
    inspectingForeignSession,
    loadedSessionMemory,
    sessionPinnedNotes,
    activeSessionCreatedAt,
    messages,
    memoryOffset,
  ]);

  // Persistent Chat Memory (local multi-session archive + Supabase sync)
  useEffect(() => {
    if (!open) return;
    const uid = auth.currentUser?.uid;
    const key = getStorageKey(uid, role);
    if (!uid || !key || loadedStorageKeyRef.current === key) return;
    loadedStorageKeyRef.current = key;

    const localSessions = loadLocalAdminSessions(uid, role);
    setSavedSessions(localSessions);
    if (localSessions.length > 0 && messages.length === 0) {
      const latest = localSessions[0];
      const latestMsgs = (latest.messages as UiMessage[]).slice(-MAX_PERSISTED_TURNS);
      const lastM = latestMsgs[latestMsgs.length - 1];
      lastCloudSyncedSigRef.current = `${latest.id}|${latestMsgs.length}|${lastM?.id ?? ""}|${lastM?.feedback ?? ""}|${lastM?.feedbackNote ?? ""}|${buildSessionMemorySignature(latest.memory)}`;
      setActiveSessionId(latest.id);
      setActiveSessionCreatedAt(latest.createdAt || Date.now());
      setLoadedSessionMemory(latest.memory ?? null);
      setSessionPinnedNotes(latest.memory?.pinnedNotes ?? []);
      setMemoryOffset(0);
      setMessages(latestMsgs);
    }

    // Hydrate cloud archive asynchronously so sessions follow the admin across devices
    void (async () => {
      const cloud = await listAdminAiSessionsFromCloud(uid, { allTeam: false });
      if (cloud.length === 0) return;
      setSavedSessions((prev) => {
        const mergedMap = new Map<string, SavedAiChatSession>();
        for (const s of prev) mergedMap.set(s.id, s);
        for (const s of cloud) {
          const existing = mergedMap.get(s.id);
          if (!existing || s.updatedAt > existing.updatedAt) {
            mergedMap.set(s.id, s);
          }
        }
        return Array.from(mergedMap.values()).sort((a, b) => b.updatedAt - a.updatedAt);
      });
    })();
  }, [open, role, messages.length]);

  // Auto-save active OWN session locally + sync to Supabase ONLY when dirty (never overwrites inspected worker sessions!)
  useEffect(() => {
    if (inspectingForeignSession) return;
    const uid = auth.currentUser?.uid;
    const key = getStorageKey(uid, role);
    if (!uid || !key || loadedStorageKeyRef.current !== key) return;
    try {
      if (messages.length === 0) {
        localStorage.removeItem(key);
        return;
      }
      const trimmed = messages.slice(-MAX_PERSISTED_TURNS);
      localStorage.setItem(key, JSON.stringify(trimmed));

      const existingMemBase: ChatSessionMemory | null =
        loadedSessionMemory || sessionPinnedNotes.length > 0
          ? {
              summary: loadedSessionMemory?.summary || "",
              facts: loadedSessionMemory?.facts ?? [],
              pinnedNotes: sessionPinnedNotes,
              activeTopics: loadedSessionMemory?.activeTopics ?? [],
              activeDateRange: loadedSessionMemory?.activeDateRange ?? null,
              updatedAt: loadedSessionMemory?.updatedAt ?? activeSessionCreatedAt,
            }
          : null;

      const sessionObj = buildSavedSessionObject({
        id: activeSessionId,
        ownerUid: uid,
        ownerEmail: auth.currentUser?.email ?? undefined,
        ownerName: auth.currentUser?.displayName ?? undefined,
        role,
        createdAt: activeSessionCreatedAt,
        existingMemory: existingMemBase,
        memoryOverride: activeSessionMemory,
        messages: trimmed.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt ?? Date.now(),
          provider: m.provider,
          model: m.model,
          mode: m.mode,
          actions: m.actions,
          draft: m.draft,
          drafts: m.drafts,
          inputSource: m.inputSource,
          sttProvider: m.sttProvider,
          sttModel: m.sttModel,
          latencyMs: m.latencyMs,
          toolCalls: m.toolCalls,
          feedback: m.feedback,
          feedbackNote: m.feedbackNote,
        })),
      });
      const updatedArchive = upsertLocalAdminSession(uid, role, sessionObj);
      setSavedSessions((prev) => {
        const teamOnly = prev.filter((s) => s.ownerUid !== uid);
        const byId = new Map<string, SavedAiChatSession>();
        for (const s of updatedArchive) byId.set(s.id, s);
        for (const s of teamOnly) {
          if (!byId.has(s.id)) byId.set(s.id, s);
        }
        return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
      });

      const lastM = trimmed[trimmed.length - 1];
      const nextSig = `${activeSessionId}|${trimmed.length}|${lastM?.id ?? ""}|${lastM?.feedback ?? ""}|${lastM?.feedbackNote ?? ""}|${buildSessionMemorySignature(sessionObj.memory)}`;
      if (nextSig === lastCloudSyncedSigRef.current) {
        return;
      }

      const timer = window.setTimeout(() => {
        lastCloudSyncedSigRef.current = nextSig;
        void saveAdminAiSessionToCloud(sessionObj);
      }, 650);
      return () => window.clearTimeout(timer);
    } catch {
      /* ignore quota errors */
    }
  }, [
    inspectingForeignSession,
    messages,
    role,
    activeSessionId,
    activeSessionCreatedAt,
    loadedSessionMemory,
    sessionPinnedNotes,
    activeSessionMemory,
  ]);

  // Dynamic domain prompt hints (all project & approved team names + roles) for high-accuracy Gemini/Whisper STT
  const voiceHints = useMemo(() => {
    const names = [
      ...scopedProjects.map((p) => p.name),
      ...approvedWorkers.map((w) =>
        w.role && w.role !== "member" ? `${w.name} (${w.role})` : w.name,
      ),
    ]
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    return Array.from(new Set(names)).join("، ").slice(0, 1_450);
  }, [scopedProjects, approvedWorkers]);

  const stopMicCaptureOnly = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        /* ignore */
      }
      recognitionRef.current = null;
    }
    if (recorderRef.current) {
      try {
        recorderRef.current.cancel();
      } catch {
        /* ignore */
      }
      recorderRef.current = null;
    }
    setListening(false);
    setInterimTranscript("");
    setRecordingSec(0);
    setMicVolume(0);
  }, []);

  // Stop voice & recording cleanly when drawer closes or unmounts
  const stopAllVoiceActivity = useCallback(() => {
    if (handsFreeTimerRef.current !== null) {
      window.clearTimeout(handsFreeTimerRef.current);
      handsFreeTimerRef.current = null;
    }
    if (ttsAbortRef.current) {
      try {
        ttsAbortRef.current.abort();
      } catch {
        /* ignore */
      }
      ttsAbortRef.current = null;
    }
    stopSpeaking();
    setSpeakingMsgId(null);
    stopMicCaptureOnly();
  }, [stopMicCaptureOnly]);

  useEffect(() => {
    if (!open) {
      stopAllVoiceActivity();
    }
    return () => {
      if (handsFreeTimerRef.current !== null) {
        window.clearTimeout(handsFreeTimerRef.current);
        handsFreeTimerRef.current = null;
      }
      if (ttsAbortRef.current) {
        try {
          ttsAbortRef.current.abort();
        } catch {
          /* ignore */
        }
        ttsAbortRef.current = null;
      }
      stopSpeaking();
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          /* ignore */
        }
        recognitionRef.current = null;
      }
      if (recorderRef.current) {
        try {
          recorderRef.current.cancel();
        } catch {
          /* ignore */
        }
        recorderRef.current = null;
      }
    };
  }, [open, stopAllVoiceActivity]);

  // Live recording timer while listening
  useEffect(() => {
    if (!listening) {
      setRecordingSec(0);
      return;
    }
    const id = window.setInterval(() => setRecordingSec((s) => s + 1), 1_000);
    return () => window.clearInterval(id);
  }, [listening]);

  // Load strictly role-scoped projects, workspace accounts & approved workers for action cards + STT hints
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const currentEmail = (auth.currentUser?.email || "").trim().toLowerCase();
        const isSuper = role === "super_admin";
        const canOps = role === "super_admin" || role === "ops_admin";
        const [projSnap, accSnap, workersSnap] = await Promise.all([
          canOps ? getDocs(collection(db, "projects")).catch(() => null) : Promise.resolve(null),
          canOps
            ? isSuper
              ? getDocs(collection(db, WORKSPACE_ACCOUNTS_COLLECTION)).catch(() => null)
              : currentEmail
                ? getDocs(
                    query(
                      collection(db, WORKSPACE_ACCOUNTS_COLLECTION),
                      where("ownerEmail", "==", currentEmail),
                    ),
                  ).catch(() => null)
                : Promise.resolve(null)
            : Promise.resolve(null),
          getDocs(collection(db, "workers")).catch(() => null),
        ]);
        if (cancelled) return;

        const accList: AiScopedAccountOption[] = [];
        const ownedAccIdSet = new Set<string>();
        accSnap?.forEach((d) => {
          const data = d.data();
          const owner = String(data.ownerEmail || "").trim().toLowerCase();
          if (!isSuper && owner !== currentEmail) return;
          ownedAccIdSet.add(d.id);
          accList.push({
            id: d.id,
            name: String(data.name || "Account"),
            ownerEmail: owner || null,
          });
        });
        accList.sort((a, b) => a.name.localeCompare(b.name));
        setScopedAccounts(accList);

        const projList: AiScopedProjectOption[] = [];
        projSnap?.forEach((d) => {
          const data = d.data();
          const owner = String(data.accountManagerEmail || "").trim().toLowerCase();
          const accId = typeof data.accountId === "string" ? data.accountId : null;
          if (!isSuper && owner !== currentEmail && !(accId && ownedAccIdSet.has(accId))) return;
          projList.push({
            id: d.id,
            name: String(data.name || "Untitled"),
            accountId: accId,
            accountManagerEmail: owner || null,
          });
        });
        projList.sort((a, b) => a.name.localeCompare(b.name));
        setScopedProjects(projList);

        const workerList: AiWorkerOption[] = [];
        workersSnap?.forEach((d) => {
          const data = d.data();
          if (data.status && data.status !== "approved") return;
          const fullName = `${String(data.firstName || "").trim()} ${String(data.lastName || "").trim()}`.trim();
          workerList.push({
            id: d.id,
            name: fullName || String(data.name || data.email || d.id),
            department: String(data.department || "general"),
            role: String(data.role || data.jobTitle || data.position || "member"),
          });
        });
        workerList.sort((a, b) => a.name.localeCompare(b.name));
        setApprovedWorkers(workerList);
      } catch {
        /* ignore non-fatal picker load */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, role]);

  // Fetch live provider status when drawer opens
  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 60);
    let cancelled = false;
    (async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) return;
        const res = await fetch("/api/ai/admin", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return;
        const data = (await res.json()) as AdminAiStatusResponse;
        if (!cancelled && data.ok) setStatus(data);
      } catch {
        /* ignore non-fatal status check */
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(focusTimer);
    };
  }, [open, role]);

  // Escape key closes drawer (with immediate voice barge-in cancel)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        stopAllVoiceActivity();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, stopAllVoiceActivity]);

  // Keep transcript scrolled to newest message
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, sending]);

  const speakAssistantMessage = async (msgId: string, text: string, rearmAfter = false) => {
    if (handsFreeTimerRef.current !== null) {
      window.clearTimeout(handsFreeTimerRef.current);
      handsFreeTimerRef.current = null;
    }
    if (ttsAbortRef.current) {
      try {
        ttsAbortRef.current.abort();
      } catch {
        /* ignore */
      }
      ttsAbortRef.current = null;
    }
    if (speakingMsgId === msgId) {
      stopSpeaking();
      setSpeakingMsgId(null);
      return;
    }
    // Echo prevention: ensure mic is strictly off while AI speaks aloud
    stopMicCaptureOnly();
    unlockAudioPlayback();
    const ac = new AbortController();
    ttsAbortRef.current = ac;
    setSpeakingMsgId(msgId);

    const token = await auth.currentUser?.getIdToken().catch(() => null);
    if (ac.signal.aborted) {
      setSpeakingMsgId((cur) => (cur === msgId ? null : cur));
      return;
    }
    void speakTextWithNeuralTts({
      text,
      dialect,
      authToken: token,
      endpoint: "/api/ai/admin/tts",
      signal: ac.signal,
      onStart: () => {
        if (!ac.signal.aborted) setSpeakingMsgId(msgId);
      },
      onEnd: () => {
        if (ttsAbortRef.current === ac) ttsAbortRef.current = null;
        setSpeakingMsgId((cur) => (cur === msgId ? null : cur));
        if (rearmAfter && handsFreeRef.current && openRef.current && !ac.signal.aborted) {
          handsFreeTimerRef.current = window.setTimeout(() => {
            handsFreeTimerRef.current = null;
            if (
              handsFreeRef.current &&
              openRef.current &&
              !ac.signal.aborted &&
              !recorderRef.current &&
              !recognitionRef.current
            ) {
              startListeningRef.current();
            }
          }, 350);
        }
      },
      onError: () => {
        if (ttsAbortRef.current === ac) ttsAbortRef.current = null;
        setSpeakingMsgId((cur) => (cur === msgId ? null : cur));
      },
    });
  };

  const sendMessage = async (
    textOverride?: string,
    fromVoice = false,
    voiceMeta?: { sttProvider?: string; sttModel?: string },
  ) => {
    const trimmed = (textOverride ?? input).trim();
    if (!trimmed || sending) return;

    if (handsFreeTimerRef.current !== null) {
      window.clearTimeout(handsFreeTimerRef.current);
      handsFreeTimerRef.current = null;
    }
    if (ttsAbortRef.current) {
      try {
        ttsAbortRef.current.abort();
      } catch {
        /* ignore */
      }
      ttsAbortRef.current = null;
    }
    if (fromVoice || autoSpeak || handsFree) {
      unlockAudioPlayback();
    }
    stopSpeaking();
    setSpeakingMsgId(null);

    const nowTs = Date.now();
    const userMsg: UiMessage = {
      id: `u-${nowTs}`,
      role: "user",
      content: trimmed,
      createdAt: nowTs,
      inputSource: fromVoice ? "voice" : "text",
      ...(voiceMeta?.sttProvider ? { sttProvider: voiceMeta.sttProvider } : {}),
      ...(voiceMeta?.sttModel ? { sttModel: voiceMeta.sttModel } : {}),
    };
    const history: AdminAiHistoryTurn[] = messages.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg]);
    if (!textOverride) setInput("");
    setSending(true);

    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        toast.error("Sign in again to use MFT Super AI");
        setSending(false);
        return;
      }

      if (inspectingForeignSession) return;
      const res = await fetch("/api/ai/admin", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          message: trimmed,
          history,
          pathname,
          dialect,
          voiceMode: fromVoice || handsFree,
          sessionId: activeSessionId,
          ...(activeSessionMemory ? { sessionMemory: activeSessionMemory } : {}),
        }),
      });

      const data = (await res.json()) as AdminAiChatResponse | { ok: false; error?: string };
      if (!res.ok || !data.ok) {
        const errMsg = !data.ok && data.error ? data.error : `AI request failed (${res.status})`;
        setMessages((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: "assistant",
            content: `⚠️ ${errMsg}`,
            createdAt: Date.now(),
            mode: "local",
            provider: "error",
          },
        ]);
        return;
      }

      const responseDrafts =
        Array.isArray(data.drafts) && data.drafts.length > 0
          ? data.drafts
          : data.draft
            ? [data.draft]
            : [];

      const assistantId = `a-${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        {
          id: assistantId,
          role: "assistant",
          content: data.reply,
          createdAt: Date.now(),
          provider: data.provider,
          model: data.model,
          mode: data.mode,
          actions: data.actions,
          draft: responseDrafts[0] ?? null,
          drafts: responseDrafts,
          createdByIndex: {},
          actionDoneByKey: {},
          setupHint: data.setupHint,
          ...(data.diagnostics ? { latencyMs: data.diagnostics.latencyMs, toolCalls: data.diagnostics.toolCalls } : {}),
        },
      ]);

      if ((autoSpeak || handsFree || fromVoice) && data.reply) {
        void speakAssistantMessage(assistantId, data.reply, handsFree);
      }
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "assistant",
          content: `⚠️ Network error: ${err instanceof Error ? err.message : "Unable to reach AI endpoint."}`,
          mode: "local",
          provider: "error",
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  const transcribeAndSendBlob = async (blob: Blob, mimeType: string) => {
    setTranscribing(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        toast.error("Sign in again to use voice transcription");
        return;
      }
      const ext = mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
      const form = new FormData();
      form.append("audio", blob, `voice.${ext}`);
      form.append("dialect", dialect);
      if (voiceHints) {
        form.append("hints", voiceHints);
      }

      const res = await fetch("/api/ai/admin/transcribe", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data = (await res.json()) as {
        ok: boolean;
        text?: string;
        emptySpeech?: boolean;
        provider?: string;
        model?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        toast.error("Voice transcription failed", {
          description: data.error || "Please try speaking clearly or switch mic mode.",
        });
        return;
      }
      const transcript = (data.text || "").trim();
      if (data.emptySpeech || !transcript) {
        toast.info(
          dialect === "ar-EG"
            ? "مسمعتش صوت واضح"
            : dialect === "ar-SA"
              ? "لم يُسمع صوت واضح"
              : "No clear speech detected",
          {
            description:
              dialect === "ar-EG"
                ? "قرّب من المايك واتكلم تاني بوضوح."
                : "Try speaking closer to the microphone.",
          },
        );
        return;
      }
      setInput(transcript);
      void sendMessage(transcript, true, {
        sttProvider: data.provider,
        sttModel: data.model,
      });
    } catch (err) {
      toast.error("Voice upload failed", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setTranscribing(false);
    }
  };

  const handleRecordedAudio = async (audio: RecordedAudioPayload | null) => {
    if (!audio || audio.blob.size === 0) return;
    if (!audio.hadSpeech) {
      toast.info(
        dialect === "ar-EG"
          ? "مسمعتش صوت — المايك كان هادي"
          : dialect === "ar-SA"
            ? "لم يتم التقاط صوت واضح"
            : "No speech detected",
        {
          description:
            dialect === "ar-EG"
              ? "قرّب من المايك واتكلم بوضوح."
              : "Speak closer to the microphone and try again.",
        },
      );
      return;
    }
    await transcribeAndSendBlob(audio.blob, audio.mimeType);
  };

  const stopListening = async () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        /* ignore */
      }
      recognitionRef.current = null;
      setListening(false);
      setMicVolume(0);
      return;
    }
    if (recorderRef.current) {
      const rec = recorderRef.current;
      recorderRef.current = null;
      setListening(false);
      setMicVolume(0);
      const audio = await rec.stop();
      await handleRecordedAudio(audio);
    }
  };

  const startListening = async () => {
    if (sending || transcribing) return;
    if (handsFreeTimerRef.current !== null) {
      window.clearTimeout(handsFreeTimerRef.current);
      handsFreeTimerRef.current = null;
    }
    if (ttsAbortRef.current) {
      try {
        ttsAbortRef.current.abort();
      } catch {
        /* ignore */
      }
      ttsAbortRef.current = null;
    }
    unlockAudioPlayback();
    stopSpeaking();
    setSpeakingMsgId(null);

    if (listening) {
      await stopListening();
      return;
    }

    const canLiveSpeech = isBrowserSpeechRecognitionSupported();
    const shouldUseWhisper = useWhisperMode || !canLiveSpeech;

    if (!shouldUseWhisper && canLiveSpeech) {
      setListening(true);
      setInterimTranscript("");
      const inst = startBrowserSpeechRecognition({
        dialect,
        onInterim: (txt) => {
          setInterimTranscript(txt);
          setInput(txt);
        },
        onFinal: (finalTxt) => {
          setInterimTranscript("");
          setInput(finalTxt);
          void sendMessage(finalTxt, true, { sttProvider: "browser", sttModel: "webspeech" });
        },
        onError: (code) => {
          setListening(false);
          setInterimTranscript("");
          recognitionRef.current = null;
          if (code === "not-allowed" || code === "service-not-allowed") {
            toast.error("Microphone permission denied");
          } else if (code !== "aborted" && code !== "no-speech") {
            toast.info("Switching to AI Voice (Whisper + Gemini)…");
            setUseWhisperMode(true);
          }
        },
        onEnd: () => {
          setListening(false);
          setInterimTranscript("");
          recognitionRef.current = null;
        },
      });
      if (inst) {
        recognitionRef.current = inst;
        return;
      }
    }

    // Primary AI Voice: MediaRecorder + WebAudio RMS VAD -> Groq Whisper large-v3 / Gemini 3.5 Transcribe
    if (!isMediaRecorderSupported()) {
      toast.warning("Voice recording is not supported in this browser");
      return;
    }
    try {
      const rec = await startAudioRecording({
        maxDurationMs: 45_000,
        silenceTimeoutMs: 1_800,
        enableVad: true,
        onVolumeLevel: (lvl) => setMicVolume(lvl),
        onAutoStop: (audio) => {
          recorderRef.current = null;
          setListening(false);
          setMicVolume(0);
          setInterimTranscript("");
          void handleRecordedAudio(audio);
        },
      });
      recorderRef.current = rec;
      setListening(true);
      setInterimTranscript(
        dialect === "ar-EG"
          ? "سامعك… اتكلم بالمصري (هيبعت تلقائي بعد ما تخلص)"
          : dialect === "ar-SA"
            ? "جارٍ الاستماع… سيتم الإرسال تلقائياً بعد التوقف"
            : "Listening… auto-sends after you finish speaking",
      );
    } catch (err) {
      setListening(false);
      setMicVolume(0);
      toast.error("Could not access microphone", {
        description: err instanceof Error ? err.message : undefined,
      });
    }
  };

  startListeningRef.current = () => {
    void startListening();
  };

  const handleStartNewChat = () => {
    stopAllVoiceActivity();
    lastCloudSyncedSigRef.current = "";
    setInspectingForeignSession(null);
    setLoadedSessionMemory(null);
    setSessionPinnedNotes([]);
    setMemoryOffset(0);
    setMemoryNoteInput("");
    setMemoryOpen(false);
    setMessages([]);
    setActiveSessionId(createNewSessionId("adm"));
    setActiveSessionCreatedAt(Date.now());
    setOpenToolsMsgIds({});
    setOpenFeedbackMsgIds({});
    setShowHistory(false);
    setShowSetup(false);
    const key = getStorageKey(auth.currentUser?.uid, role);
    if (key) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    }
  };

  const handleLoadSavedSession = (session: SavedAiChatSession) => {
    stopAllVoiceActivity();
    const uid = auth.currentUser?.uid ?? "";
    const isForeign = Boolean(session.ownerUid && uid && session.ownerUid !== uid);
    const sliced = (session.messages as UiMessage[]).slice(-MAX_PERSISTED_TURNS);
    const lastM = sliced[sliced.length - 1];
    lastCloudSyncedSigRef.current = `${session.id}|${sliced.length}|${lastM?.id ?? ""}|${lastM?.feedback ?? ""}|${lastM?.feedbackNote ?? ""}|${buildSessionMemorySignature(session.memory)}`;

    setInspectingForeignSession(isForeign ? session : null);
    setActiveSessionId(session.id);
    setActiveSessionCreatedAt(session.createdAt || Date.now());
    setLoadedSessionMemory(session.memory ?? null);
    setSessionPinnedNotes(session.memory?.pinnedNotes ?? []);
    setMemoryOffset(0);
    setMemoryOpen(isForeign);
    setMessages(sliced);
    setShowHistory(false);
    setShowSetup(false);
  };

  const handleAddMemoryNote = () => {
    const clean = memoryNoteInput.replace(/\s+/g, " ").trim().slice(0, 180);
    if (!clean || inspectingForeignSession) return;
    setSessionPinnedNotes((prev) => {
      const exists = prev.some((n) => n.toLowerCase() === clean.toLowerCase());
      if (exists) return prev;
      return [clean, ...prev].slice(0, 8);
    });
    setMemoryNoteInput("");
    toast.success("Pinned to this chat's memory");
  };

  const handleRemovePinnedMemoryNote = (idx: number) => {
    if (inspectingForeignSession) return;
    setSessionPinnedNotes((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleClearSessionMemory = () => {
    if (inspectingForeignSession) return;
    setLoadedSessionMemory(null);
    setSessionPinnedNotes([]);
    setMemoryOffset(messages.length);
    toast.success("Memory cleared for this chat");
  };

  const handleRefreshHistory = async (nextScope: "mine" | "workers" | "all" = historyScope) => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    setHistoryLoading(true);
    try {
      const localList = loadLocalAdminSessions(uid, role);
      const isSuper = role === "super_admin";
      const cloudList = await listAdminAiSessionsFromCloud(uid, {
        allTeam: isSuper && nextScope !== "mine",
        appFilter: isSuper && nextScope === "workers" ? "worker" : "all",
      });
      const mergedMap = new Map<string, SavedAiChatSession>();
      if (nextScope !== "workers") {
        for (const s of localList) mergedMap.set(s.id, s);
      }
      for (const s of cloudList) {
        const existing = mergedMap.get(s.id);
        if (!existing || s.updatedAt > existing.updatedAt) {
          mergedMap.set(s.id, s);
        }
      }
      setSavedSessions(Array.from(mergedMap.values()).sort((a, b) => b.updatedAt - a.updatedAt));
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleDeleteSavedSession = async (sessionId: string) => {
    const uid = auth.currentUser?.uid;
    if (uid) {
      removeLocalAdminSession(uid, role, sessionId);
    }
    setSavedSessions((prev) => prev.filter((s) => s.id !== sessionId));
    await deleteAdminAiSessionFromCloud(sessionId);
    if (sessionId === activeSessionId) {
      handleStartNewChat();
    }
  };

  const handleSetMessageFeedback = (
    msgId: string,
    vote: "up" | "down",
    note?: string,
  ) => {
    setMessages((prev) =>
      prev.map((x) => {
        if (x.id !== msgId) return x;
        const cleanNote = note !== undefined ? note.trim().slice(0, 300) : x.feedbackNote;
        return {
          ...x,
          feedback: vote,
          ...(cleanNote ? { feedbackNote: cleanNote } : { feedbackNote: undefined }),
        };
      }),
    );
    if (vote === "down" && note === undefined) {
      setOpenFeedbackMsgIds((prev) => ({ ...prev, [msgId]: true }));
    } else if (note !== undefined) {
      setOpenFeedbackMsgIds((prev) => ({ ...prev, [msgId]: false }));
      toast.success("Issue note saved to chat history for review");
    }
  };

  const handleExecuteAllActions = async (msgId: string, actionDrafts: ExecutableAgentDraft[]) => {
    setExecutingAllMsgId(msgId);
    let okCount = 0;
    try {
      for (let i = 0; i < actionDrafts.length; i++) {
        const d = actionDrafts[i];
        const key = `${d.type}-${i}`;
        const existingMsg = messages.find((x) => x.id === msgId);
        if (existingMsg?.actionDoneByKey?.[key]) continue;
        try {
          await executeAgentActionDraft({
            draft: d,
            role,
            scopedProjects,
            scopedAccounts,
            approvedWorkers,
          });
          okCount += 1;
          setMessages((prev) =>
            prev.map((x) =>
              x.id === msgId
                ? { ...x, actionDoneByKey: { ...(x.actionDoneByKey ?? {}), [key]: true } }
                : x,
            ),
          );
        } catch (err) {
          toast.error(`Step ${i + 1} failed`, {
            description: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (okCount > 0) {
        toast.success(`Executed ${okCount} action${okCount === 1 ? "" : "s"}`);
      }
    } finally {
      setExecutingAllMsgId(null);
    }
  };

  if (!open) return null;

  const promoteNoticeToAlert = (msgId: string, notice: AdminAiHrNoticeDraft) => {
    const promoted: AdminAiSendHrAlertDraft = {
      type: "send_hr_alert",
      title: notice.title,
      message: notice.body,
      alertType: "system_announcement",
      priority: "high",
      recipient: "all",
    };
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? {
              ...m,
              draft: promoted,
              drafts: [promoted],
              draftDone: false,
            }
          : m,
      ),
    );
  };

  const activeProviderLabel = status
    ? status.activeProvider === "local"
      ? "Local Engine"
      : `${status.activeProvider.toUpperCase()} Live`
    : "Connecting…";

  const providersList: AdminAiProviderInfo[] = status?.providers ?? [];

  return (
    <div className="mft-no-print fixed inset-0 z-[90] flex justify-end">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-zinc-950/45 backdrop-blur-[2px] transition-opacity"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-over Studio Panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="mft-super-ai-title"
        className="relative z-10 flex h-full w-full max-w-[480px] flex-col border-l border-zinc-200/90 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#0c0c0f]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 bg-zinc-950 px-4 py-3.5 text-white dark:border-zinc-800">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-red-500 to-rose-700 shadow-lg shadow-red-600/30">
              <svg className="h-4.5 w-4.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z"
                />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 id="mft-super-ai-title" className="truncate text-sm font-bold tracking-tight">
                  MFT Super AI
                </h2>
                <span className="rounded-full border border-white/15 bg-white/10 px-2 py-0.5 font-code text-[9px] font-semibold uppercase tracking-wider text-zinc-200">
                  {roleMeta.label.split("·")[0].trim()}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowSetup((s) => !s)}
                className="mt-0.5 inline-flex items-center gap-1.5 font-code text-[10px] text-zinc-400 hover:text-white cursor-pointer"
                title="View free AI API setup & provider chain"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    status?.activeProvider && status.activeProvider !== "local"
                      ? "bg-emerald-400"
                      : "bg-amber-400"
                  }`}
                />
                <span>{activeProviderLabel}</span>
                <span className="underline decoration-zinc-600 underline-offset-2">
                  {showSetup ? "Hide setup" : "Free API keys"}
                </span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const next = !showHistory;
                setShowHistory(next);
                setShowSetup(false);
                if (next) void handleRefreshHistory(historyScope);
              }}
              className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                showHistory
                  ? "bg-white/20 text-white"
                  : "text-zinc-300 hover:bg-white/10 hover:text-white"
              }`}
              title="Browse saved chat sessions & flagged issues"
            >
              🕘 History{savedSessions.length > 0 ? ` (${savedSessions.length})` : ""}
            </button>
            <button
              type="button"
              onClick={handleStartNewChat}
              className="rounded-lg bg-red-600/90 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-500 cursor-pointer"
              title="Start a brand-new isolated chat with fresh memory"
            >
              + New Chat
            </button>
            <button
              type="button"
              onClick={() => {
                stopAllVoiceActivity();
                onClose();
              }}
              aria-label="Close MFT Super AI"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Free API Key Setup Popover */}
        {showSetup && (
          <div className="border-b border-zinc-200 bg-zinc-50 px-4 py-3 text-xs dark:border-zinc-800 dark:bg-zinc-900/90">
            <div className="flex items-center justify-between">
              <p className="font-semibold text-zinc-900 dark:text-white">
                Connect a Free AI Key (Zero Credit Card · &lt;1 min)
              </p>
              <button
                type="button"
                onClick={() => setShowSetup(false)}
                className="text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
              >
                Close
              </button>
            </div>
            <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">
              Add any one key to <code className="font-code">.env.local</code> / Vercel Environment Variables.
              MFT Super AI automatically fails over across configured providers and falls back to the local studio engine if none are set.
            </p>
            <div className="mt-2.5 space-y-1.5">
              {providersList.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-white px-2.5 py-1.5 dark:border-zinc-800 dark:bg-zinc-950"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-zinc-800 dark:text-zinc-200">{p.label}</span>
                    <span className="ml-1.5 font-code text-[10px] text-zinc-400">{p.defaultModel}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {p.freeSignupUrl && (
                      <a
                        href={p.freeSignupUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-code text-[10px] font-semibold text-red-600 hover:underline"
                      >
                        Get key ↗
                      </a>
                    )}
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-code text-[9px] font-bold uppercase ${
                        p.configured
                          ? "bg-emerald-100 text-emerald-700"
                          : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                      }`}
                    >
                      {p.configured ? "Active" : "Unset"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Saved Chat History & Problem Review Panel */}
        {showHistory && (
          <div className="border-b border-zinc-200 bg-zinc-50 px-4 py-3 text-xs dark:border-zinc-800 dark:bg-zinc-900/95">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <p className="font-semibold text-zinc-900 dark:text-white">
                  Saved Chats ({savedSessions.length})
                </p>
                <button
                  type="button"
                  onClick={() => setHistoryFilter(historyFilter === "all" ? "flagged" : "all")}
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold cursor-pointer ${
                    historyFilter === "flagged"
                      ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                      : "bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {historyFilter === "flagged" ? "⚠ Flagged Only" : "Filter: All"}
                </button>
                {role === "super_admin" && (
                  <div className="inline-flex items-center rounded-md border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950">
                    {(
                      [
                        { id: "mine", label: "My Chats" },
                        { id: "workers", label: "Workers" },
                        { id: "all", label: "All Team" },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => {
                          setHistoryScope(tab.id);
                          void handleRefreshHistory(tab.id);
                        }}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition cursor-pointer ${
                          historyScope === tab.id
                            ? "bg-indigo-600 text-white"
                            : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {savedSessions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => exportSessionsDebugJson(savedSessions, "mft-admin-ai-review")}
                    className="rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                    title="Export all saved sessions, voice transcripts, tool calls & flagged issues as JSON"
                  >
                    ⬇ Export JSON
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowHistory(false)}
                  className="text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>

            <input
              type="text"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Search chats, voice notes, or issue notes…"
              className="mt-2 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-800 placeholder:text-zinc-400 focus:border-red-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
            />

            <div className="mt-2 max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
              {historyLoading ? (
                <p className="py-2 text-center text-[11px] text-zinc-500">Syncing saved sessions…</p>
              ) : (
                (() => {
                  const q = historySearch.trim().toLowerCase();
                  const filtered = savedSessions.filter((s) => {
                    if (historyScope === "mine" && s.ownerUid !== (auth.currentUser?.uid ?? "")) {
                      return false;
                    }
                    if (historyScope === "workers" && s.app !== "worker") {
                      return false;
                    }
                    if (historyFilter === "flagged" && (s.flaggedCount ?? 0) === 0) return false;
                    if (!q) return true;
                    const hay = [
                      s.title,
                      s.ownerName ?? "",
                      s.ownerEmail ?? "",
                      s.memorySummary ?? "",
                      ...(s.memory?.facts ?? []),
                      ...(s.memory?.pinnedNotes ?? []),
                      ...s.messages.map((m) => `${m.content} ${m.feedbackNote ?? ""}`),
                    ]
                      .join(" ")
                      .toLowerCase();
                    return hay.includes(q);
                  });

                  if (filtered.length === 0) {
                    return (
                      <p className="py-2 text-center text-[11px] text-zinc-500">
                        {historyFilter === "flagged"
                          ? "No flagged issues recorded yet."
                          : historyScope === "workers"
                            ? "No worker chats found yet."
                            : "No matching saved chats."}
                      </p>
                    );
                  }

                  return filtered.map((s) => {
                    const isCurrent = s.id === activeSessionId;
                    const memFactCount =
                      (s.memory?.facts?.length ?? 0) + (s.memory?.pinnedNotes?.length ?? 0);
                    const memSnippet = s.memorySummary || s.memory?.summary || "";
                    return (
                      <div
                        key={s.id}
                        className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors ${
                          isCurrent
                            ? "border-red-300 bg-red-50/70 dark:border-red-800 dark:bg-red-950/30"
                            : "border-zinc-200/80 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-950"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleLoadSavedSession(s)}
                          className="min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.2 font-code text-[9px] font-bold uppercase ${
                                s.app === "worker"
                                  ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300"
                                  : "bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300"
                              }`}
                            >
                              {s.app === "worker" ? "Worker" : "Admin"}
                            </span>
                            <span className="truncate font-semibold text-zinc-900 dark:text-zinc-100">
                              {s.title}
                            </span>
                            {memFactCount > 0 && (
                              <span className="shrink-0 rounded-full bg-violet-100 px-1.5 py-0.2 font-code text-[9px] font-semibold text-violet-800 dark:bg-violet-900/40 dark:text-violet-300">
                                🧠 {memFactCount}
                              </span>
                            )}
                            {(s.flaggedCount ?? 0) > 0 && (
                              <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-0.2 font-code text-[9px] font-bold text-amber-800">
                                ⚠ {s.flaggedCount}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 truncate text-[10px] text-zinc-500">
                            {new Date(s.updatedAt).toLocaleString()} · {s.messageCount} msgs
                            {s.ownerName
                              ? ` · ${s.ownerName}${s.ownerEmail ? ` (${s.ownerEmail})` : ""}`
                              : s.ownerEmail
                                ? ` · ${s.ownerEmail}`
                                : ""}
                          </p>
                          {memSnippet && (
                            <p className="mt-0.5 truncate text-[10px] text-violet-700 dark:text-violet-300">
                              🧠 {memSnippet}
                            </p>
                          )}
                        </button>
                        {(s.ownerUid === auth.currentUser?.uid || role === "super_admin") && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteSavedSession(s.id)}
                            title="Delete saved session"
                            className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-red-100 hover:text-red-700 cursor-pointer"
                          >
                            🗑
                          </button>
                        )}
                      </div>
                    );
                  });
                })()
              )}
            </div>
          </div>
        )}

        {/* Read-Only Audit Banner (when Super Admin inspects another user's or worker's chat) */}
        {inspectingForeignSession && (
          <div className="flex items-center justify-between gap-2 border-b border-amber-300/80 bg-amber-50 px-4 py-2 text-xs text-amber-950 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-100">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="rounded bg-amber-200 px-1.5 py-0.5 font-code text-[9px] font-bold uppercase text-amber-900 dark:bg-amber-800 dark:text-amber-100">
                  {inspectingForeignSession.app === "worker" ? "Worker Chat" : "Team Chat"}
                </span>
                <span className="truncate font-semibold">
                  {inspectingForeignSession.ownerName || inspectingForeignSession.ownerEmail || inspectingForeignSession.ownerUid}
                </span>
              </div>
              <p className="truncate text-[10px] opacity-80">
                Read-Only Audit Preview · View transcript & saved chat memory
              </p>
            </div>
            <button
              type="button"
              onClick={handleStartNewChat}
              className="shrink-0 rounded-lg bg-zinc-900 px-2.5 py-1 text-[10.5px] font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 cursor-pointer"
            >
              + New Chat
            </button>
          </div>
        )}

        {/* Per-Chat Isolated Memory Bar */}
        {!showHistory && (
          <div className="border-b border-zinc-200/80 bg-zinc-50/70 px-4 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900/50">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMemoryOpen((v) => !v)}
                className="flex min-w-0 items-center gap-1.5 text-left text-[11px] font-semibold text-zinc-700 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white cursor-pointer"
              >
                <span>🧠 Chat Memory</span>
                <span className="rounded-full bg-violet-100 px-1.5 py-0.2 font-code text-[9.5px] font-bold text-violet-800 dark:bg-violet-900/50 dark:text-violet-300">
                  {(activeSessionMemory?.facts.length ?? 0) +
                    (activeSessionMemory?.pinnedNotes?.length ?? 0)}
                </span>
                {activeSessionMemory?.activeDateRange && (
                  <span className="truncate rounded bg-sky-100 px-1.5 py-0.2 font-code text-[9px] font-semibold text-sky-800 dark:bg-sky-900/40 dark:text-sky-300">
                    {activeSessionMemory.activeDateRange.fromDate} → {activeSessionMemory.activeDateRange.toDate}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setMemoryOpen((v) => !v)}
                className="text-[10.5px] font-medium text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
              >
                {memoryOpen ? "Hide" : "Inspect"}
              </button>
            </div>
            {memoryOpen && (
              <div className="mt-2 space-y-2 border-t border-zinc-200/70 pt-2 dark:border-zinc-800">
                <p className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
                  {activeSessionMemory?.summary
                    ? activeSessionMemory.summary
                    : "Isolated memory for this chat only. Ask questions or pin a note below to keep it active throughout this chat."}
                </p>
                {activeSessionMemory?.pinnedNotes && activeSessionMemory.pinnedNotes.length > 0 && (
                  <div className="space-y-1">
                    <p className="font-code text-[9.5px] font-semibold uppercase tracking-wider text-violet-700 dark:text-violet-300">
                      Pinned Notes
                    </p>
                    {activeSessionMemory.pinnedNotes.map((note, idx) => (
                      <div
                        key={`pin-${idx}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-violet-200/80 bg-violet-50/70 px-2 py-1 text-[10.5px] text-violet-950 dark:border-violet-800/60 dark:bg-violet-950/30 dark:text-violet-200"
                      >
                        <span className="min-w-0 break-words">{note}</span>
                        {!inspectingForeignSession && (
                          <button
                            type="button"
                            onClick={() => handleRemovePinnedMemoryNote(idx)}
                            className="shrink-0 text-[11px] font-bold text-violet-500 hover:text-red-600 cursor-pointer"
                            title="Remove pinned note"
                          >
                            ×
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {activeSessionMemory?.facts && activeSessionMemory.facts.length > 0 && (
                  <div className="space-y-1">
                    <p className="font-code text-[9.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      Remembered Context
                    </p>
                    <ul className="max-h-24 space-y-1 overflow-y-auto pr-1 text-[10.5px] text-zinc-700 dark:text-zinc-300">
                      {activeSessionMemory.facts.map((fact, idx) => (
                        <li
                          key={`fact-${idx}`}
                          className="rounded border border-zinc-200/70 bg-white px-2 py-1 dark:border-zinc-800 dark:bg-zinc-950"
                        >
                          {fact}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!inspectingForeignSession && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={memoryNoteInput}
                      onChange={(e) => setMemoryNoteInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddMemoryNote();
                        }
                      }}
                      maxLength={180}
                      placeholder="Remember a preference or fact for this chat…"
                      className="flex-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[10.5px] text-zinc-800 placeholder:text-zinc-400 focus:border-violet-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                    />
                    <button
                      type="button"
                      disabled={!memoryNoteInput.trim()}
                      onClick={handleAddMemoryNote}
                      className="rounded-md bg-violet-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-violet-700 disabled:opacity-40 cursor-pointer"
                    >
                      Save
                    </button>
                    {activeSessionMemory && (
                      <button
                        type="button"
                        onClick={handleClearSessionMemory}
                        className="rounded-md border border-zinc-300 px-2 py-1 text-[10px] font-semibold text-zinc-600 hover:border-red-300 hover:text-red-600 dark:border-zinc-700 dark:text-zinc-300 cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Messages Feed */}
        <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {messages.length === 0 && (
            <div className="space-y-4 py-4">
              <div className="rounded-2xl border border-zinc-200/80 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
                <p className="text-sm font-bold text-zinc-900 dark:text-white">
                  Studio Executive Copilot
                </p>
                <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  Live role-scoped insights across your MFT workspace — supports both{" "}
                  <strong className="text-zinc-800 dark:text-zinc-200">English</strong> and{" "}
                  <strong className="text-zinc-800 dark:text-zinc-200">العربية</strong>. Every action draft
                  requires your explicit confirmation before saving.
                </p>
              </div>

              <div>
                <p className="mb-2 font-code text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Suggested Prompts
                </p>
                <div className="flex flex-wrap gap-2">
                  {quickPrompts.map((qp) => (
                    <button
                      key={qp.label}
                      type="button"
                      onClick={() => void sendMessage(qp.prompt)}
                      className="rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition-all hover:border-red-300 hover:bg-red-50/60 hover:text-red-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-red-700 dark:hover:text-red-400 cursor-pointer"
                    >
                      {qp.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {messages.map((m) => {
            const rtl = isRtl(m.content);
            if (m.role === "user") {
              return (
                <div key={m.id} className="flex justify-end">
                  <div
                    dir={rtl ? "rtl" : "ltr"}
                    className="max-w-[85%] rounded-2xl rounded-br-sm bg-zinc-950 px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-xs dark:bg-red-600"
                  >
                    <p>{m.content}</p>
                    {m.inputSource === "voice" && (
                      <p dir="ltr" className="mt-1 font-code text-[9.5px] text-zinc-300/90">
                        🎙 {m.sttProvider ? `${m.sttProvider}${m.sttModel ? ` · ${m.sttModel}` : ""}` : "voice"}
                      </p>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div key={m.id} className="flex justify-start">
                <div
                  dir={rtl ? "rtl" : "ltr"}
                  className="w-full max-w-[95%] rounded-2xl rounded-bl-sm border border-zinc-200/90 bg-zinc-50/90 px-3.5 py-3 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900/90 dark:text-zinc-200"
                >
                  <SafeMarkdown content={m.content} />

                  {/* 1-Click Safe Navigation Chips */}
                  {m.actions && m.actions.length > 0 && (
                    <div dir="ltr" className="mt-3 flex flex-wrap gap-1.5">
                      {m.actions
                        .map((act) => ({
                          ...act,
                          resolvedHref: resolveHrefForRole(act.href, role),
                        }))
                        .filter((act) => isPathAllowedForRole(act.resolvedHref.split("?")[0], role))
                        .map((act) => (
                          <button
                            key={`${m.id}-${act.resolvedHref}-${act.label}`}
                            type="button"
                            onClick={() => {
                              onNavigate(act.resolvedHref);
                              onClose();
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:border-red-600 cursor-pointer"
                          >
                            <span>{act.label}</span>
                            <span aria-hidden="true">→</span>
                          </button>
                        ))}
                    </div>
                  )}

                  {/* Confirmed Quick-Action Draft Cards, Interactive Live Reports & Multi-Step Plans */}
                  {(() => {
                    const allDrafts =
                      m.drafts && m.drafts.length > 0 ? m.drafts : m.draft ? [m.draft] : [];
                    if (allDrafts.length === 0) return null;
                    const taskDrafts = allDrafts.filter(
                      (d): d is AdminAiCreateTaskDraft => d.type === "create_task",
                    );
                    const reportDrafts = allDrafts.filter(
                      (d): d is AdminAiGenerateReportDraft => d.type === "generate_report",
                    );
                    const actionDrafts = allDrafts.filter(isExecutableAgentDraft);
                    const copyOrAlertDrafts = allDrafts.filter(
                      (
                        d,
                      ): d is
                        | AdminAiSendHrAlertDraft
                        | AdminAiClientReplyDraft
                        | AdminAiHrNoticeDraft =>
                        d.type === "send_hr_alert" ||
                        d.type === "client_reply_draft" ||
                        d.type === "hr_notice_draft",
                    );
                    const remainingActionCount = actionDrafts.filter(
                      (d, idx) => !m.actionDoneByKey?.[`${d.type}-${idx}`],
                    ).length;

                    return (
                      <>
                        {actionDrafts.length > 1 && remainingActionCount > 1 && (
                          <div dir="ltr" className="mt-3">
                            <button
                              type="button"
                              disabled={executingAllMsgId === m.id}
                              onClick={() => void handleExecuteAllActions(m.id, actionDrafts)}
                              className="w-full rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-red-700 disabled:opacity-50 cursor-pointer"
                            >
                              {executingAllMsgId === m.id
                                ? "Executing Plan…"
                                : `Execute All (${remainingActionCount}) Actions`}
                            </button>
                          </div>
                        )}
                        {actionDrafts.map((ad, adIdx) => {
                          const key = `${ad.type}-${adIdx}`;
                          return (
                            <AiActionCard
                              key={`${m.id}-${key}`}
                              draft={ad}
                              role={role}
                              scopedProjects={scopedProjects}
                              scopedAccounts={scopedAccounts}
                              approvedWorkers={approvedWorkers}
                              done={Boolean(m.actionDoneByKey?.[key])}
                              onMarkDone={() =>
                                setMessages((prev) =>
                                  prev.map((x) =>
                                    x.id === m.id
                                      ? {
                                          ...x,
                                          actionDoneByKey: {
                                            ...(x.actionDoneByKey ?? {}),
                                            [key]: true,
                                          },
                                        }
                                      : x,
                                  ),
                                )
                              }
                              onOpenHref={(href) => {
                                onNavigate(href);
                                onClose();
                              }}
                            />
                          );
                        })}
                        {taskDrafts.length > 0 && (
                          <TaskDraftBatchBlock
                            key={`${m.id}-tasks-${taskDrafts.length}`}
                            taskDrafts={taskDrafts}
                            role={role}
                            scopedProjects={scopedProjects}
                            scopedAccounts={scopedAccounts}
                            approvedWorkers={approvedWorkers}
                            createdByIndex={m.createdByIndex ?? {}}
                            onMarkCreated={(idx, info) =>
                              setMessages((prev) =>
                                prev.map((x) =>
                                  x.id === m.id
                                    ? {
                                        ...x,
                                        createdByIndex: {
                                          ...(x.createdByIndex ?? {}),
                                          [idx]: info,
                                        },
                                      }
                                    : x,
                                ),
                              )
                            }
                            onOpenHref={(href) => {
                              onNavigate(href);
                              onClose();
                            }}
                          />
                        )}
                        {reportDrafts.map((rd, rdIdx) => (
                          <AiReportCard
                            key={`${m.id}-report-${rd.reportType}-${rdIdx}`}
                            draft={rd}
                            role={role}
                          />
                        ))}
                        {copyOrAlertDrafts.map((od, odIdx) => (
                          <DraftCard
                            key={`${m.id}-${od.type}-${odIdx}`}
                            draft={od}
                            role={role}
                            done={m.draftDone}
                            onMarkDone={() =>
                              setMessages((prev) =>
                                prev.map((x) => (x.id === m.id ? { ...x, draftDone: true } : x)),
                              )
                            }
                            onPromoteNoticeToAlert={(notice) => promoteNoticeToAlert(m.id, notice)}
                          />
                        ))}
                      </>
                    );
                  })()}

                  {/* Footer badge + Tool Diagnostics + Thumbs Feedback + Speaker Button */}
                  <div dir="ltr" className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-400">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-code">
                        {m.mode === "llm" ? `${m.provider} · ${m.model}` : "Local Studio Engine"}
                        {typeof m.latencyMs === "number" ? ` · ${m.latencyMs}ms` : ""}
                      </span>
                      {m.toolCalls && m.toolCalls.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setOpenToolsMsgIds((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                          }
                          className="rounded bg-zinc-200/70 px-1.5 py-0.5 font-code text-[9.5px] font-semibold text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 cursor-pointer"
                          title="Inspect server tool calls & arguments"
                        >
                          🔍 Tools ({m.toolCalls.length})
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {m.provider !== "error" && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleSetMessageFeedback(m.id, "up")}
                            title="Helpful & accurate"
                            className={`rounded px-1 py-0.5 text-[11px] cursor-pointer ${
                              m.feedback === "up"
                                ? "bg-emerald-100 text-emerald-700"
                                : "text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-zinc-800"
                            }`}
                          >
                            👍
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSetMessageFeedback(m.id, "down")}
                            title="Flag wrong answer / STT error for review"
                            className={`rounded px-1 py-0.5 text-[11px] cursor-pointer ${
                              m.feedback === "down"
                                ? "bg-amber-100 text-amber-800"
                                : "text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-zinc-800"
                            }`}
                          >
                            👎
                          </button>
                          <button
                            type="button"
                            onClick={() => void speakAssistantMessage(m.id, m.content, false)}
                            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold transition-colors cursor-pointer ${
                              speakingMsgId === m.id
                                ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300"
                                : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800"
                            }`}
                            title={speakingMsgId === m.id ? "Stop speaking" : "Listen in neural voice"}
                          >
                            <span>{speakingMsgId === m.id ? "⏹ Stop" : "🔊 Listen"}</span>
                          </button>
                        </>
                      )}
                      {m.setupHint && (
                        <button
                          type="button"
                          onClick={() => setShowSetup(true)}
                          className="font-semibold text-red-600 hover:underline cursor-pointer"
                        >
                          + Connect free LLM key
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Tool Calls Inspector */}
                  {openToolsMsgIds[m.id] && m.toolCalls && m.toolCalls.length > 0 && (
                    <div
                      dir="ltr"
                      className="mt-2 space-y-1 rounded-lg border border-zinc-200 bg-white/90 p-2 font-code text-[10px] text-zinc-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300"
                    >
                      {m.toolCalls.map((tc, tIdx) => (
                        <div key={`${m.id}-tc-${tIdx}`} className="truncate">
                          <span className="font-bold text-indigo-600 dark:text-indigo-400">{tc.name}</span>
                          <span>({JSON.stringify(tc.args)})</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Flagged Issue Note Editor */}
                  {(openFeedbackMsgIds[m.id] || m.feedbackNote) && m.feedback === "down" && (
                    <div dir="ltr" className="mt-2 rounded-lg border border-amber-200 bg-amber-50/80 p-2 text-[11px] dark:border-amber-900/60 dark:bg-amber-950/30">
                      {openFeedbackMsgIds[m.id] ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={feedbackDraftNotes[m.id] ?? m.feedbackNote ?? ""}
                            onChange={(e) =>
                              setFeedbackDraftNotes((prev) => ({ ...prev, [m.id]: e.target.value }))
                            }
                            placeholder="What went wrong? (e.g. wrong date range, wrong worker, STT misheard)"
                            className="flex-1 rounded border border-amber-300 bg-white px-2 py-1 text-[11px] text-zinc-800 dark:border-amber-800 dark:bg-zinc-900 dark:text-zinc-100"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              handleSetMessageFeedback(
                                m.id,
                                "down",
                                feedbackDraftNotes[m.id] ?? m.feedbackNote ?? "",
                              )
                            }
                            className="rounded bg-amber-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-amber-700 cursor-pointer"
                          >
                            Save Note
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 text-amber-900 dark:text-amber-200">
                          <span>⚠ Note: {m.feedbackNote}</span>
                          <button
                            type="button"
                            onClick={() => {
                              setFeedbackDraftNotes((prev) => ({
                                ...prev,
                                [m.id]: m.feedbackNote ?? "",
                              }));
                              setOpenFeedbackMsgIds((prev) => ({ ...prev, [m.id]: true }));
                            }}
                            className="text-[10px] underline cursor-pointer"
                          >
                            Edit
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {sending && (
            <div className="flex justify-start">
              <div className="inline-flex items-center gap-2 rounded-2xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
                <span>Analyzing live workspace…</span>
              </div>
            </div>
          )}
        </div>

        {/* Voice Assistant Toolbar + Input Composer (hidden during read-only worker audit inspection) */}
        {inspectingForeignSession ? (
          <div className="border-t border-zinc-200/80 bg-zinc-50 px-4 py-3 text-xs dark:border-zinc-800 dark:bg-zinc-900/90">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                Read-only inspection of{" "}
                <strong className="text-zinc-900 dark:text-zinc-100">
                  {inspectingForeignSession.ownerName || inspectingForeignSession.ownerEmail || "team member"}
                </strong>
                &apos;s chat.
              </p>
              <button
                type="button"
                onClick={handleStartNewChat}
                className="shrink-0 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-red-700 cursor-pointer"
              >
                + Start My Own Chat
              </button>
            </div>
          </div>
        ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendMessage();
          }}
          className="border-t border-zinc-200/80 bg-white p-3 dark:border-zinc-800 dark:bg-[#0c0c0f]"
        >
          {/* Voice Controls Bar (Egyptian مصري / Arabic عربي / EN + Whisper + Auto-Speak + Hands-Free) */}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
            <div className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-700 dark:bg-zinc-900">
              {(
                [
                  { id: "ar-EG", label: "مصري" },
                  { id: "ar-SA", label: "عربي" },
                  { id: "en-US", label: "EN" },
                ] as const
              ).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDialect(d.id)}
                  className={`rounded-md px-2 py-0.5 text-[10.5px] font-bold transition-colors cursor-pointer ${
                    dialect === d.id
                      ? "bg-zinc-950 text-white dark:bg-red-600"
                      : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            <div className="relative" ref={voiceMenuRef}>
              <button
                type="button"
                aria-expanded={voiceMenuOpen}
                onClick={() => setVoiceMenuOpen((v) => !v)}
                title="Voice mode settings (Whisper STT, Auto-Speak, Hands-Free)"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors cursor-pointer ${
                  handsFree
                    ? "border-emerald-500 bg-emerald-600 text-white"
                    : useWhisperMode || autoSpeak
                      ? "border-sky-400 bg-sky-50 text-sky-700 dark:border-sky-600 dark:bg-sky-950/50 dark:text-sky-300"
                      : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                }`}
              >
                <span>🎙️ Voice</span>
                {(handsFree || autoSpeak || useWhisperMode) && (
                  <span className="font-normal opacity-90">
                    · {handsFree ? "Auto" : useWhisperMode ? "Whisper" : "Speak"}
                  </span>
                )}
                <span className="text-[9px] opacity-70">▾</span>
              </button>

              {voiceMenuOpen && (
                <div className="absolute right-0 bottom-full z-40 mb-1.5 w-60 space-y-1.5 rounded-xl border border-zinc-200 bg-white p-2.5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                  <p className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Voice Settings
                  </p>
                  <button
                    type="button"
                    onClick={() => setUseWhisperMode((v) => !v)}
                    title="AI Voice Server STT (Whisper Large v3 + Gemini 3.5 Transcribe — best for Egyptian Arabic & mixed English)"
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-semibold transition-colors cursor-pointer ${
                      useWhisperMode
                        ? "border-violet-400 bg-violet-50 text-violet-700 dark:border-violet-600 dark:bg-violet-950/50 dark:text-violet-300"
                        : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    <span>AI Voice (Whisper + Gemini)</span>
                    <span className="text-[10px] font-bold">{useWhisperMode ? "ON" : "OFF"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      unlockAudioPlayback();
                      setAutoSpeak((v) => {
                        if (v) stopSpeaking();
                        return !v;
                      });
                    }}
                    title="Auto-speak AI replies in neural Egyptian Arabic voice"
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-semibold transition-colors cursor-pointer ${
                      autoSpeak || handsFree
                        ? "border-sky-400 bg-sky-50 text-sky-700 dark:border-sky-600 dark:bg-sky-950/50 dark:text-sky-300"
                        : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    <span>🔊 Auto-Speak Replies</span>
                    <span className="text-[10px] font-bold">{autoSpeak || handsFree ? "ON" : "OFF"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      unlockAudioPlayback();
                      setHandsFree((v) => {
                        const next = !v;
                        if (next) setAutoSpeak(true);
                        else stopAllVoiceActivity();
                        return next;
                      });
                    }}
                    title="Hands-Free Voice Conversation: Speak → auto-stops on pause → AI replies aloud → re-arms Mic"
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-semibold transition-colors cursor-pointer ${
                      handsFree
                        ? "border-emerald-500 bg-emerald-600 text-white"
                        : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    <span>🎙️ Hands-Free Auto</span>
                    <span className="text-[10px] font-bold">{handsFree ? "ON" : "OFF"}</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {(listening || transcribing) && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/90 px-2.5 py-1.5 text-[11px] text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
              <div className="flex min-w-0 items-center gap-2">
                {listening ? (
                  <span className="inline-flex h-4 shrink-0 items-end gap-0.5" aria-hidden="true">
                    {[0.55, 0.9, 1.0, 0.8, 0.6].map((scale, idx) => {
                      const pct = Math.max(22, Math.min(100, Math.round((0.18 + micVolume * scale) * 100)));
                      return (
                        <span
                          key={idx}
                          className="w-0.5 rounded-full bg-red-600 transition-[height] duration-75"
                          style={{ height: `${pct}%` }}
                        />
                      );
                    })}
                  </span>
                ) : (
                  <span className="h-2 w-2 shrink-0 animate-ping rounded-full bg-red-600" />
                )}
                <span className="truncate font-medium">
                  {transcribing
                    ? dialect === "ar-EG"
                      ? "جاري تحويل الصوت لنص…"
                      : "Transcribing audio…"
                    : interimTranscript || (dialect === "ar-EG" ? "سامعك… اتكلم بالمصري" : "Listening…")}
                </span>
              </div>
              {listening && (
                <span className="shrink-0 font-code text-[10px] font-bold">
                  {formatTimer(recordingSec)}
                </span>
              )}
            </div>
          )}

          <div className="flex items-end gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 p-1.5 focus-within:border-red-500 dark:border-zinc-700 dark:bg-zinc-900">
            <button
              type="button"
              disabled={sending || transcribing}
              onClick={() => void startListening()}
              aria-label={listening ? "Stop voice input" : "Start voice input"}
              title={listening ? "Tap to stop & send" : `Speak (${dialect === "ar-EG" ? "مصري" : dialect === "ar-SA" ? "عربي" : "English"})`}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-all cursor-pointer disabled:opacity-40 ${
                listening
                  ? "animate-pulse border-red-600 bg-red-600 text-white shadow-sm shadow-red-600/40"
                  : "border-zinc-200 bg-white text-zinc-700 hover:border-red-400 hover:text-red-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
              }`}
            >
              {listening ? (
                <span className="h-2.5 w-2.5 rounded-xs bg-white" />
              ) : (
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 10v2a7 7 0 01-14 0v-2M12 19v4m-4 0h8" />
                </svg>
              )}
            </button>
            <textarea
              ref={inputRef}
              rows={2}
              value={input}
              onChange={(e) => {
                if (speakingMsgId || ttsAbortRef.current) {
                  if (ttsAbortRef.current) {
                    try {
                      ttsAbortRef.current.abort();
                    } catch {
                      /* ignore */
                    }
                    ttsAbortRef.current = null;
                  }
                  stopSpeaking();
                  setSpeakingMsgId(null);
                }
                setInput(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
              dir={isRtl(input) || dialect.startsWith("ar") ? "rtl" : "ltr"}
              placeholder={
                dialect === "ar-EG"
                  ? "اسألني أو اتكلم بالمصري — تقارير، تاسكات، مشاريع، موافقات…"
                  : dialect === "ar-SA"
                    ? "اطلب تقريراً، مهمة، مشروعاً أو مراجعة استثناء…"
                    : "Ask anything or speak — reports, tasks, projects, approvals… (Enter to send)"
              }
              className="max-h-28 min-h-[42px] flex-1 resize-none bg-transparent px-2 py-1 text-xs text-zinc-900 placeholder:text-zinc-400 focus:outline-none dark:text-white"
            />
            <button
              type="submit"
              disabled={sending || transcribing || !input.trim()}
              className="flex h-9 shrink-0 items-center justify-center rounded-lg bg-red-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-40 cursor-pointer"
            >
              Send
            </button>
          </div>
          <p className="mt-1.5 flex items-center justify-between px-1 font-code text-[10px] text-zinc-400">
            <span>Ctrl/⌘+J · 🎙️ Voice · Memory Saved</span>
            <span>Role-scoped · Confirmed writes only</span>
          </p>
        </form>
        )}
      </aside>
    </div>
  );
}
