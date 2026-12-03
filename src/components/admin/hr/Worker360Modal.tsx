"use client";

import Worker360Drawer from "@/components/admin/hr/Worker360Drawer";
import type { HrSettings } from "@/lib/admin/hrReports";
import type { Worker } from "@/lib/admin/hrPageTypes";

interface Props {
  worker: Worker;
  isLiveOnline?: boolean;
  settings: HrSettings;
  adminEmail: string;
  onClose: () => void;
  onOpenPayslip: (w: Worker) => void;
}

/** Backwards-compatible wrapper rendering the unified `Worker360Drawer`. */
export default function Worker360Modal(props: Props) {
  return <Worker360Drawer {...props} />;
}
