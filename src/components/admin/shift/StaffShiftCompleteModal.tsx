"use client";

import { useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import {
  formatCountdownMmSs,
  formatHoursMinutes,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";

interface StaffShiftCompleteModalProps {
  open: boolean;
  mode: "auto_countdown" | "overtime_only";
  staffRole: StaffShiftRole;
  allowedShiftMs: number;
  autoClockOutRemainingMs: number;
  pendingOvertimeMinutes: number;
  busy: boolean;
  otSubmitting: boolean;
  onEndShiftNow: () => void;
  onSubmitOvertime: (minutes: number, reason: string) => Promise<void>;
  onClose: () => void;
}

const OT_PRESETS = [30, 60, 90, 120] as const;

export default function StaffShiftCompleteModal({
  open,
  mode,
  staffRole,
  allowedShiftMs,
  autoClockOutRemainingMs,
  pendingOvertimeMinutes,
  busy,
  otSubmitting,
  onEndShiftNow,
  onSubmitOvertime,
  onClose,
}: StaffShiftCompleteModalProps) {
  const [showOtForm, setShowOtForm] = useState(mode === "overtime_only");
  const [otMinutes, setOtMinutes] = useState<number>(60);
  const [otReason, setOtReason] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const isCountdown = mode === "auto_countdown";
  const formVisible = !isCountdown || showOtForm;
  const approverLabel = staffRole === "hr_admin" ? "Super Admin" : "Super Admin / HR";

  const handleOtSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setErrorMsg(null);
    if (!otReason.trim()) {
      setErrorMsg("Please enter a short reason for the overtime request.");
      return;
    }
    if (!Number.isFinite(otMinutes) || otMinutes < 15 || otMinutes > 480) {
      setErrorMsg("Overtime must be between 15 and 480 minutes.");
      return;
    }
    try {
      await onSubmitOvertime(otMinutes, otReason.trim());
      setOtReason("");
      if (!isCountdown) onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not submit overtime request.");
    }
  };

  return (
    <ModalPortal onClose={isCountdown ? undefined : onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="staff-shift-complete-title"
        className="fixed inset-0 z-[140] flex items-center justify-center bg-zinc-950/65 p-4 backdrop-blur-sm animate-fade-in"
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-2xl border border-zinc-200 bg-white animate-scale-in"
          style={{ boxShadow: "var(--mft-shadow-lg)" }}
        >
          <div className="border-b border-zinc-200 bg-zinc-950 px-6 py-5 text-white">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-200">
                {isCountdown ? "Shift Complete" : "Overtime Request"}
              </span>
              {isCountdown && (
                <span className="rounded-lg bg-red-600 px-2.5 py-1 font-code text-xs font-bold tabular-nums text-white">
                  Auto clock-out in {formatCountdownMmSs(autoClockOutRemainingMs)}
                </span>
              )}
            </div>
            <h2 id="staff-shift-complete-title" className="mt-3 text-lg font-bold tracking-tight">
              {isCountdown
                ? `You\u2019ve completed your ${formatHoursMinutes(allowedShiftMs)} shift`
                : "Request Approved Overtime"}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-300">
              {isCountdown
                ? `End your shift now, or submit an overtime request. Your shift will automatically clock out at the capped limit unless ${approverLabel} approves overtime.`
                : `Overtime extends your shift duration only once approved by ${approverLabel}.`}
            </p>
          </div>

          <div className="space-y-4 p-6">
            {pendingOvertimeMinutes > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                <strong>Pending Overtime:</strong> +{pendingOvertimeMinutes} min waiting for {approverLabel} approval.
              </div>
            )}

            {isCountdown && (
              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  id="btn-staff-end-shift-now"
                  disabled={busy}
                  onClick={onEndShiftNow}
                  className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-3 text-xs font-bold text-white shadow-sm shadow-red-600/20 transition-all hover:bg-red-700 disabled:opacity-60"
                >
                  <span>{busy ? "Ending Shift…" : "End Shift Now"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowOtForm((v) => !v)}
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-4 py-3 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
                >
                  {showOtForm ? "Hide Overtime" : "Request Overtime"}
                </button>
              </div>
            )}

            {formVisible && (
              <form onSubmit={handleOtSubmit} className="space-y-3 rounded-xl border border-zinc-200/80 bg-zinc-50 p-4">
                <div>
                  <span className="mb-1.5 block text-[11px] font-semibold text-zinc-700">
                    Extra Duration (minutes)
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {OT_PRESETS.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setOtMinutes(m)}
                        className={`cursor-pointer rounded-lg border px-2.5 py-1 font-code text-xs font-semibold transition-colors ${
                          otMinutes === m
                            ? "border-zinc-900 bg-zinc-900 text-white"
                            : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100"
                        }`}
                      >
                        +{m}m
                      </button>
                    ))}
                    <input
                      type="number"
                      min={15}
                      max={480}
                      step={15}
                      value={otMinutes}
                      onChange={(e) => setOtMinutes(Number(e.target.value) || 0)}
                      aria-label="Custom overtime minutes"
                      className="brutal-input h-8 w-20 font-code text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="staff-ot-reason"
                    className="mb-1 block text-[11px] font-semibold text-zinc-700"
                  >
                    Reason for Overtime
                  </label>
                  <textarea
                    id="staff-ot-reason"
                    rows={2}
                    maxLength={300}
                    value={otReason}
                    onChange={(e) => setOtReason(e.target.value)}
                    placeholder="Briefly explain what requires extra hours today…"
                    className="brutal-input w-full text-xs"
                  />
                </div>

                {errorMsg && <p className="text-xs font-medium text-red-600">{errorMsg}</p>}

                <div className="flex items-center justify-end gap-2">
                  {!isCountdown && (
                    <button
                      type="button"
                      onClick={onClose}
                      className="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-200/70"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={otSubmitting}
                    className="cursor-pointer rounded-lg bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-600 disabled:opacity-60"
                  >
                    {otSubmitting ? "Submitting…" : "Submit Overtime Request"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
