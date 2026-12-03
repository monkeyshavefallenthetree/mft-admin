"use client";

import { CAIRO_TZ, formatCairoTime } from "@/lib/admin/cairoTime";
import type { AdminNotificationDoc } from "@/lib/adminNotifications";
import { TASK_STAGE_ORDER, type StatusCategory } from "@/components/admin/projects/types";

const STAGE_SHORT_LABELS: Record<StatusCategory, string> = {
  assigned: "Assigned",
  "in-progress": "Working",
  edit: "AM Edit",
  "pending-approval": "Sherif",
  completed: "Done",
};

const ARABIC_RE = /[\u0600-\u06FF]/;

function isRtlText(text?: string | null): boolean {
  return Boolean(text && ARABIC_RE.test(text));
}

export function inferTaskStageFromNotification(
  ev: Pick<AdminNotificationDoc, "taskStage" | "eventType" | "category">,
): StatusCategory | null {
  if (
    ev.taskStage === "assigned" ||
    ev.taskStage === "in-progress" ||
    ev.taskStage === "edit" ||
    ev.taskStage === "pending-approval" ||
    ev.taskStage === "completed"
  ) {
    return ev.taskStage;
  }
  const et = String(ev.eventType || "").toLowerCase();
  if (et.includes("completed") || et === "task_approved") return "completed";
  if (et.includes("sherif_review") || et.includes("sent_to_sherif") || et.includes("submitted_approval")) {
    return "pending-approval";
  }
  if (et.includes("edit") || et.includes("rejected") || et.includes("returned")) {
    return "edit";
  }
  if (et.includes("started") || et.includes("progress")) {
    return "in-progress";
  }
  if (ev.category === "task" || et.startsWith("task_")) {
    return "assigned";
  }
  return null;
}

export function formatCheckpointCairoStamp(iso?: string | null): string | null {
  if (!iso || typeof iso !== "string") return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const datePart = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TZ,
    month: "short",
    day: "numeric",
  }).format(d);
  return `${datePart}, ${formatCairoTime(d)}`;
}

