"use client";

import { useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { formatCairoTime } from "@/lib/admin/cairoTime";
import {
  getStaffRoleBadgeLabel,
  getStaffRoleDisplayLabel,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";

interface StaffShiftChoiceModalProps {
  open: boolean;
  staffName: string;
  staffRole: StaffShiftRole;
  todayCairoYmd: string;
  nowMs: number;
  standardHours: number;
  busy: boolean;
  onStartShift: (shiftNote: string) => void;
  onChooseBrowse: () => void;
}

export default function StaffShiftChoiceModal({
  open,
  staffName,
  staffRole,
  todayCairoYmd,
  nowMs,
  standardHours,
  busy,
  onStartShift,
  onChooseBrowse,
}: StaffShiftChoiceModalProps) {
  const [shiftNote, setShiftNote] = useState("");

  if (!open) return null;

  const roleLabel = getStaffRoleDisplayLabel(staffRole);
  const roleBadge = getStaffRoleBadgeLabel(staffRole);
  const cairoTime = formatCairoTime(nowMs);
  const placeholder =
    staffRole === "hr_admin"
      ? "e.g. Monthly payroll review, attendance audit, onboarding…"
      : "e.g. Client account syncs, project kickoff, task assignments…";

  return (
    <ModalPortal onClose={busy ? undefined : onChooseBrowse}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="staff-shift-choice-title"
        className="fixed inset-0 z-[130] flex items-center justify-center bg-zinc-950/60 p-4 backdrop-blur-sm animate-fade-in"
      >
        <div
          className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-200 bg-white animate-scale-in"
          style={{ boxShadow: "var(--mft-shadow-lg)" }}
        >
          {/* Header Banner */}
          <div className="relative overflow-hidden border-b border-zinc-200 bg-zinc-950 px-6 py-5 text-white">
            <div className="flex items-center justify-between gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                  staffRole === "hr_admin"
                    ? "border-emerald-400/40 bg-emerald-500/20 text-emerald-200"
                    : "border-sky-400/40 bg-sky-500/20 text-sky-200"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    staffRole === "hr_admin" ? "bg-emerald-400" : "bg-sky-400"
                  }`}
                />
                {roleBadge} Shift Gate
              </span>
              <span className="rounded-lg bg-white/10 px-2.5 py-1 font-code text-[11px] font-semibold tabular-nums text-zinc-200">
                {todayCairoYmd} · {cairoTime} Cairo
              </span>
            </div>
            <h2 id="staff-shift-choice-title" className="mt-3 text-lg font-bold tracking-tight text-white">
              Welcome back, {staffName}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-300">
              Choose whether to clock in and start your {standardHours}-hour {roleLabel} shift now,
              or browse the dashboard first without starting your timer.
            </p>
          </div>

          {/* Body */}
          <div className="space-y-4 p-6">
            <div>
              <label
                htmlFor="staff-shift-focus-input"
                className="mb-1.5 block text-xs font-semibold text-zinc-700"
              >
                Today&apos;s Focus <span className="font-normal text-zinc-400">(optional)</span>
              </label>
              <input
                id="staff-shift-focus-input"
                type="text"
                maxLength={140}
                value={shiftNote}
                onChange={(e) => setShiftNote(e.target.value)}
                disabled={busy}
                placeholder={placeholder}
                className="brutal-input w-full text-xs"
              />
            </div>

            <div className="grid grid-cols-3 gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50 p-3 text-center">
              <div>
                <p className="font-code text-xs font-bold text-zinc-900">1 / Day</p>
                <p className="text-[10px] text-zinc-500">Cairo Shift Rule</p>
              </div>
              <div className="border-x border-zinc-200/80">
                <p className="font-code text-xs font-bold text-zinc-900">{standardHours}h Base</p>
                <p className="text-[10px] text-zinc-500">+ Approved OT</p>
              </div>
              <div>
                <p className="font-code text-xs font-bold text-zinc-900">Every 2h</p>
                <p className="text-[10px] text-zinc-500">Presence Check-In</p>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
              <button
                type="button"
                id="btn-staff-start-shift"
                disabled={busy}
                onClick={() => onStartShift(shiftNote)}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-xs font-bold text-white shadow-sm shadow-emerald-600/20 transition-all hover:bg-emerald-700 disabled:opacity-60"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span>{busy ? "Starting Shift…" : "Start Shift Now"}</span>
              </button>

              <button
                type="button"
                id="btn-staff-browse-only"
                disabled={busy}
                onClick={onChooseBrowse}
                className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-950 disabled:opacity-60 sm:w-44"
              >
                <svg className="h-4 w-4 text-zinc-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
                <span>Just Browsing</span>
              </button>
            </div>

            <p className="text-center text-[11px] text-zinc-400">
              Browsing writes nothing to attendance. You can click <strong>Start Shift</strong> from the top bar anytime.
            </p>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
