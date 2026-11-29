"use client";

import { useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { formatCountdownMmSs } from "@/lib/admin/staffShiftLifecycle";

interface StaffCheckInModalProps {
  open: boolean;
  isIdle: boolean;
  remainingMs: number;
  currentNote: string | null;
  busy: boolean;
  onConfirm: (note: string) => void;
  onMinimize: () => void;
}

export default function StaffCheckInModal({
  open,
  isIdle,
  remainingMs,
  currentNote,
  busy,
  onConfirm,
  onMinimize,
}: StaffCheckInModalProps) {
  const [note, setNote] = useState(currentNote ?? "");

  if (!open) return null;

  return (
    <ModalPortal onClose={busy ? undefined : onMinimize}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="staff-checkin-modal-title"
        className="fixed inset-0 z-[135] flex items-center justify-center bg-zinc-950/65 p-4 backdrop-blur-sm animate-fade-in"
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-2xl border border-zinc-200 bg-white animate-scale-in"
          style={{ boxShadow: "var(--mft-shadow-lg)" }}
        >
          <div
            className={`px-6 py-5 text-white ${
              isIdle
                ? "bg-gradient-to-r from-red-700 to-rose-600"
                : "bg-gradient-to-r from-amber-600 to-red-600"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                <span className="h-2 w-2 animate-ping rounded-full bg-white" />
                {isIdle ? "Marked Idle" : "2-Hour Presence Check-In"}
              </span>
              {!isIdle && (
                <span className="rounded-lg bg-black/25 px-2.5 py-1 font-code text-xs font-bold tabular-nums text-white">
                  {formatCountdownMmSs(remainingMs)} left
                </span>
              )}
            </div>
            <h2 id="staff-checkin-modal-title" className="mt-3 text-lg font-bold tracking-tight">
              {isIdle ? "Confirm Presence to Resume Active" : "Still Active on Shift?"}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-white/90">
              {isIdle
                ? "You missed the 10-minute 2-hour check-in window and are currently marked Idle. Confirm below to return to Active status immediately."
                : "Confirm your active presence within the 10-minute window to stay Active on your shift."}
            </p>
          </div>

          <div className="space-y-4 p-6">
            <div>
              <label
                htmlFor="staff-checkin-note"
                className="mb-1.5 block text-xs font-semibold text-zinc-700"
              >
                Current Focus / Update <span className="font-normal text-zinc-400">(optional)</span>
              </label>
              <input
                id="staff-checkin-note"
                type="text"
                maxLength={140}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={busy}
                placeholder="What are you working on right now?"
                className="brutal-input w-full text-xs"
              />
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                id="btn-staff-confirm-checkin"
                disabled={busy}
                onClick={() => onConfirm(note)}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-xs font-bold text-white shadow-sm shadow-emerald-600/20 transition-all hover:bg-emerald-700 disabled:opacity-60"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
                <span>{busy ? "Confirming…" : "I\u2019m Active · Confirm Check-In"}</span>
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={onMinimize}
                className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-3 text-xs font-semibold text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-60"
              >
                Minimize
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