export function TaskCheckpointStepper({
  stage,
  returnedBySherif = false,
  isReminder = false,
  compact = true,
}: {
  stage: StatusCategory;
  returnedBySherif?: boolean;
  isReminder?: boolean;
  compact?: boolean;
}) {
  const activeIdx = Math.max(0, TASK_STAGE_ORDER.indexOf(stage));

  return (
    <div
      className={`flex items-center ${compact ? "gap-1" : "gap-1.5"}`}
      aria-label={`Task stage: ${STAGE_SHORT_LABELS[stage]}`}
    >
      {TASK_STAGE_ORDER.map((step, idx) => {
        const isDone = idx < activeIdx || (stage === "completed" && idx === activeIdx);
        const isCurrent = idx === activeIdx && stage !== "completed";

        let dotClass = "bg-zinc-200 dark:bg-zinc-700";
        let labelClass = "text-zinc-400 dark:text-zinc-500";
        if (isDone) {
          dotClass = "bg-emerald-500";
          labelClass = "text-emerald-700 dark:text-emerald-400 font-semibold";
        } else if (isCurrent) {
          if (returnedBySherif) {
            dotClass = "bg-red-500 ring-2 ring-red-200 dark:ring-red-500/40 animate-pulse";
            labelClass = "text-red-700 dark:text-red-300 font-bold";
          } else if (stage === "pending-approval") {
            dotClass = isReminder
              ? "bg-amber-500 ring-2 ring-amber-300 dark:ring-amber-500/50 animate-pulse"
              : "bg-amber-500 ring-2 ring-amber-200 dark:ring-amber-500/40";
            labelClass = "text-amber-800 dark:text-amber-300 font-bold";
          } else if (stage === "edit") {
            dotClass = "bg-violet-500 ring-2 ring-violet-200 dark:ring-violet-500/40";
            labelClass = "text-violet-700 dark:text-violet-300 font-bold";
          } else if (stage === "in-progress") {
            dotClass = "bg-sky-500 ring-2 ring-sky-200 dark:ring-sky-500/40";
            labelClass = "text-sky-700 dark:text-sky-300 font-bold";
          } else {
            dotClass = "bg-blue-500 ring-2 ring-blue-200 dark:ring-blue-500/40";
            labelClass = "text-blue-700 dark:text-blue-300 font-bold";
          }
        }

        const lineDone = idx < activeIdx;

        return (
          <div key={step} className="flex min-w-0 flex-1 items-center">
            <div className="flex flex-col items-center">
              <span
                className={`block rounded-full transition-all ${compact ? "h-2 w-2" : "h-2.5 w-2.5"} ${dotClass}`}
              />
              <span
                className={`mt-0.5 whitespace-nowrap leading-none ${compact ? "text-[9px]" : "text-[10px]"} ${labelClass}`}
              >
                {STAGE_SHORT_LABELS[step]}
              </span>
            </div>
            {idx < TASK_STAGE_ORDER.length - 1 && (
              <span
                className={`mx-1 mb-3 h-[2px] flex-1 rounded-full ${
                  lineDone ? "bg-emerald-400" : "bg-zinc-200 dark:bg-zinc-700"
                }`}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface TaskCheckpointNotificationCardProps {
  ev: AdminNotificationDoc;
  unread: boolean;
  timeLabel: string;
  timeTooltip: string;
  onOpen: () => void;
  onMarkRead: () => void;
}

export default function TaskCheckpointNotificationCard({
  ev,
  unread,
  timeLabel,
  timeTooltip,
  onOpen,
  onMarkRead,
}: TaskCheckpointNotificationCardProps) {
  const stage = inferTaskStageFromNotification(ev) ?? "assigned";
  const isReminder = ev.eventType === "sherif_review_reminder";
  const isReturnedBySherif =
    Boolean(ev.returnedBySherif) || ev.eventType === "task_returned_by_sherif";
  const rtl = isRtlText(ev.title) || isRtlText(ev.body);

  const assignerLabel =
    (typeof ev.assignedByName === "string" && ev.assignedByName.trim()) ||
    ((ev.eventType === "task_created" || ev.eventType === "task_assigned") &&
    typeof ev.actorName === "string"
      ? ev.actorName.trim()
      : "");
  const workerNames = Array.isArray(ev.workerNames)
    ? ev.workerNames.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
    : [];
  const finishedLabel = formatCheckpointCairoStamp(ev.finishedAtIso);
  const editsCount = typeof ev.editsCount === "number" && ev.editsCount > 0 ? ev.editsCount : 0;
  const editsPreview = typeof ev.editsPreview === "string" ? ev.editsPreview.trim() : "";

  const accentBorder = isReturnedBySherif
    ? "border-l-red-500"
    : isReminder || stage === "pending-approval"
      ? "border-l-amber-500"
      : stage === "completed"
        ? "border-l-emerald-500"
        : stage === "edit"
          ? "border-l-violet-500"
          : stage === "in-progress"
            ? "border-l-sky-500"
            : "border-l-blue-500";

  const stagePillClass = isReturnedBySherif
    ? "border-red-300 bg-red-50 text-red-700 dark:border-red-500/40 dark:bg-red-500/15 dark:text-red-300"
    : isReminder
      ? "border-amber-400 bg-amber-100 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/20 dark:text-amber-200"
      : stage === "pending-approval"
        ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300"
        : stage === "completed"
          ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300"
          : stage === "edit"
            ? "border-violet-300 bg-violet-50 text-violet-800 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300"
            : "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300";

  const stagePillText = isReturnedBySherif
    ? "Edits by Sherif"
    : isReminder
      ? "15m Sherif Reminder"
      : stage === "pending-approval"
        ? "Review by Sherif"
        : stage === "edit"
          ? "AM Edit"
          : stage === "completed"
            ? "Completed"
            : stage === "in-progress"
              ? "In Progress"
              : "Assigned";

  return (
    <div
      className={`group flex items-start border-b border-l-[3px] border-b-zinc-100/90 transition-colors dark:border-b-zinc-800/80 ${accentBorder} ${
        unread
          ? "bg-red-50/35 hover:bg-red-50/60 dark:bg-red-500/[0.06] dark:hover:bg-red-500/[0.1]"
          : "bg-white hover:bg-zinc-50/90 dark:bg-transparent dark:hover:bg-zinc-800/40"
      }`}
    >
      <button
        type="button"
        onClick={onOpen}
        className={`flex min-w-0 flex-1 flex-col gap-2 py-3 pl-3.5 text-left cursor-pointer ${
          unread ? "pr-2" : "pr-3.5"
        }`}
      >
        {/* Top Row: Stage Badge + Title + Relative Timestamp */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${stagePillClass}`}
              >
                {unread && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
                {stagePillText}
              </span>
              {ev.taskId && (
                <span className="text-[10px] font-semibold text-zinc-400 transition-colors group-hover:text-red-600 dark:text-zinc-500 dark:group-hover:text-red-400">
                  Open Task →
                </span>
              )}
            </div>
            <p
              dir={rtl ? "rtl" : "ltr"}
              className={`line-clamp-1 text-[12.5px] leading-snug ${
                unread
                  ? "font-semibold text-zinc-950 dark:text-white"
                  : "font-medium text-zinc-700 dark:text-zinc-300"
              }`}
            >
              {ev.title}
            </p>
          </div>
          <span
            title={timeTooltip}
            className="shrink-0 pt-0.5 font-code text-[10px] font-medium text-zinc-400 dark:text-zinc-500"
          >
            {timeLabel}
          </span>
        </div>

        {/* Visual 5-Stage Checkpoint Stepper */}
        <div className="rounded-xl border border-zinc-200/75 bg-zinc-50/80 px-2.5 py-2 dark:border-zinc-800 dark:bg-zinc-900/70">
          <TaskCheckpointStepper
            stage={stage}
            returnedBySherif={isReturnedBySherif}
            isReminder={isReminder}
            compact
          />
        </div>

        {/* Body Summary */}
        <p
          dir={rtl ? "rtl" : "ltr"}
          className="line-clamp-2 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-400"
        >
          {ev.body}
        </p>

        {/* Structured Checkpoint Metadata Pills */}
        {(assignerLabel || workerNames.length > 0 || finishedLabel || editsPreview || editsCount > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {assignerLabel && (
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-200/90 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />
                AM: {assignerLabel}
              </span>
            )}
            {workerNames.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-zinc-100/90 px-2 py-0.5 text-[10px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                Team: {workerNames.slice(0, 2).join(", ")}
                {workerNames.length > 2 ? ` +${workerNames.length - 2}` : ""}
              </span>
            )}
            {finishedLabel && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200/80 bg-emerald-50 px-2 py-0.5 font-code text-[10px] font-medium text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300">
                Finished: {finishedLabel}
              </span>
            )}
            {(isReturnedBySherif || editsCount > 0 || editsPreview) && (
              <span className="inline-flex max-w-full items-center gap-1 truncate rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700 dark:border-red-500/35 dark:bg-red-500/15 dark:text-red-300">
                {editsCount > 0
                  ? `${isReturnedBySherif ? "Edits by Sherif" : "Edits"} (${editsCount})`
                  : "Edits by Sherif"}
                {editsPreview ? ` · ${editsPreview.slice(0, 48)}` : ""}
              </span>
            )}
          </div>
        )}
      </button>

      {/* Inline Mark Read micro-action */}
      {unread && (
        <div className="flex shrink-0 items-start pr-2.5 pt-2.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onMarkRead();
            }}
            title="Mark as read"
            aria-label={`Mark "${ev.title}" as read`}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-zinc-200/80 bg-white/95 text-zinc-500 opacity-100 shadow-xs transition-all hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:border-emerald-500/40 dark:hover:text-emerald-300 cursor-pointer"
          >
            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
