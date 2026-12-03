import type { AdminRole } from "@/lib/admin/nav";

export type AdminAiMessageRole = "user" | "assistant";

export type AdminAiDialect = "ar-EG" | "ar-SA" | "en-US";

export interface AdminAiHistoryTurn {
  role: AdminAiMessageRole;
  content: string;
}

export interface AdminAiChatRequest {
  message: string;
  history?: AdminAiHistoryTurn[];
  pathname?: string;
  dialect?: AdminAiDialect;
  voiceMode?: boolean;
}

export interface AdminAiAction {
  label: string;
  href: string;
  kind?: "navigate" | "filter";
}

export interface AdminAiCreateTaskDraft {
  type: "create_task";
  title: string;
  description: string;
  department: string;
  priority: "low" | "medium" | "high" | "urgent";
  dueDate?: string;
  workerIds?: string[];
  assignedTo?: string[];
  assignedWorkerNames?: string[];
  projectId?: string;
  projectName?: string;
  accountId?: string;
  accountName?: string;
  briefItems?: Array<{ title: string; link?: string; description?: string }>;
  subtasks?: string[];
}

export interface AdminAiUpdateTaskDraft {
  type: "update_task";
  action: "status" | "approve" | "reject" | "reassign";
  taskId: string;
  taskTitle?: string;
  status?: "assigned" | "in-progress" | "edit" | "pending-approval" | "completed";
  assignedTo?: string[];
  assignedWorkerNames?: string[];
  rejectionReason?: string;
}

export interface AdminAiCreateProjectDraft {
  type: "create_project";
  name: string;
  clientName?: string;
  description?: string;
  status?: "active" | "on-hold" | "completed";
  accountId?: string;
  accountName?: string;
  accountManagerEmails?: string[];
}

export interface AdminAiCreateWorkspaceAccountDraft {
  type: "create_workspace_account";
  name: string;
  industry?: string;
  status?: "active" | "onboarding" | "paused" | "archived";
  priority?: "high" | "normal" | "low";
  ownerEmail?: string;
  notes?: string;
  services?: string[];
}

export interface AdminAiAssignProjectAmDraft {
  type: "assign_project_am";
  projectId: string;
  projectName?: string;
  accountManagerEmails: string[];
}

export interface AdminAiReviewExceptionDraft {
  type: "review_exception";
  exceptionId: string;
  decision: "approved" | "rejected";
  workerId?: string;
  workerName?: string;
  exceptionType?: string;
  exceptionDate?: string;
  reviewNote?: string;
}

export interface AdminAiReviewWorkerDraft {
  type: "review_worker";
  workerId: string;
  decision: "approved" | "rejected";
  workerName?: string;
  department?: string;
}

export interface AdminAiSendHrAlertDraft {
  type: "send_hr_alert";
  title: string;
  message: string;
  alertType: string;
  priority: "low" | "medium" | "high";
  recipient: "all" | "department" | "individual";
  department?: string;
  workerIds?: string[];
}

export type AdminAiReportType =
  | "attendance"
  | "payroll"
  | "exceptions_reimbursements"
  | "projects_tasks"
  | "am_workload"
  | "executive_overview"
  | "worker_scorecard"
  | "client_leads_portals";

export type AdminAiReportPeriod = "today" | "week" | "cycle" | "month" | "all";

export interface AdminAiGenerateReportDraft {
  type: "generate_report";
  reportType: AdminAiReportType;
  title?: string;
  period?: AdminAiReportPeriod;
  lastDays?: number;
  startDate?: string;
  endDate?: string;
  filterAmEmail?: string;
  filterProjectId?: string;
  filterWorkerId?: string;
}

export interface AdminAiClientReplyDraft {
  type: "client_reply_draft";
  subject: string;
  body: string;
  language: "ar" | "en";
}

export interface AdminAiHrNoticeDraft {
  type: "hr_notice_draft";
  title: string;
  body: string;
  policyClause?: string;
  language: "ar" | "en";
}

export interface AdminAiReviewReimbursementDraft {
  type: "review_reimbursement";
  reimbursementId: string;
  decision: "approve_quote" | "approve_final" | "reject";
  workerId?: string;
  workerName?: string;
  reimbursementType?: "outdoor" | "purchase";
  stage?: string;
  amount?: number;
  payoutMethod?: "payroll" | "instant_transfer";
  purpose?: string;
  note?: string;
}

export interface AdminAiEditTaskDetailsDraft {
  type: "edit_task_details";
  taskId: string;
  taskTitle?: string;
  dueDate?: string;
  priority?: "low" | "medium" | "high" | "urgent";
  description?: string;
  appendBriefItems?: Array<{ title: string; link?: string; description?: string }>;
  sherifEditNote?: string;
  sherifEditFileName?: string;
  sherifEditFileLink?: string;
  comment?: string;
}

export interface AdminAiAddPayrollAdjustmentDraft {
  type: "add_payroll_adjustment";
  workerId: string;
  workerName?: string;
  adjustmentType: "bonus" | "deduction" | "advance" | "allowance";
  amount: number;
  date?: string;
  reason: string;
}

export type AdminAiDraft =
  | AdminAiCreateTaskDraft
  | AdminAiUpdateTaskDraft
  | AdminAiCreateProjectDraft
  | AdminAiCreateWorkspaceAccountDraft
  | AdminAiAssignProjectAmDraft
  | AdminAiReviewExceptionDraft
  | AdminAiReviewWorkerDraft
  | AdminAiSendHrAlertDraft
  | AdminAiGenerateReportDraft
  | AdminAiClientReplyDraft
  | AdminAiHrNoticeDraft
  | AdminAiReviewReimbursementDraft
  | AdminAiEditTaskDetailsDraft
  | AdminAiAddPayrollAdjustmentDraft;

export interface AdminAiProviderInfo {
  id: "custom" | "opencode" | "groq" | "gemini" | "openrouter";
  label: string;
  configured: boolean;
  defaultModel: string;
  freeSignupUrl?: string;
}

export interface AdminAiStatusResponse {
  ok: true;
  role: AdminRole;
  providers: AdminAiProviderInfo[];
  activeProvider: string;
  localFallbackReady: true;
}

export interface AdminAiToolCallDiagnostic {
  name: string;
  args: Record<string, unknown>;
}

export interface AdminAiChatDiagnostics {
  latencyMs: number;
  toolCalls: AdminAiToolCallDiagnostic[];
}

export interface AdminAiChatResponse {
  ok: true;
  reply: string;
  provider: string;
  model: string;
  mode: "llm" | "local";
  role: AdminRole;
  actions: AdminAiAction[];
  draft?: AdminAiDraft | null;
  drafts?: AdminAiDraft[];
  diagnostics?: AdminAiChatDiagnostics;
  setupHint?: boolean;
}
