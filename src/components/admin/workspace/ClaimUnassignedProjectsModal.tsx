"use client";

import { useMemo, useState } from "react";
import { arrayUnion, doc, serverTimestamp, updateDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { logActivity } from "@/lib/admin/activity";
import { toast } from "@/lib/admin/feedback";
import {
  WORKSPACE_ACCOUNTS_COLLECTION,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import type { Project, TaskRow } from "@/components/admin/projects/types";

interface Props {
  unassignedProjects: Project[];
  tasks: TaskRow[];
  myAccounts: WorkspaceAccount[];
  currentEmail: string;
  currentName: string;
  onClose: () => void;
  onClaimed?: (projectId: string) => void;
}

export default function ClaimUnassignedProjectsModal({
  unassignedProjects,
  tasks,
  myAccounts,
  currentEmail,
  currentName,
  onClose,
  onClaimed,
}: Props) {
  const [search, setSearch] = useState("");
  const [accountChoiceByProject, setAccountChoiceByProject] = useState<Record<string, string>>({});
  const [claimingId, setClaimingId] = useState<string | null>(null);

  const cleanEmail = (currentEmail || "").trim().toLowerCase();

  // Defense-in-depth: strictly list ONLY unassigned legacy projects (zero AM owner & zero linked account).
  const strictUnassigned = useMemo(
    () =>
      unassignedProjects
        .filter((p) => !(p.accountManagerEmail || "").trim() && !(p.accountId || "").trim())
        .sort((a, b) => a.name.localeCompare(b.name)),
    [unassignedProjects],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return strictUnassigned;
    return strictUnassigned.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.clientName || "").toLowerCase().includes(q) ||
        (p.description || "").toLowerCase().includes(q),
    );
  }, [strictUnassigned, search]);

  const taskCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (!t.projectId) continue;
      map.set(t.projectId, (map.get(t.projectId) ?? 0) + 1);
    }
    return map;
  }, [tasks]);

  const resolveSelectedAccountId = (proj: Project): string => {
    if (proj.id in accountChoiceByProject) {
      return accountChoiceByProject[proj.id];
    }
    const clientLower = (proj.clientName || "").trim().toLowerCase();
    if (clientLower) {
      const match = myAccounts.find((a) => a.name.trim().toLowerCase() === clientLower);
      if (match) return match.id;
    }
    return "";
  };

  const handleClaim = async (proj: Project) => {
    if (!cleanEmail) return;
    const chosenAccountId = resolveSelectedAccountId(proj);
    const verifiedAccount = chosenAccountId
      ? myAccounts.find(
          (a) =>
            a.id === chosenAccountId &&
            (a.ownerEmail || "").trim().toLowerCase() === cleanEmail,
        ) ?? null
      : null;

    setClaimingId(proj.id);
    try {
      // Strictly matches firestore.rules unassigned-project claim allowlist:
      // changedOnly(['accountId', 'accountManagerEmail', 'accountManagerName', 'updatedAt'])
      await updateDoc(doc(db, "projects", proj.id), {
        accountId: verifiedAccount ? verifiedAccount.id : null,
        accountManagerEmail: cleanEmail,
        accountManagerName: currentName,
        updatedAt: serverTimestamp(),
      });

      if (verifiedAccount) {
        await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, verifiedAccount.id), {
          linkedProjectIds: arrayUnion(proj.id),
          updatedAt: serverTimestamp(),
        });
      }

      toast.success(`Claimed "${proj.name}"`, {
        description: verifiedAccount
          ? `Added to your workspace under ${verifiedAccount.name}.`
          : "Added to My Projects in your workspace.",
      });
      void logActivity({
        action: "assigned",
        entity: "project",
        entityId: proj.id,
        label: proj.name,
        detail: verifiedAccount
          ? `Claimed by ${currentName} (Account: ${verifiedAccount.name})`
          : `Claimed by ${currentName}`,
      });
      onClaimed?.(proj.id);
    } catch (err) {
      console.error("[workspace] claim unassigned project failed", err);
      toast.error("Could not claim project", {
        description: "It may have already been claimed by another Account Manager.",
      });
    } finally {
      setClaimingId(null);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-zinc-950/55 p-4 backdrop-blur-xs animate-fade-in"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="claim-unassigned-modal-title"
          className="ui-card max-h-[88vh] w-full max-w-2xl overflow-y-auto rounded-2xl p-6 text-xs shadow-2xl animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-4 flex items-start justify-between gap-3 border-b border-zinc-100 pb-3.5">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-700">
                Unassigned Legacy Projects
              </p>
              <h3
                id="claim-unassigned-modal-title"
                className="mt-0.5 text-base font-bold text-zinc-950"
              >
                Claim Unassigned Projects ({strictUnassigned.length})
              </h3>
              <p className="mt-0.5 text-[11px] text-zinc-500">
                Only projects without an Account Manager appear here. Claiming moves a project into your private workspace.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-zinc-100 text-sm font-bold text-zinc-700 transition-colors hover:bg-zinc-900 hover:text-white"
            >
              &times;
            </button>
          </div>

          {strictUnassigned.length > 0 && (
            <div className="mb-4">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search unassigned projects by name or client..."
                className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
              />
            </div>
          )}

          {filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 p-8 text-center">
              <p className="text-sm font-semibold text-zinc-900">
                {strictUnassigned.length === 0
                  ? "No unassigned projects remaining"
                  : "No matching unassigned projects"}
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                {strictUnassigned.length === 0
                  ? "Every studio project already has an Account Manager assigned."
                  : "Try a different search term."}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filtered.map((proj) => {
                const count = taskCountByProject.get(proj.id) ?? 0;
                const selectedAccountId = resolveSelectedAccountId(proj);
                const busy = claimingId === proj.id;
                return (
                  <div
                    key={proj.id}
                    className="flex flex-col gap-3 rounded-xl border border-zinc-200/90 bg-white p-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-bold text-zinc-950">{proj.name}</p>
                        <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-zinc-600">
                          {proj.status || "active"}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-zinc-500">
                        {proj.clientName || "No client label"} · {count} task{count === 1 ? "" : "s"}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                      <select
                        aria-label={`Link account for ${proj.name}`}
                        value={selectedAccountId}
                        disabled={busy}
                        onChange={(e) =>
                          setAccountChoiceByProject((prev) => ({
                            ...prev,
                            [proj.id]: e.target.value,
                          }))
                        }
                        className="max-w-[180px] cursor-pointer rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-medium text-zinc-800 focus:border-zinc-900 focus:bg-white focus:outline-none"
                      >
                        <option value="">No linked account</option>
                        {myAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            Link: {acc.name}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleClaim(proj)}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-red-600 disabled:opacity-50"
                      >
                        {busy ? "Claiming…" : "Claim into My Workspace"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-5 flex justify-end border-t border-zinc-100 pt-3.5">
            <button type="button" onClick={onClose} className="brutal-btn-outline">
              Done
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
