"use client";

import { useEffect } from "react";
import Link from "next/link";

export default function AdminErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[MFT Admin ErrorBoundary]", error);
  }, [error]);

  return (
    <div className="mx-auto flex min-h-[60vh] max-w-xl items-center justify-center px-4 py-12">
      <div className="ui-card w-full space-y-4 border-red-200/80 p-6 text-center shadow-lg">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-red-50 text-red-600">
          <svg
            className="h-6 w-6"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
            />
          </svg>
        </div>

        <div className="space-y-1.5">
          <p className="font-code text-[10px] font-bold uppercase tracking-wider text-red-600">
            MFT Studio Admin · Recovery
          </p>
          <h2 className="text-lg font-bold text-zinc-950">
            Something went wrong loading this view
          </h2>
          <p className="text-xs leading-relaxed text-zinc-500">
            {error?.message || "An unexpected client-side error occurred while rendering this section."}
          </p>
          {error?.digest && (
            <p className="font-code text-[10px] text-zinc-400">Error ref: {error.digest}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700"
          >
            <span>Try Again</span>
          </button>
          <Link
            href="/admin/workspace"
            className="brutal-btn-outline px-4 py-2 text-xs"
          >
            Back to Workspace
          </Link>
        </div>
      </div>
    </div>
  );
}
