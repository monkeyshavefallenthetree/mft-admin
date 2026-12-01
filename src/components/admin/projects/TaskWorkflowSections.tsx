"use client";

import { useState } from "react";
import { getAuth } from "firebase/auth";
import type { AdminRole } from "@/lib/admin/nav";
import { toast } from "@/lib/admin/feedback";
import { CAIRO_TZ, formatCairoTime } from "@/lib/admin/cairoTime";
import { resolveTaskActor } from "@/lib/admin/taskAttribution";
import type { DraftFileEditInput } from "@/lib/admin/taskWorkflow";
import LinkifiedText from "@/components/admin/ui/LinkifiedText";
import { TaskCheckpointStepper } from "@/components/admin/TaskCheckpointNotificationCard";
import {
  getTaskBriefItems,
  getTaskEditsForSubmission,
  getUnresolvedSherifEdits,
  hasPendingSherifEdits,
  isSherifEdit,
  parseDate,
  sanitizeBriefItem,
  sanitizeBriefItems,
  sanitizeHttpUrl,
  sanitizeSubmission,
  sanitizeSubmissions,
  sanitizeTaskEdit,
  sanitizeTaskEdits,
  type BriefStrategyItem,
  type StatusCategory,
  type TaskEditItem,
  type TaskRow,
  type TaskSubmissionItem,
} from "./types";

function formatShortStamp(raw: unknown): string {
  const d = parseDate(raw);
  if (!d) return "";
  const datePart = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    month: "short",
    day: "numeric",
  }).format(d);
  return `${datePart}, ${formatCairoTime(d)}`;
}

/* ────────────────── 1. Visual 5-Stage Workflow Banner + Sherif Return Composer ────────────────── */

