import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Activity, AlertTriangle, Monitor, PauseCircle, Siren, Sparkles, Wrench } from "lucide-react";
import AdaptiveLayout from "@/components/adaptive-layout";
import { ProvenancePill } from "@/components/ai-provenance";
import { useToast } from "@/hooks/use-toast";
import { authenticatedRequest, authManager } from "@/lib/auth";
import {
  BriefSection,
  InvestigationSection,
  OutcomeSection,
  SupportSection,
  type IncidentBrief,
  type InvestigationsData,
  type SupportSnapshot,
  PROPOSAL_ACTION_LABEL,
} from "@/components/incident-support";
import { RemoteDesktopSection, remoteReason, type RemoteSessionRow } from "@/components/remote-desktop";

// Kiosk and store incidents (kiosk self-healing POC, phases 2–4).

export interface IncidentRow {
  id: number;
  scope: "kiosk" | "store";
  kiosk_id: number | null;
  parent_incident_id: number | null;
  rule_id: string;
  type: string;
  severity: "critical" | "high" | "warning" | "info";
  status: "correlating" | "open" | "recovering" | "awaiting_approval" | "escalated" | "resolved";
  source: string;
  occurred_offline: boolean;
  title: string;
  details: Record<string, any> | null;
  event_count: number;
  opened_at: string;
  alerted_at: string | null;
  resolved_at: string | null;
  resolution: string | null;
  hold_active: boolean;
  rca_status: string;
  store_number: string | null;
  kiosk_number: string | null;
  child_count: number;
  notifications: Record<string, string>;
}

export interface RecoveryStep {
  id: number;
  seq: number;
  action: string;
  status: string;
  nonce: string | null;
  sent_at: string | null;
  claimed_at: string | null;
  lock_request_id: string | null;
  begin_result: string | null;
  in_flight_at: string | null;
  payment_check: Record<string, any> | null;
  precheck_result: Record<string, any> | null;
  result: string | null;
  result_received_at: string | null;
  late: boolean;
  output: Record<string, any> | null;
}

export interface Approval {
  id: number;
  requested_at: string;
  expires_at: string;
  context: {
    action?: string;
    playbook?: string;
    guards?: string[];
    print_jobs?: { count: number; jobs?: Array<{ id: string; age_sec: number }> } | null;
    source?: string;
    reason?: string;
  } | null;
  decision: string | null;
  decided_at: string | null;
  reason: string | null;
}

export interface RecoveryExecution {
  id: number;
  kind: string;
  status: string;
  skip_reason: string | null;
  attempt: number | null;
  playbook: string | null;
  playbook_action: string | null;
  requested_by: string;
  approved_by_name: string | null;
  requested_by_name: string | null;
  created_at: string;
  finished_at: string | null;
  evidence: Record<string, any> | null;
  approval: Approval | null;
  steps: RecoveryStep[];
}

interface IncidentDetail {
  recovery: RecoveryExecution[];
  incident: IncidentRow & {
    rca: Record<string, any> | null;
    hold_released_at: string | null;
    hold_released_by: string | null;
    brief: IncidentBrief | null;
    brief_status: string;
    confirmed_cause: string | null;
    action_taken: string | null;
    outcome: string | null;
    outcome_at: string | null;
    outcome_by: string | null;
    my_brief_rating: string | null;
  };
  support: SupportSnapshot | null;
  investigations?: InvestigationsData;
  remote_sessions?: RemoteSessionRow[];
  children: IncidentRow[];
  timeline: Array<{ at: string; kind: string; detail: Record<string, any> | null }>;
  notifications: Array<{
    channel: string;
    notification_type: string;
    status: string;
    attempts: number;
    ambiguous: boolean;
    provider_ref: string | null;
    last_error: string | null;
    delivered_at: string | null;
  }>;
}

export const SEVERITY_STYLE: Record<string, string> = {
  critical: "bg-red-600 text-white",
  high: "bg-orange-500 text-white",
  warning: "bg-amber-200 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200",
  info: "bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100",
};

export function SeverityBadge({ severity }: { severity: string }) {
  return <Badge className={`${SEVERITY_STYLE[severity] ?? SEVERITY_STYLE.info} border-0 uppercase`}>{severity}</Badge>;
}