export function TaskStageActionBanner({
  task,
  role,
  busy = false,
  onSendToSherif,
  onReturnToInProgress,
  onApproveComplete,
  onSubmitSherifEdits,
}: {
  task: TaskRow;
  role: AdminRole;
  busy?: boolean;
  onSendToSherif: () => Promise<void> | void;
  onReturnToInProgress?: () => Promise<void> | void;
  onApproveComplete: () => Promise<void> | void;
  onSubmitSherifEdits: (edits: DraftFileEditInput[]) => Promise<void> | void;
}) {
  const isSuper = role === "super_admin";
  const stage: StatusCategory =
    task.status === "in-progress" ||
    task.status === "edit" ||
    task.status === "pending-approval" ||
    task.status === "completed"
      ? task.status
      : "assigned";

  const submissions = sanitizeSubmissions(task.submissions);
  const unresolvedSherifEdits = getUnresolvedSherifEdits(task);
  const showSherifAlert = hasPendingSherifEdits(task);

  const [composerOpen, setComposerOpen] = useState(false);
  const [draftRows, setDraftRows] = useState<
    Array<{ submissionId: string; customFileName: string; notes: string }>
  >([{ submissionId: submissions[0]?.id || "__custom__", customFileName: "", notes: "" }]);
  const [submitting, setSubmitting] = useState(false);

  const openComposer = () => {
    setDraftRows([
      {
        submissionId: submissions[0]?.id || "__custom__",
        customFileName: submissions[0] ? "" : "Main Deliverable",
        notes: "",
      },
    ]);
    setComposerOpen(true);
  };

  const addDraftRow = () => {
    setDraftRows((prev) => [
      ...prev,
      {
        submissionId: submissions[0]?.id || "__custom__",
        customFileName: "",
        notes: "",
      },
    ]);
  };

  const handleConfirmReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    const mapped: DraftFileEditInput[] = [];
    for (const row of draftRows) {
      const notes = row.notes.trim();
      if (!notes) continue;
      if (row.submissionId && row.submissionId !== "__custom__") {
        const sub = submissions.find((s) => s.id === row.submissionId);
        mapped.push({
          submissionId: sub?.id,
          fileName: sub?.title || "Submission File",
          fileLink: sub?.link,
          notes,
        });
      } else {
        mapped.push({
          fileName: row.customFileName.trim() || "General Deliverable",
          notes,
        });
      }
    }
    if (mapped.length === 0) {
      toast.warning("Add at least one edit note", {
        description: "Specify which file and what edits are needed.",
      });
      return;
    }
    setSubmitting(true);
    try {
      await onSubmitSherifEdits(mapped);
      setComposerOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  const finishedStamp = formatShortStamp(task.finishedAt || task.submittedForEditAt);
  const sentToSherifStamp = formatShortStamp(task.sentToSherifReviewAt);

  return (
    <div className="space-y-3">
      {/* 5-Stage Visual Checkpoint Bar */}
      <div className="rounded-xl border border-zinc-200 bg-zinc-50/80 px-4 py-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
            5-Stage Delivery Pipeline
          </span>
          <div className="flex flex-wrap items-center gap-2 text-[10px] font-code text-zinc-500">
            {finishedStamp && (
              <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700">
                Worker Finished: {finishedStamp}
                {task.finishedByName ? ` (${task.finishedByName})` : ""}
              </span>
            )}
            {sentToSherifStamp && stage === "pending-approval" && (
              <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 font-semibold text-amber-800">
                Sent to Sherif: {sentToSherifStamp}
                {task.sentToSherifByName ? ` by ${task.sentToSherifByName}` : ""}
              </span>
            )}
          </div>
        </div>
        <TaskCheckpointStepper
          stage={stage}
          returnedBySherif={showSherifAlert}
          compact={false}
        />
      </div>

      {/* Prominent "Edits by Sherif" Banner when returned or unresolved Sherif edits exist */}
      {showSherifAlert && (
        <div className="rounded-xl border-2 border-red-400 bg-gradient-to-r from-red-50 via-amber-50/70 to-red-50 p-4 shadow-xs space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-red-600 text-xs font-bold text-white shadow-2xs">
                SH
              </span>
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-red-900">
                  Edits by Sherif ({unresolvedSherifEdits.length || 1} Open)
                </h4>
                <p className="text-[11px] text-red-800/90">
                  Returned from Sherif&apos;s review to AM Edit — resolve each file edit below and resend to Review by Sherif.
                </p>
              </div>
            </div>
          </div>
          {unresolvedSherifEdits.length > 0 && (
            <div className="space-y-1.5 pt-1">
              {unresolvedSherifEdits.map((ed) => (
                <div
                  key={ed.id}
                  className="rounded-lg border border-red-200 bg-white/95 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                    <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800">
                      📄 File: {ed.fileName}
                    </span>
                    {ed.fileLink && (
                      <a
                        href={ed.fileLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] font-semibold text-blue-600 hover:underline"
                      >
                        Open File ↗
                      </a>
                    )}
                  </div>
                  <p className="text-zinc-800 whitespace-pre-wrap">
                    <LinkifiedText text={ed.notes} />
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Stage-Specific Role-Aware Action Banner */}
      {stage === "edit" && (
        <div className="rounded-xl border-2 border-violet-300 bg-violet-50/80 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-violet-950">
                Account Manager Edit &amp; Review Stage
              </h4>
              <p className="text-[11px] text-violet-800">
                Review worker submissions, add any file-specific edits, then forward directly to Sherif for final approval.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-violet-200/80">
            <button
              type="button"
              disabled={busy}
              onClick={() => void onSendToSherif()}
              className="flex-1 min-w-[190px] py-2 px-3 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
            >
              Send to Review by Sherif →
            </button>
            {onReturnToInProgress && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onReturnToInProgress()}
                className="py-2 px-3 bg-white hover:bg-violet-100 text-violet-900 border border-violet-300 font-semibold text-xs rounded-lg cursor-pointer disabled:opacity-50 transition-colors"
              >
                ← Back to Worker (In Progress)
              </button>
            )}
          </div>
        </div>
      )}

      {stage === "pending-approval" && (
        <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 shadow-xs space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h4 className="text-sm font-bold uppercase tracking-wider text-amber-950">
                Review by Sherif
              </h4>
              <p className="text-xs text-amber-900 mt-0.5">
                {isSuper
                  ? "Ready for your final decision. Approve to complete, or return to AM Edit with file-specific Edits by Sherif."
                  : "Waiting for Sherif's final review. Only Sherif (Super Admin) can approve and mark a task completed."}
              </p>
            </div>
            {!isSuper && (
              <span className="shrink-0 rounded-full border border-amber-400 bg-amber-100 px-2.5 py-1 text-[10px] font-bold uppercase text-amber-900">
                ⏳ Waiting for Sherif
              </span>
            )}
          </div>

          {isSuper && !composerOpen && (
            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-amber-200">
              <button
                type="button"
                disabled={busy}
                onClick={() => void onApproveComplete()}
                className="flex-1 min-w-[180px] py-2 px-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
              >
                ✓ Accept &amp; Complete
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={openComposer}
                className="flex-1 min-w-[200px] py-2 px-3 bg-red-600 hover:bg-red-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
              >
                ✏️ Return to Edit (Edits by Sherif)
              </button>
            </div>
          )}

          {/* Structured File-Specific "Edits by Sherif" Composer */}
          {isSuper && composerOpen && (
            <form
              onSubmit={handleConfirmReturn}
              className="rounded-xl border border-red-300 bg-white p-3.5 space-y-3 shadow-xs"
            >
              <div className="flex items-center justify-between">
                <p className="text-xs font-bold uppercase tracking-wider text-red-700">
                  ✏️ Log File-Specific Edits by Sherif
                </p>
                <button
                  type="button"
                  onClick={addDraftRow}
                  className="text-[11px] font-bold text-red-600 hover:underline cursor-pointer"
                >
                  + Add Another File Edit
                </button>
              </div>

              <div className="space-y-2.5">
                {draftRows.map((row, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold uppercase text-zinc-500">
                        Edit #{idx + 1} — Which File &amp; What Edits
                      </span>
                      {draftRows.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setDraftRows((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="text-[10px] font-bold text-zinc-400 hover:text-red-600 cursor-pointer"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <select
                        value={row.submissionId}
                        onChange={(e) => {
                          const val = e.target.value;
                          setDraftRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, submissionId: val } : r)),
                          );
                        }}
                        className="px-2.5 py-1.5 bg-white border border-zinc-300 rounded-lg text-xs text-zinc-900"
                      >
                        {submissions.map((s) => (
                          <option key={s.id} value={s.id}>
                            📄 {s.title}
                          </option>
                        ))}
                        <option value="__custom__">Custom / Other File Name…</option>
                      </select>

                      {row.submissionId === "__custom__" && (
                        <input
                          type="text"
                          value={row.customFileName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setDraftRows((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, customFileName: val } : r)),
                            );
                          }}
                          placeholder="File name (e.g. Reel_V1.mp4, Banner_AR)..."
                          className="px-2.5 py-1.5 bg-white border border-zinc-300 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-red-600"
                        />
                      )}
                    </div>
                    <textarea
                      rows={2}
                      value={row.notes}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDraftRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, notes: val } : r)),
                        );
                      }}
                      placeholder="Describe exact edits required on this file..."
                      className="w-full px-2.5 py-1.5 bg-white border border-zinc-300 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-red-600"
                    />
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setComposerOpen(false)}
                  disabled={submitting}
                  className="px-3 py-1.5 rounded-lg border border-zinc-300 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold uppercase tracking-wider cursor-pointer disabled:opacity-50"
                >
                  {submitting ? "Sending..." : "Send Edits by Sherif & Return to AM Edit"}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {stage === "completed" && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50/80 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-900">
          <span className="font-bold">
            ✓ Approved &amp; Completed by {task.sherifReviewedBy || task.approvedBy || "Sherif"}
          </span>
          {formatShortStamp(task.approvedAt || task.sherifReviewedAt) && (
            <span className="font-code text-[11px] text-emerald-700">
              {formatShortStamp(task.approvedAt || task.sherifReviewedAt)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/* ────────────────── 2. Brief & Strategy Section (Replaces Subtasks) ────────────────── */

export function TaskBriefStrategySection({
  task,
  onSaveBriefItems,
}: {
  task: TaskRow;
  onSaveBriefItems: (nextBriefItems: BriefStrategyItem[], clearLegacySubtasks?: boolean) => Promise<void>;
}) {
  const items = getTaskBriefItems(task);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState("");
  const [link, setLink] = useState("");
  const [description, setDescription] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editLink, setEditLink] = useState("");
  const [editDesc, setEditDesc] = useState("");

  const persist = async (next: BriefStrategyItem[]) => {
    setBusy(true);
    try {
      const clean = sanitizeBriefItems(next);
      await onSaveBriefItems(clean, clean.length === 0);
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || busy) return;
    if (link.trim() && !sanitizeHttpUrl(link)) {
      toast.warning("Invalid link URL", { description: "Links must start with http:// or https://" });
      return;
    }
    const actor = resolveTaskActor(getAuth().currentUser);
    const created = sanitizeBriefItem({
      title,
      link,
      description,
      createdByName: actor.name,
      createdAt: new Date().toISOString(),
    });
    await persist([...items, created]);
    setTitle("");
    setLink("");
    setDescription("");
    toast.success("Brief & Strategy item added");
  };

  const handleSaveEdit = async () => {
    if (!editingId || !editTitle.trim() || busy) return;
    if (editLink.trim() && !sanitizeHttpUrl(editLink)) {
      toast.warning("Invalid link URL", { description: "Links must start with http:// or https://" });
      return;
    }
    const updated = items.map((b) =>
      b.id === editingId
        ? sanitizeBriefItem({
            ...b,
            title: editTitle,
            link: editLink,
            description: editDesc,
          })
        : b,
    );
    await persist(updated);
    setEditingId(null);
    toast.success("Brief & Strategy item updated");
  };

  const handleDelete = async (id: string) => {
    if (busy) return;
    await persist(items.filter((b) => b.id !== id));
    toast.success("Brief & Strategy item removed");
  };

  return (
    <div className="border border-zinc-200 rounded-xl p-4 bg-zinc-50/70 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm">🧭</span>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-950">
            Brief &amp; Strategy
          </h4>
          {items.length > 0 && (
            <span className="text-[10px] font-code font-bold text-zinc-600 bg-zinc-200 px-2 py-0.5 rounded-full">
              {items.length}
            </span>
          )}
        </div>
        <span className="text-[10px] text-zinc-400">Title · Link · Description</span>
      </div>

      <div className="space-y-2">
        {items.map((item) => {
          const safeLink = sanitizeHttpUrl(item.link);
          if (editingId === item.id) {
            return (
              <div key={item.id} className="p-3 bg-white border-2 border-red-500 rounded-lg space-y-2">
                <input
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  placeholder="Brief / strategy title *"
                  className="w-full text-xs px-2.5 py-1.5 border border-zinc-300 rounded-lg focus:outline-none focus:border-red-600"
                  autoFocus
                />
                <input
                  type="url"
                  value={editLink}
                  onChange={(e) => setEditLink(e.target.value)}
                  placeholder="https://... (Drive, Figma, Notion, Doc link)"
                  className="w-full text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-red-600 text-blue-700"
                />
                <textarea
                  rows={2}
                  value={editDesc}
                  onChange={(e) => setEditDesc(e.target.value)}
                  placeholder="Strategy notes, creative angle, references..."
                  className="w-full text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-red-600"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="px-2.5 py-1 rounded border border-zinc-300 text-[11px] font-semibold text-zinc-600 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busy || !editTitle.trim()}
                    onClick={() => void handleSaveEdit()}
                    className="px-3 py-1 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-40"
                  >
                    Save
                  </button>
                </div>
              </div>
            );
          }

          return (
            <div
              key={item.id}
              className="p-3 bg-white border border-zinc-200/90 rounded-lg hover:border-zinc-300 transition-colors group"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-zinc-950 break-words">
                      {item.title}
                    </span>
                    {safeLink && (
                      <a
                        href={safeLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700 hover:bg-blue-100 max-w-[260px] truncate"
                      >
                        <span>🔗</span>
                        <span className="truncate">{safeLink.replace(/^https?:\/\//i, "")}</span>
                        <span>↗</span>
                      </a>
                    )}
                  </div>
                  {item.description && (
                    <p className="text-[11.5px] text-zinc-600 whitespace-pre-wrap leading-relaxed">
                      <LinkifiedText text={item.description} />
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1 shrink-0 opacity-70 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(item.id);
                      setEditTitle(item.title);
                      setEditLink(item.link || "");
                      setEditDesc(item.description || "");
                    }}
                    className="p-1 text-zinc-400 hover:text-zinc-900 rounded cursor-pointer"
                    title="Edit brief item"
                  >
                    ✏️
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(item.id)}
                    className="p-1 text-zinc-400 hover:text-red-600 rounded cursor-pointer"
                    title="Remove brief item"
                  >
                    ✕
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {items.length === 0 && (
          <p className="text-xs text-zinc-400 italic py-1">
            No Brief &amp; Strategy references added yet.
          </p>
        )}
      </div>

      <form onSubmit={handleAdd} className="bg-white border border-zinc-200 rounded-lg p-2.5 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="+ Brief / Strategy title *"
            className="text-xs px-2.5 py-1.5 border border-zinc-300 rounded-lg focus:outline-none focus:border-red-600"
          />
          <input
            type="url"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://... (Figma, Drive, Strategy doc)"
            className="text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-red-600 text-blue-700"
          />
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Description / creative direction (optional)..."
            className="flex-1 text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-red-600"
          />
          <button
            type="submit"
            disabled={busy || !title.trim()}
            className="px-3 py-1.5 bg-zinc-900 hover:bg-black text-white text-xs font-bold rounded-lg disabled:opacity-40 cursor-pointer shrink-0"
          >
            + Add Brief Item
          </button>
        </div>
      </form>
    </div>
  );
}

/* ────────────────── 3. Task Submissions Section ────────────────── */

export function TaskSubmissionsSection({
  task,
  onSaveSubmissions,
  onQuickAddEditForFile,
}: {
  task: TaskRow;
  onSaveSubmissions: (nextSubmissions: TaskSubmissionItem[]) => Promise<void>;
  onQuickAddEditForFile?: (sub: TaskSubmissionItem) => void;
}) {
  const submissions = sanitizeSubmissions(task.submissions);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState("");
  const [link, setLink] = useState("");
  const [description, setDescription] = useState("");

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || busy) return;
    if (link.trim() && !sanitizeHttpUrl(link)) {
      toast.warning("Invalid submission link", { description: "Links must start with http:// or https://" });
      return;
    }
    setBusy(true);
    try {
      const actor = resolveTaskActor(getAuth().currentUser);
      const created = sanitizeSubmission({
        title,
        link,
        description,
        submittedByUid: actor.uid || undefined,
        submittedByName: actor.name,
        submittedAt: new Date().toISOString(),
      });
      await onSaveSubmissions([...submissions, created]);
      setTitle("");
      setLink("");
      setDescription("");
      toast.success("Task submission added");
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSaveSubmissions(submissions.filter((s) => s.id !== id));
      toast.success("Submission removed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-sky-200/90 rounded-xl p-4 bg-sky-50/40 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm">📦</span>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-950">
            Task Submissions
          </h4>
          {submissions.length > 0 && (
            <span className="text-[10px] font-code font-bold text-sky-800 bg-sky-100 border border-sky-200 px-2 py-0.5 rounded-full">
              {submissions.length}
            </span>
          )}
        </div>
        <span className="text-[10px] text-zinc-500">Deliverable Files &amp; Links</span>
      </div>

      <div className="space-y-2">
        {submissions.map((sub) => {
          const safeLink = sanitizeHttpUrl(sub.link);
          const fileEdits = getTaskEditsForSubmission(task, sub);
          const openFileEdits = fileEdits.filter((e) => !e.resolved);
          const openSherifEdits = openFileEdits.filter((e) => isSherifEdit(e));

          return (
            <div
              key={sub.id}
              className={`p-3 bg-white border rounded-lg space-y-1.5 ${
                openSherifEdits.length > 0
                  ? "border-red-300 ring-1 ring-red-100"
                  : openFileEdits.length > 0
                    ? "border-violet-300"
                    : "border-zinc-200"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-bold text-zinc-950 break-words">
                      📄 {sub.title}
                    </span>
                    {safeLink && (
                      <a
                        href={safeLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 hover:bg-emerald-100"
                      >
                        Open File ↗
                      </a>
                    )}
                    {openSherifEdits.length > 0 && (
                      <span className="inline-flex items-center rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700">
                        {openSherifEdits.length} Edit{openSherifEdits.length === 1 ? "" : "s"} by Sherif
                      </span>
                    )}
                    {openFileEdits.length > openSherifEdits.length && (
                      <span className="inline-flex items-center rounded-full border border-violet-300 bg-violet-50 px-2 py-0.5 text-[10px] font-bold text-violet-700">
                        {openFileEdits.length - openSherifEdits.length} AM Edit
                      </span>
                    )}
                  </div>
                  {sub.description && (
                    <p className="text-[11.5px] text-zinc-600 whitespace-pre-wrap">
                      <LinkifiedText text={sub.description} />
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-zinc-400 font-code">
                    {sub.submittedByName && <span>By {sub.submittedByName}</span>}
                    {formatShortStamp(sub.submittedAt) && (
                      <span>· {formatShortStamp(sub.submittedAt)}</span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {onQuickAddEditForFile && (
                    <button
                      type="button"
                      onClick={() => onQuickAddEditForFile(sub)}
                      className="px-2 py-1 rounded-md border border-amber-200 bg-amber-50 hover:bg-amber-100 text-[10px] font-bold text-amber-800 cursor-pointer"
                      title="Log file-specific edit for this deliverable"
                    >
                      + Edit
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleRemove(sub.id)}
                    className="p-1 text-zinc-400 hover:text-red-600 rounded cursor-pointer"
                    title="Remove submission"
                  >
                    ✕
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {submissions.length === 0 && (
          <p className="text-xs text-zinc-400 italic py-1">
            No deliverables submitted yet. Workers &amp; Account Managers can attach file links below.
          </p>
        )}
      </div>

      <form onSubmit={handleAdd} className="bg-white border border-zinc-200 rounded-lg p-2.5 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="+ Deliverable file title (e.g. Campaign_Reel_V1.mp4) *"
            className="text-xs px-2.5 py-1.5 border border-zinc-300 rounded-lg focus:outline-none focus:border-sky-600"
          />
          <input
            type="url"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://... (Drive, Frame.io, Figma link)"
            className="text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-sky-600 text-blue-700"
          />
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Submission notes / version summary (optional)..."
            className="flex-1 text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-sky-600"
          />
          <button
            type="submit"
            disabled={busy || !title.trim()}
            className="px-3 py-1.5 bg-sky-700 hover:bg-sky-800 text-white text-xs font-bold rounded-lg disabled:opacity-40 cursor-pointer shrink-0"
          >
            + Add Submission
          </button>
        </div>
      </form>
    </div>
  );
}

/* ────────────────── 4. File-Specific Edits Section (Edits by Sherif / AM) ────────────────── */

export function TaskEditsSection({
  task,
  role,
  preselectedSubmission,
  onClearPreselected,
  onSaveEdits,
  onAddFileEditWithNotify,
}: {
  task: TaskRow;
  role: AdminRole;
  preselectedSubmission?: TaskSubmissionItem | null;
  onClearPreselected?: () => void;
  onSaveEdits: (nextEdits: TaskEditItem[]) => Promise<void>;
  onAddFileEditWithNotify?: (edit: DraftFileEditInput) => Promise<void>;
}) {
  const edits = sanitizeTaskEdits(task.edits);
  const submissions = sanitizeSubmissions(task.submissions);
  const openCount = edits.filter((e) => !e.resolved).length;

  const [busy, setBusy] = useState(false);
  const [selectedSubId, setSelectedSubId] = useState<string>(
    preselectedSubmission?.id || submissions[0]?.id || "__custom__",
  );
  const [customFileName, setCustomFileName] = useState("");
  const [notes, setNotes] = useState("");

  // Sync preselected submission when clicking "+ Edit" on a submission row
  const activeSubId = preselectedSubmission ? preselectedSubmission.id : selectedSubId;

  const handleAddEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!notes.trim() || busy) return;
    setBusy(true);
    try {
      const sub =
        activeSubId !== "__custom__"
          ? submissions.find((s) => s.id === activeSubId) ?? preselectedSubmission ?? null
          : null;
      const fileName = sub?.title || customFileName.trim() || "General Deliverable";
      const fileLink = sub?.link;

      if (onAddFileEditWithNotify) {
        await onAddFileEditWithNotify({
          submissionId: sub?.id,
          fileName,
          fileLink,
          notes: notes.trim(),
        });
      } else {
        const actor = resolveTaskActor(getAuth().currentUser, role);
        const created = sanitizeTaskEdit({
          submissionId: sub?.id,
          fileName,
          fileLink,
          notes: notes.trim(),
          byUid: actor.uid || undefined,
          byEmail: actor.email || undefined,
          byName: actor.name,
          byRole: role,
          createdAt: new Date().toISOString(),
          resolved: false,
        });
        await onSaveEdits([...edits, created]);
      }

      setNotes("");
      setCustomFileName("");
      onClearPreselected?.();
      toast.success(role === "super_admin" ? "Edit by Sherif logged" : "File edit logged");
    } finally {
      setBusy(false);
    }
  };

  const handleToggleResolved = async (editId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const actor = resolveTaskActor(getAuth().currentUser, role);
      const next = edits.map((ed) => {
        if (ed.id !== editId) return ed;
        const nextResolved = !ed.resolved;
        return {
          ...ed,
          resolved: nextResolved,
          ...(nextResolved
            ? { resolvedAt: new Date().toISOString(), resolvedByName: actor.name }
            : { resolvedAt: undefined, resolvedByName: undefined }),
        };
      });
      await onSaveEdits(sanitizeTaskEdits(next));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-amber-200/90 rounded-xl p-4 bg-amber-50/35 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm">✏️</span>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-950">
            Edits &amp; Revision Notes
          </h4>
          {edits.length > 0 && (
            <span
              className={`text-[10px] font-code font-bold px-2 py-0.5 rounded-full border ${
                openCount > 0
                  ? "bg-red-50 text-red-700 border-red-200"
                  : "bg-emerald-50 text-emerald-700 border-emerald-200"
              }`}
            >
              {openCount} open / {edits.length} total
            </span>
          )}
        </div>
        <span className="text-[10px] text-zinc-500">Which File · What Edits</span>
      </div>

      <div className="space-y-2">
        {edits.map((ed) => {
          const fromSherif = isSherifEdit(ed);
          const safeFileLink = sanitizeHttpUrl(ed.fileLink);
          return (
            <div
              key={ed.id}
              className={`p-3 rounded-lg border transition-all ${
                ed.resolved
                  ? "bg-zinc-50 border-zinc-200 opacity-70"
                  : fromSherif
                    ? "bg-white border-red-300 shadow-2xs"
                    : "bg-white border-violet-200 shadow-2xs"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                        fromSherif
                          ? "border-red-300 bg-red-50 text-red-700"
                          : "border-violet-300 bg-violet-50 text-violet-700"
                      }`}
                    >
                      {fromSherif ? "Edits by Sherif" : `Edit by ${ed.byName}`}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2 py-0.5 text-[10px] font-bold text-zinc-800">
                      📄 File: {ed.fileName}
                    </span>
                    {safeFileLink && (
                      <a
                        href={safeFileLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] font-semibold text-blue-600 hover:underline"
                      >
                        Open ↗
                      </a>
                    )}
                    {ed.resolved && (
                      <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                        ✓ Resolved{ed.resolvedByName ? ` by ${ed.resolvedByName}` : ""}
                      </span>
                    )}
                  </div>
                  <p
                    className={`text-xs whitespace-pre-wrap leading-relaxed ${
                      ed.resolved ? "line-through text-zinc-400" : "text-zinc-800"
                    }`}
                  >
                    <LinkifiedText text={ed.notes} />
                  </p>
                  {formatShortStamp(ed.createdAt) && (
                    <p className="text-[10px] font-code text-zinc-400">
                      {formatShortStamp(ed.createdAt)}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleResolved(ed.id)}
                  className={`shrink-0 px-2 py-1 rounded-md border text-[10px] font-bold cursor-pointer transition-colors ${
                    ed.resolved
                      ? "border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-100"
                      : "border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                  }`}
                >
                  {ed.resolved ? "Reopen" : "✓ Mark Resolved"}
                </button>
              </div>
            </div>
          );
        })}

        {edits.length === 0 && (
          <p className="text-xs text-zinc-400 italic py-1">
            No file-specific edits requested yet.
          </p>
        )}
      </div>

      {/* Add File-Specific Edit Form */}
      <form onSubmit={handleAddEdit} className="bg-white border border-zinc-200 rounded-lg p-2.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[10px] font-bold uppercase text-zinc-500">
            + Add Edit ({role === "super_admin" ? "Logged as Edits by Sherif" : "Account Manager Edit"})
          </span>
          {preselectedSubmission && (
            <button
              type="button"
              onClick={onClearPreselected}
              className="text-[10px] font-semibold text-zinc-400 hover:text-zinc-700 cursor-pointer"
            >
              Change file
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <select
            value={activeSubId}
            onChange={(e) => {
              onClearPreselected?.();
              setSelectedSubId(e.target.value);
            }}
            className="text-xs px-2.5 py-1.5 bg-white border border-zinc-300 rounded-lg text-zinc-900"
          >
            {submissions.map((s) => (
              <option key={s.id} value={s.id}>
                📄 {s.title}
              </option>
            ))}
            <option value="__custom__">Custom / Other File Name…</option>
          </select>
          {activeSubId === "__custom__" && (
            <input
              type="text"
              value={customFileName}
              onChange={(e) => setCustomFileName(e.target.value)}
              placeholder="Which file? (e.g. Video_Cut_V1.mp4)"
              className="text-xs px-2.5 py-1.5 bg-white border border-zinc-300 rounded-lg focus:outline-none focus:border-red-600"
            />
          )}
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="What edits are needed on this file? *"
            className="flex-1 text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:outline-none focus:border-red-600"
          />
          <button
            type="submit"
            disabled={busy || !notes.trim()}
            className={`px-3 py-1.5 text-white text-xs font-bold rounded-lg disabled:opacity-40 cursor-pointer shrink-0 ${
              role === "super_admin"
                ? "bg-red-600 hover:bg-red-700"
                : "bg-violet-700 hover:bg-violet-800"
            }`}
          >
            + Log Edit
          </button>
        </div>
      </form>
    </div>
  );
}