export function duration(fromIso: string, toIso: string | null, now = Date.now()): string {
  const s = Math.max(0, Math.round(((toIso ? new Date(toIso).getTime() : now) - new Date(fromIso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

const STATUS_LABEL: Record<string, string> = {
  correlating: "checking store",
  awaiting_approval: "awaiting approval",
  recovering: "recovering",
  escalated: "escalated",
};
const STATUS_STYLE: Record<string, string> = {
  escalated: "border-0 bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200",
  awaiting_approval: "border-0 bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200",
  recovering: "border-0 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200",
};

function StatusCell({ i }: { i: IncidentRow }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Badge variant={i.status === "resolved" ? "outline" : "secondary"} className={`capitalize ${STATUS_STYLE[i.status] ?? ""}`}>
        {STATUS_LABEL[i.status] ?? i.status}
      </Badge>
      {i.hold_active && (
        <Badge className="border-0 bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200">
          <PauseCircle className="mr-1 h-3 w-3" /> hold
        </Badge>
      )}
      {i.occurred_offline && <Badge variant="outline">while offline</Badge>}
      {i.parent_incident_id && <Badge variant="outline">in store #{i.parent_incident_id}</Badge>}
    </div>
  );
}

const CHANNEL_LABEL: Record<string, string> = { in_app: "In-app", slack: "Slack", pagerduty: "PagerDuty", jira: "Jira" };

function NotificationDots({ n }: { n: Record<string, string> }) {
  const opened = Object.entries(n).filter(([k]) => k.endsWith(":opened"));
  if (opened.length === 0) return <span className="text-muted-foreground">–</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {opened.map(([k, status]) => {
        const channel = k.split(":")[0];
        const color =
          status === "delivered" ? "text-emerald-700 dark:text-emerald-300" : status === "dead" ? "text-red-600" : "text-amber-700 dark:text-amber-300";
        return (
          <span key={k} className={`text-xs ${color}`} title={`${CHANNEL_LABEL[channel] ?? channel}: ${status}`}>
            {CHANNEL_LABEL[channel] ?? channel}
            {status === "delivered" ? " ✓" : status === "dead" ? " ✗" : " …"}
          </span>
        );
      })}
    </div>
  );
}

const TIMELINE_LABEL: Record<string, string> = {
  opened: "Opened",
  alerted: "Alerted",
  notifications_queued: "Notifications queued",
  notification_delivered: "Notification delivered",
  notification_failed: "Notification failed",
  linked_to_store_incident: "Grouped into store incident",
  kiosk_incident_linked: "Kiosk incident grouped here",
  hold_started: "Automatic actions held for this store",
  hold_released: "Hold released",
  resolved: "Resolved",
  severity_raised: "Severity raised",
  rca_attached: "AI suggestion attached",
  recorded_from_backlog: "Recorded from offline backlog",
  recovery_dry_run: "Recovery (dry run)",
  recovery_held: "Recovery held (store hold)",
  recovery_skipped: "Recovery not attempted",
  recovery_not_attempted: "No automatic action",
  recovery_queued: "Recovery command queued",
  recovery_cancelled_by_hold: "Recovery cancelled by store hold",
  approval_requested: "Approval requested",
  approved: "Approved",
  approval_rejected: "Approval rejected",
  approval_superseded: "Approval superseded",
  proposal_made: "AI investigator proposed an action",
  proposal_dry_run: "AI proposal not offered (dry run)",
  proposal_accepted: "AI proposal accepted",
  proposal_declined: "AI proposal declined",
  command_sent: "Signed command sent",
  begin_no_go: "Last check said no-go",
  action_in_flight: "Action running",
  command_result: "Result from the kiosk",
  payment_open_retry: "Payment open: lock released, will retry",
  outcome_unknown: "No result by the deadline",
  escalated: "Escalated",
  escalation_updated: "Escalation updated",
  lock_found_on_startup: "Lock found after agent restart",
  return_to_service_requested: "Return to service requested",
  returned_to_service: "Returned to service",
  return_to_service_failed: "Return to service failed",
  in_flight_action_continues: "Action already running continues",
  in_flight_action_result: "Running action finished",
  replay_rejected_by_agent: "Repeat delivery refused by the kiosk",
  diagnostics_requested: "Diagnostics requested",
  diagnostics_collected: "Diagnostics collected",
  diagnostics_failed: "Diagnostics didn't complete",
  brief_attached: "Incident brief updated",
  outcome_recorded: "Outcome recorded",
  investigation_started: "AI investigation started",
  investigation_finished: "AI investigation finished",
  investigation_stopped: "AI investigation stopped",
  remote_session_requested: "Remote desktop requested",
  remote_session_started: "Remote desktop connected",
  remote_session_ended: "Remote desktop ended",
};

/** Plain-language reasons for skips, holds and escalations. */
export const REASON_LABEL: Record<string, string> = {
  fault_cleared: "the fault had already cleared",
  payment_open: "a payment was open",
  payment_open_timeout: "a payment stayed open for the whole retry window",
  payment_unverified: "the payment state couldn't be verified",
  lock_unconfirmed: "the maintenance lock couldn't be confirmed",
  lock_held_by_other_owner: "someone else holds the maintenance lock",
  payment_source_not_configured: "no payment source is set up on the kiosk",
  kiosk_out_of_service: "the kiosk is out of service until it's returned",
  kiosk_unreachable: "the kiosk is unreachable",
  validation_failed: "the kiosk didn't pass validation after the action",
  outcome_unknown: "no result arrived by the deadline",
  interrupted: "the agent restarted during the command",
  lock_found_on_startup: "a maintenance lock was found after the agent restarted",
  approval_expired: "nobody approved it in time",
  approval_rejected: "an operator rejected it",
  maintenance_window: "the kiosk is in a maintenance window",
  circuit_breaker_open: "the circuit breaker is open (too many recoveries)",
  cooldown: "the playbook ran on this kiosk recently",
  store_hold: "the store is on hold",
  alert_only: "this fault is for store staff; no automatic action",
  not_delivered: "the command never reached the kiosk",
  no_result_by_deadline: "no result arrived by the deadline",
  command_cancelled: "the command was cancelled by a store hold",
  incident_resolved: "the incident had already resolved",
  diagnostics_disabled_on_kiosk: "diagnostics are turned off on this kiosk",
  fault_no_longer_present: "the fault had cleared",
  proposals_switched_off: "proposals were switched off for this incident type",
  investigator_switched_off: "the AI investigator was switched off",
};

export function reasonText(r: string | null | undefined): string {
  if (!r) return "";
  const base = r.replace(/^approval_superseded: /, "").replace(/^begin_no_go:/, "");
  return REASON_LABEL[base] ?? REASON_LABEL[r] ?? r.replace(/_/g, " ");
}

function describeTimeline(kind: string, d: Record<string, any> | null): string {
  if (!d) return "";
  if (kind === "notifications_queued") return `${d.type}: ${(d.channels ?? []).map((c: string) => CHANNEL_LABEL[c] ?? c).join(", ") || "none configured"}`;
  if (kind === "notification_delivered")
    return `${CHANNEL_LABEL[d.channel] ?? d.channel} ${d.type}${d.after_ambiguous_attempt ? " (retry after unclear attempt)" : ""}${d.ref ? ` · ${d.ref}` : ""}`;
  if (kind === "notification_failed") return `${CHANNEL_LABEL[d.channel] ?? d.channel}: ${d.error}`;
  if (kind === "resolved") return d.resolution ?? "";
  if (kind === "linked_to_store_incident") return `store incident #${d.store_incident_id}`;
  if (kind === "kiosk_incident_linked") return `incident #${d.incident_id}`;
  if (kind === "severity_raised") return `${d.from} → ${d.to}`;
  if (kind === "hold_released") return `by ${d.by}`;
  if (kind === "opened") return d.rule ?? "";
  if (["escalated", "recovery_skipped", "recovery_not_attempted", "approval_superseded", "begin_no_go"].includes(kind)) return reasonText(d.reason);
  if (kind === "recovery_dry_run") return `would ${String(d.would ?? "").replace(/^send /, "run ")}`;
  if (kind === "command_result") return `${d.status}${d.reason ? `: ${reasonText(d.reason)}` : ""}${d.late ? " (late)" : ""}`;
  if (kind === "escalation_updated") return d.note ?? "";
  if (kind === "approval_requested") return `${d.playbook ?? ""}${d.source === "investigator" ? " · proposed by the AI investigator" : ""}`;
  if (kind === "recovery_queued") return d.playbook ?? "";
  if (kind === "proposal_made") return `${PROPOSAL_ACTION_LABEL[d.action] ?? d.action}${d.status === "approval_requested" ? ": approval requested" : d.status === "advice" ? "" : `: not offered${d.reason ? ` (${String(d.reason).replace(/_/g, " ")})` : ""}`}`;
  if (kind === "proposal_dry_run") return `${PROPOSAL_ACTION_LABEL[d.action] ?? d.action} via ${d.playbook}`;
  if (kind === "approved" && d.source === "investigator") return "AI proposal";
  if (kind === "outcome_unknown") return d.action_may_have_run ? "the action may have run" : "the action didn't start";
  if (kind === "diagnostics_failed") return reasonText(d.reason);
  if (kind === "diagnostics_requested") return d.kiosk_online === false ? "kiosk offline" : "";
  if (kind === "brief_attached") return `${d.source === "rules" ? "rules" : d.source}${d.confidence ? `, ${d.confidence} confidence` : ""}${d.dropped_claims ? `, ${d.dropped_claims} uncited claim(s) dropped` : ""}`;
  if (kind === "remote_session_requested") return `#${d.session_id} by ${d.by}: “${d.reason}”`;
  if (kind === "remote_session_started")
    return `#${d.session_id}${d.lock_request_id ? ` · payments locked${d.payment ? `, payment ${d.payment}` : ""}` : " · no payment source on the kiosk, so no payment lock"}`;
  if (kind === "remote_session_ended")
    return `#${d.session_id} ${d.status}${d.reason ? `: ${remoteReason(d.reason)}` : ""}${d.health_check === false ? " · health check failed" : d.health_check ? " · health check passed" : ""}`;
  if (kind === "investigation_finished") return d.classification ? `${d.classification}: see AI investigation` : "";
  if (kind === "investigation_stopped") return String(d.reason ?? d.status ?? "").replace(/_/g, " ");
  if (kind === "outcome_recorded") return `${String(d.outcome ?? "").replace(/_/g, " ")} · by ${d.by}`;
  return "";
}

const GOOD = "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200";
const BAD = "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200";
const EXEC_STYLE: Record<string, string> = {
  recovered: GOOD,
  recovered_late: GOOD,
  returned: GOOD,
  failed: BAD,
  failed_late: BAD,
  outcome_unknown: BAD,
  interrupted: BAD,
  rejected: BAD,
  pending_approval: "bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200",
};

/** Approve or reject a pending recovery. Approval never relaxes a safeguard (plan §5 rule 7). */
export function ApprovalActions({ approval, showJobs = true }: { approval: Approval; showJobs?: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: (verb: "approve" | "reject") => authenticatedRequest("POST", `/api/recovery/approvals/${approval.id}/${verb}`, {}),
    onSuccess: (_d, verb) => {
      toast({ title: verb === "approve" ? "Approved: the command goes to the kiosk" : "Rejected: nothing will run" });
      queryClient.invalidateQueries({ queryKey: ["/api/incidents"] });
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/approvals"] });
    },
    onError: (e: Error) => {
      toast({ title: "Nothing was sent", description: e.message, variant: "destructive" });
      queryClient.invalidateQueries({ queryKey: ["/api/incidents"] });
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/approvals"] });
    },
  });
  const jobs = approval.context?.print_jobs?.jobs ?? [];
  return (
    <div className="space-y-2">
      {showJobs && jobs.length > 0 && (
        <div className="text-sm">
          <p className="font-medium">Print jobs that would be cleared ({approval.context?.print_jobs?.count ?? jobs.length})</p>
          <ul className="mt-1 space-y-0.5 font-mono text-xs">
            {jobs.map((j) => (
              <li key={j.id}>
                {j.id} · waiting {j.age_sec} s
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate("approve")}>
          Approve
        </Button>
        <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate("reject")}>
          Reject
        </Button>
        <span className="text-xs text-muted-foreground">expires {new Date(approval.expires_at).toLocaleTimeString()}</span>
      </div>
    </div>
  );
}

/** What the kiosk checked for one command, in order (plan §3). */
function StepTrail({ s }: { s: RecoveryStep }) {
  const out = s.output ?? {};
  const items: Array<[string, string]> = [];
  if (s.sent_at) items.push(["Sent", `${new Date(s.sent_at).toLocaleTimeString()} · signed, single use`]);
  if (s.precheck_result || out.precheck) items.push(["Re-check on the kiosk", out.reason === "fault_cleared" ? "fault gone" : "fault still present"]);
  if (s.lock_request_id || out.lock) items.push(["Maintenance lock", out.lock?.state_after ?? "taken"]);
  if (s.payment_check)
    items.push([
      "Payment source",
      `${s.payment_check.state ?? s.payment_check.error ?? "?"}${s.payment_check.open_transactions ? ` (${s.payment_check.open_transactions} open)` : ""}`,
    ]);
  if (s.begin_result) items.push(["Last check (begin)", s.begin_result === "go" ? "go" : `no-go: ${reasonText(s.begin_result.replace(/^no_go:/, ""))}`]);
  if (out.action_output) items.push(["Action", out.action_output]);
  if (out.validation) items.push(["Validation", out.validation.ok ? "passed" : "failed"]);
  if (s.result) items.push(["Result", `${s.result.split(":")[0]}${s.late ? " (late)" : ""}${out.reason ? ` · ${reasonText(out.reason)}` : ""}`]);
  else if (s.status === "outcome_unknown") items.push(["Result", "none by the deadline"]);
  else if (s.status !== "done") items.push(["Status", s.status.replace(/_/g, " ")]);
  return (
    <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-0.5 text-xs">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function RecoverySection({ executions, isAdmin }: { executions: RecoveryExecution[]; isAdmin: boolean }) {
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1 text-sm font-semibold">
        <Wrench className="h-4 w-4" /> Recovery
      </h3>
      <ul className="space-y-3">
        {executions.map((x) => (
          <li key={x.id} className="rounded-md border p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge className={`border-0 ${EXEC_STYLE[x.status] ?? "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"}`}>
                {x.status.replace(/_/g, " ")}
              </Badge>
              <span className="font-medium">{x.kind === "return_to_service" ? "Return to service" : x.playbook}</span>
              {x.kind === "proposal" && <ProvenancePill kind="ai" label="Proposed by AI" className="align-middle" />}
              {x.attempt ? <span className="text-xs text-muted-foreground">attempt {x.attempt}</span> : null}
            </div>
            {x.kind === "proposal" && x.evidence?.reason && <p className="mt-1 text-sm">{String(x.evidence.reason)}</p>}
            {x.skip_reason && <p className="mt-1 text-sm text-muted-foreground">Because {reasonText(x.skip_reason)}.</p>}
            {x.status === "dry_run" && x.evidence?.would && (
              <p className="mt-1 text-sm text-muted-foreground">
                Dry run: would {String(x.evidence.would).replace(/^send /, "run ")}. Nothing was sent.
              </p>
            )}
            {x.approved_by_name && <p className="mt-1 text-xs text-muted-foreground">Approved by {x.approved_by_name}</p>}
            {x.requested_by_name && x.kind === "return_to_service" && (
              <p className="mt-1 text-xs text-muted-foreground">Requested by {x.requested_by_name}</p>
            )}
            {x.approval && !x.approval.decision && x.status === "pending_approval" && (
              <div className="mt-2">
                {isAdmin ? <ApprovalActions approval={x.approval} /> : <p className="text-sm text-muted-foreground">Waiting for an admin to approve.</p>}
              </div>
            )}
            {x.approval?.decision && x.approval.decision !== "approved" && (
              <p className="mt-1 text-xs text-muted-foreground">
                Approval {x.approval.decision}
                {x.approval.reason ? ` · ${x.approval.reason}` : ""}
              </p>
            )}
            {x.steps.length > 0 && (
              <div className="mt-2 space-y-2 border-t pt-2">
                {x.steps.map((s) => (
                  <StepTrail key={s.id} s={s} />
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Timeline entries written by an AI model, shown in violet. */
const AI_TIMELINE = new Set(["investigation_started", "investigation_finished", "investigation_stopped", "proposal_made", "proposal_dry_run"]);
const TIMELINE_DOT: Record<string, string> = {
  opened: "bg-red-500",
  escalated: "bg-red-500",
  resolved: "bg-emerald-500",
  returned_to_service: "bg-emerald-500",
  approved: "bg-sky-500",
  command_sent: "bg-sky-500",
  command_result: "bg-sky-500",
};

function evidenceValue(v: unknown): string {
  if (v === null || v === undefined) return "–";
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ") : "none";
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k.replace(/_/g, " ")}: ${typeof x === "object" ? JSON.stringify(x) : String(x)}`).join(" · ");
  if (typeof v === "boolean") return v ? "yes" : "no";
  return String(v);
}

function IncidentSheet({ id, onClose }: { id: number | null; onClose: () => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const user = authManager.getUser();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";

  const { data, isLoading } = useQuery<IncidentDetail>({
    queryKey: ["/api/incidents", id],
    queryFn: () => authenticatedRequest("GET", `/api/incidents/${id}`),
    enabled: id !== null,
    refetchInterval: 5000,
  });

  const release = useMutation({
    mutationFn: () => authenticatedRequest("POST", `/api/incidents/${id}/release-hold`),
    onSuccess: () => {
      toast({ title: "Hold released" });
      queryClient.invalidateQueries({ queryKey: ["/api/incidents"] });
    },
    onError: (e: Error) => toast({ title: "Couldn't release hold", description: e.message, variant: "destructive" }),
  });

  const [tab, setTab] = useState("summary");
  useEffect(() => setTab("summary"), [id]);

  const inc = data?.incident;
  const evidence = inc?.details
    ? Object.entries(inc.details).filter(([k]) => !["recent_lines", "escalation", "escalation_update"].includes(k))
    : [];

  return (
    <Sheet open={id !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        {isLoading || !inc ? (
          <>
            <SheetTitle className="sr-only">Incident</SheetTitle>
            <p className="text-sm text-muted-foreground">Loading…</p>
          </>
        ) : (
          <div className="space-y-6">
            <SheetHeader>
              <div className="flex items-center gap-2">
                <SeverityBadge severity={inc.severity} />
                <span className="text-sm text-muted-foreground">#{inc.id}</span>
              </div>
              <SheetTitle className="text-left">{inc.title}</SheetTitle>
              <SheetDescription className="text-left">
                {inc.scope === "store" ? `Store ${inc.store_number}` : `Store ${inc.store_number ?? "–"} · kiosk ${inc.kiosk_number}`} · opened{" "}
                {new Date(inc.opened_at).toLocaleString()} · {inc.resolved_at ? `resolved after ${duration(inc.opened_at, inc.resolved_at)}` : `open for ${duration(inc.opened_at, null)}`}
              </SheetDescription>
              <StatusCell i={inc} />
            </SheetHeader>

            {inc.scope === "store" && inc.hold_active && (
              <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-sm dark:border-purple-900 dark:bg-purple-950/40">
                <p className="font-medium">Automatic actions are on hold in this store.</p>
                <p className="mt-1 text-muted-foreground">
                  Several kiosks show the same fault, so the cause is probably shared. The hold ends when every kiosk recovers, or when you release it.
                </p>
                {isAdmin && (
                  <Button size="sm" variant="outline" className="mt-2" disabled={release.isPending} onClick={() => release.mutate()}>
                    Release hold
                  </Button>
                )}
              </div>
            )}
            {inc.status === "escalated" && inc.details?.escalation && (
              <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm dark:border-red-900 dark:bg-red-950/40">
                <p className="font-medium">Escalated: a person needs to look at this.</p>
                <p className="mt-1 text-muted-foreground">Automatic recovery stopped because {reasonText(inc.details.escalation.reason)}.</p>
                {inc.details.escalation_update?.note && <p className="mt-1">{inc.details.escalation_update.note}</p>}
              </div>
            )}

            <Tabs value={tab} onValueChange={setTab}>
              <TabsList className="grid w-full grid-cols-3">
                <TabsTrigger value="summary" className="gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300" /> Summary
                </TabsTrigger>
                <TabsTrigger value="kiosk" className="gap-1.5">
                  <Monitor className="h-3.5 w-3.5" /> {inc.scope === "store" ? "Store" : "Kiosk"}
                </TabsTrigger>
                <TabsTrigger value="activity" className="gap-1.5">
                  <Activity className="h-3.5 w-3.5" /> Activity
                  <span className="rounded-full bg-muted px-1.5 text-[10px] tabular-nums text-muted-foreground">{data!.timeline.length}</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="summary" className="mt-4 space-y-5">
                <BriefSection incidentId={inc.id} brief={inc.brief} status={inc.brief_status} legacyRca={inc.rca} resolved={!!inc.resolved_at} myRating={inc.my_brief_rating} />
                <InvestigationSection incidentId={inc.id} data={data!.investigations} resolved={!!inc.resolved_at} />
                {(data!.recovery ?? []).length > 0 && <RecoverySection executions={data!.recovery} isAdmin={isAdmin} />}
                <OutcomeSection
                  incidentId={inc.id}
                  recorded={{ confirmed_cause: inc.confirmed_cause, action_taken: inc.action_taken, outcome: inc.outcome, outcome_at: inc.outcome_at, outcome_by: inc.outcome_by }}
                />
                {inc.hold_released_at && (
                  <p className="text-sm text-muted-foreground">
                    Hold released by {inc.hold_released_by ?? "an operator"} at {new Date(inc.hold_released_at).toLocaleString()}.
                  </p>
                )}
              </TabsContent>

              <TabsContent value="kiosk" className="mt-4 space-y-5">
                <SupportSection incidentId={inc.id} support={data!.support} resolved={!!inc.resolved_at} />

                {inc.scope !== "store" && (
                  <RemoteDesktopSection incidentId={inc.id} kioskNumber={inc.kiosk_number} resolved={!!inc.resolved_at} sessions={data!.remote_sessions} />
                )}

                {(inc.details?.recent_lines?.length ?? 0) > 0 && (
                  <section>
                    <h3 className="mb-2 text-sm font-semibold">Latest app errors ({inc.event_count})</h3>
                    <ul className="space-y-1 rounded-md bg-muted p-2 font-mono text-xs">
                      {(inc.details!.recent_lines as string[]).map((l, idx) => (
                        <li key={idx} className="break-words">{l}</li>
                      ))}
                    </ul>
                  </section>
                )}

                {evidence.length > 0 && (
                  <section>
                    <h3 className="mb-2 text-sm font-semibold">What the rule saw</h3>
                    <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 rounded-md border p-3 text-sm">
                      {evidence.map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="text-muted-foreground">{k.replace(/_/g, " ")}</dt>
                          <dd className="break-words">{evidenceValue(v)}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}

                {data!.children.length > 0 && (
                  <section>
                    <h3 className="mb-2 text-sm font-semibold">Kiosk incidents in this store incident</h3>
                    <ul className="space-y-1 text-sm">
                      {data!.children.map((c) => (
                        <li key={c.id} className="flex items-center justify-between gap-2">
                          <span>{c.title}</span>
                          <Badge variant={c.resolved_at ? "outline" : "secondary"}>{c.resolved_at ? "resolved" : c.status}</Badge>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </TabsContent>

              <TabsContent value="activity" className="mt-4 space-y-5">
                <section>
                  <h3 className="mb-2 text-sm font-semibold">Timeline</h3>
                  <ol className="relative ml-2 space-y-2 border-l pl-4 text-sm">
                    {data!.timeline.map((t, idx) => {
                      const desc = describeTimeline(t.kind, t.detail);
                      const ai = AI_TIMELINE.has(t.kind) || (t.kind === "brief_attached" && t.detail?.source && t.detail.source !== "rules");
                      return (
                        <li key={idx} className="relative">
                          <span className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-background ${ai ? "bg-violet-500" : TIMELINE_DOT[t.kind] ?? "bg-slate-400"}`} />
                          <span className="mr-2 tabular-nums text-xs text-muted-foreground">{new Date(t.at).toLocaleTimeString()}</span>
                          <span className={ai ? "text-violet-700 dark:text-violet-300" : ""}>{TIMELINE_LABEL[t.kind] ?? t.kind}</span>
                          {desc && <span className="text-muted-foreground"> · {desc}</span>}
                        </li>
                      );
                    })}
                  </ol>
                </section>

                <section>
                  <h3 className="mb-2 text-sm font-semibold">Notifications</h3>
                  {data!.notifications.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {inc.parent_incident_id ? "None: the store incident alerted once for all kiosks." : inc.alerted_at ? "No channel configured." : "None sent."}
                    </p>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Channel</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right">Tries</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data!.notifications.map((n, idx) => (
                          <TableRow key={idx}>
                            <TableCell>{CHANNEL_LABEL[n.channel] ?? n.channel}</TableCell>
                            <TableCell>{n.notification_type}</TableCell>
                            <TableCell>
                              {n.status}
                              {n.provider_ref && n.provider_ref !== "webhook" && <span className="text-xs text-muted-foreground"> · {n.provider_ref}</span>}
                              {n.last_error && n.status !== "delivered" && <div className="text-xs text-red-600">{n.last_error}</div>}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{n.attempts}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </section>
              </TabsContent>
            </Tabs>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

interface PendingApproval extends Approval {
  incident_id: number;
  kind: string;
  playbook: string;
  title: string;
  severity: string;
  kiosk_id: number;
  kiosk_number: string;
  store_number: string | null;
}

/** The in-app approval inbox (plan §5 rule 7). */
function ApprovalsInbox({ onOpen }: { onOpen: (id: number) => void }) {
  const user = authManager.getUser();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const { data } = useQuery<{ approvals: PendingApproval[] }>({
    queryKey: ["/api/recovery/approvals"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/approvals?status=pending"),
    refetchInterval: 5000,
  });
  const approvals = data?.approvals ?? [];
  if (approvals.length === 0) return null;
  return (
    <Card className="border-blue-200 dark:border-blue-900">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Wrench className="h-5 w-5" /> Waiting for approval ({approvals.length})
        </CardTitle>
        <CardDescription>
          Approving sends a signed command. The kiosk still re-checks the fault, takes the maintenance lock and checks for an open payment before it acts.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {approvals.map((a) => (
            <li key={a.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <SeverityBadge severity={a.severity} />
                  <button className="truncate text-left font-medium hover:underline" onClick={() => onOpen(a.incident_id)}>
                    {a.title}
                  </button>
                </div>
                <p className="text-sm text-muted-foreground">
                  {a.playbook} · store {a.store_number ?? "–"} · asked {new Date(a.requested_at).toLocaleTimeString()}
                </p>
                {a.kind === "proposal" && <ProvenancePill kind="ai" label="Proposed by the AI investigator" className="w-fit" />}
                {a.kind === "proposal" && a.context?.reason && <p className="text-sm">{String(a.context.reason)}</p>}
              </div>
              {isAdmin ? <ApprovalActions approval={a} /> : <span className="text-sm text-muted-foreground">An admin must approve</span>}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export default function IncidentsPage() {
  const [filter, setFilter] = useState<"active" | "all">("active");
  const [selected, setSelected] = useState<number | null>(null);

  // Notification links open /incidents?id=N.
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get("id"));
    if (Number.isInteger(id) && id > 0) setSelected(id);
  }, []);

  const { data, isLoading, error } = useQuery<{ incidents: IncidentRow[]; active_by_severity: Record<string, number> }>({
    queryKey: ["/api/incidents", "list", filter],
    queryFn: () => authenticatedRequest("GET", `/api/incidents?status=${filter}&limit=200`),
    refetchInterval: 5000,
  });

  const incidents = data?.incidents ?? [];
  // Kiosk incidents grouped under a store incident are shown inside it.
  const rows = useMemo(() => incidents.filter((i) => !i.parent_incident_id || filter === "all"), [incidents, filter]);
  const counts = data?.active_by_severity ?? {};

  return (
    <AdaptiveLayout title="Incidents" subtitle="Faults detected on kiosks, grouped by store">
      <div className="container mx-auto space-y-6 p-6">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {(["critical", "high", "warning", "info"] as const).map((s) => (
            <Card key={s}>
              <CardContent className="flex items-center justify-between p-4">
                <span className="text-sm capitalize text-muted-foreground">{s}</span>
                <span className="text-2xl font-semibold tabular-nums">{counts[s] ?? 0}</span>
              </CardContent>
            </Card>
          ))}
        </div>

        <ApprovalsInbox onOpen={setSelected} />

        <Card>
          <CardHeader className="flex flex-row items-start justify-between space-y-0">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Siren className="h-5 w-5" /> Incidents
              </CardTitle>
              <CardDescription>
                One incident per kiosk and fault. When half a store's kiosks (at least 2) share a fault within 5 minutes, they're grouped into one store incident and automatic actions there are held.
              </CardDescription>
            </div>
            <Tabs value={filter} onValueChange={(v) => setFilter(v as "active" | "all")}>
              <TabsList>
                <TabsTrigger value="active">Active</TabsTrigger>
                <TabsTrigger value="all">All</TabsTrigger>
              </TabsList>
            </Tabs>
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : error ? (
              <p className="text-sm text-destructive">Couldn't load incidents: {(error as Error).message}</p>
            ) : rows.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <AlertTriangle className="h-4 w-4" /> {filter === "active" ? "No active incidents." : "No incidents yet."}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <Table className="whitespace-nowrap">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Severity</TableHead>
                      <TableHead>Incident</TableHead>
                      <TableHead>Store</TableHead>
                      <TableHead>Kiosk</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Opened</TableHead>
                      <TableHead>Duration</TableHead>
                      <TableHead>Notified</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((i) => (
                      <TableRow key={i.id} className="cursor-pointer" onClick={() => setSelected(i.id)}>
                        <TableCell><SeverityBadge severity={i.severity} /></TableCell>
                        <TableCell className="max-w-[22rem] truncate font-medium" title={i.title}>{i.title}</TableCell>
                        <TableCell>{i.store_number ?? "–"}</TableCell>
                        <TableCell>
                          {i.scope === "store" ? (
                            `${i.child_count} kiosks`
                          ) : i.kiosk_id ? (
                            <Link href={`/fleet/${i.kiosk_id}`} onClick={(e) => e.stopPropagation()} className="underline-offset-2 hover:underline">
                              {i.kiosk_number}
                            </Link>
                          ) : (
                            "–"
                          )}
                        </TableCell>
                        <TableCell><StatusCell i={i} /></TableCell>
                        <TableCell>{new Date(i.opened_at).toLocaleString()}</TableCell>
                        <TableCell className="tabular-nums">{duration(i.opened_at, i.resolved_at)}</TableCell>
                        <TableCell><NotificationDots n={i.notifications} /></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <IncidentSheet id={selected} onClose={() => setSelected(null)} />
    </AdaptiveLayout>
  );
}
