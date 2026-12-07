import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BookOpen, FlaskConical, KeyRound, Search, ShieldCheck, Wrench } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import AdaptiveLayout from "@/components/adaptive-layout";
import { RemoteDesktopSwitchCard } from "@/components/remote-desktop";
import { useToast } from "@/hooks/use-toast";
import { authenticatedRequest, authManager } from "@/lib/auth";

// Playbook editor v0 (kiosk self-healing POC, plan §6 phase 3).

interface Playbook {
  id: number;
  name: string;
  incident_type: string;
  scenario: string | null;
  action: string;
  approval_mode: "auto" | "approval" | "never";
  requires_payment_lock: boolean;
  correlation_delay_sec: number;
  max_attempts: number;
  cooldown_sec: number;
  result_timeout_sec: number;
  approval_timeout_min: number;
  payment_retry_sec: number;
  enabled: boolean;
  dry_run: boolean;
  updated_at: string;
  updated_by_name: string | null;
  runs_7d: number;
}

type Editable = Pick<
  Playbook,
  | "enabled"
  | "dry_run"
  | "approval_mode"
  | "requires_payment_lock"
  | "correlation_delay_sec"
  | "cooldown_sec"
  | "result_timeout_sec"
  | "approval_timeout_min"
  | "payment_retry_sec"
>;

const EDITABLE: Array<keyof Editable> = [
  "enabled",
  "dry_run",
  "approval_mode",
  "requires_payment_lock",
  "correlation_delay_sec",
  "cooldown_sec",
  "result_timeout_sec",
  "approval_timeout_min",
  "payment_retry_sec",
];

const MODE_LABEL: Record<string, string> = { auto: "Automatic", approval: "Needs approval", never: "Alert only" };
const ACTION_LABEL: Record<string, string> = {
  restart_app: "Restart the kiosk app",
  restart_spooler: "Restart the print spooler",
  clear_print_queue: "Clear the print queue",
  none: "No action",
};

const NUMBERS: Array<{ key: keyof Editable; label: string; unit: string; help: string }> = [
  { key: "correlation_delay_sec", label: "Correlation delay", unit: "s", help: "Wait for other kiosks in the store before acting" },
  { key: "cooldown_sec", label: "Cooldown", unit: "s", help: "Minimum gap between runs on one kiosk" },
  { key: "result_timeout_sec", label: "Result deadline", unit: "s", help: "No result by then → outcome unknown, escalate" },
  { key: "approval_timeout_min", label: "Approval expires", unit: "min", help: "Unanswered approvals escalate" },
  { key: "payment_retry_sec", label: "Payment retry window", unit: "s", help: "How long to wait for an open payment" },
];

function PlaybookCard({ p, isAdmin }: { p: Playbook; isAdmin: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Editable>(p);
  useEffect(() => setDraft(p), [p]);
  const changed = EDITABLE.filter((k) => draft[k] !== p[k]);
  const save = useMutation({
    mutationFn: () =>
      authenticatedRequest("PATCH", `/api/recovery/playbooks/${p.id}`, Object.fromEntries(changed.map((k) => [k, draft[k]]))),
    onSuccess: () => {
      toast({ title: `Saved: ${p.name}` });
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/playbooks"] });
    },
    onError: (e: Error) => toast({ title: "Not saved", description: e.message, variant: "destructive" }),
  });
  const set = <K extends keyof Editable>(k: K, v: Editable[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const restarts = p.action !== "none";

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base">
            {p.scenario ? `${p.scenario} · ` : ""}
            {p.name}
          </CardTitle>
          <CardDescription>
            When: {p.incident_type.replace(/_/g, " ")} · Action: {ACTION_LABEL[p.action] ?? p.action} · {p.runs_7d} decision(s) in 7 days
          </CardDescription>
        </div>
        <div className="flex flex-wrap justify-end gap-1">
          {!p.enabled ? (
            <Badge variant="outline">Off</Badge>
          ) : p.dry_run ? (
            <Badge className="border-0 bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100">Dry run</Badge>
          ) : (
            <Badge className="border-0 bg-emerald-600 text-white">Live</Badge>
          )}
          <Badge variant="secondary">{MODE_LABEL[p.approval_mode]}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex items-center justify-between gap-2 rounded-md border p-3 text-sm">
            <span>Enabled</span>
            <Switch checked={draft.enabled} disabled={!isAdmin} onCheckedChange={(v) => set("enabled", v)} />
          </label>
          <label className="flex items-center justify-between gap-2 rounded-md border p-3 text-sm">
            <span title="Record what it would do, send nothing">Dry run</span>
            <Switch checked={draft.dry_run} disabled={!isAdmin} onCheckedChange={(v) => set("dry_run", v)} />
          </label>
          <div className="space-y-1 text-sm">
            <Label>Mode</Label>
            <Select value={draft.approval_mode} disabled={!isAdmin} onValueChange={(v) => set("approval_mode", v as Editable["approval_mode"])}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(restarts ? ["auto", "approval", "never"] : ["never"]).map((m) => (
                  <SelectItem key={m} value={m}>
                    {MODE_LABEL[m]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2 rounded-md border p-3 text-sm" title="Maintenance lock and independent payment check">
            <ShieldCheck className="h-4 w-4 shrink-0" />
            <span>
              Payment safeguard: <strong>{draft.requires_payment_lock ? "on" : "off"}</strong>
              {restarts && <span className="block text-xs text-muted-foreground">Required for any restart</span>}
            </span>
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
          {NUMBERS.map((n) => (
            <div key={n.key} className="space-y-1 text-sm">
              <Label htmlFor={`${p.id}-${n.key}`}>
                {n.label} ({n.unit})
              </Label>
              <Input
                id={`${p.id}-${n.key}`}
                type="number"
                min={0}
                value={String(draft[n.key])}
                disabled={!isAdmin}
                onChange={(e) => set(n.key, Number(e.target.value) as never)}
              />
              <p className="text-xs text-muted-foreground">{n.help}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            One attempt per incident (fixed for the POC). Last changed {new Date(p.updated_at).toLocaleString()}
            {p.updated_by_name ? ` by ${p.updated_by_name}` : ""}.
          </span>
          {isAdmin && (
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={changed.length === 0 || save.isPending} onClick={() => setDraft(p)}>
                Undo
              </Button>
              <Button size="sm" disabled={changed.length === 0 || save.isPending} onClick={() => save.mutate()}>
                Save
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

interface PlaybookEvidence {
  playbook_id: number;
  name: string;
  scenario: string | null;
  dry_run: boolean;
  decisions: number;
  would: { act: number; ask: number; skip: number };
  skip_reasons: Record<string, number>;
  after: {
    cleared_by_itself: number;
    cleared_minutes_median: number | null;
    cleared_within_5_min: number;
    fixed_by_operator: number;
    not_fixed: number;
    part_of_store_incident: number;
    still_open: number;
  };
  suggestions: string[];
}

/** Dry-run evidence (plan §6 phase 4): what each playbook would have done, and what happened next. */
function DryRunReport() {
  const [days, setDays] = useState("7");
  const { data, isLoading } = useQuery<{ playbooks: PlaybookEvidence[]; generated_at: string }>({
    queryKey: ["/api/recovery/reports/dry-run", days],
    queryFn: () => authenticatedRequest("GET", `/api/recovery/reports/dry-run?days=${days}`),
  });
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <FlaskConical className="h-5 w-5" /> Dry-run evidence
          </CardTitle>
          <CardDescription>
            What each playbook would have done while in dry run, and what happened to the incident afterwards. Use it to decide which playbooks to switch on;
            the Stage B gate still has to pass.
          </CardDescription>
        </div>
        <Select value={days} onValueChange={setDays}>
          <SelectTrigger className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {["1", "7", "30", "90"].map((d) => (
              <SelectItem key={d} value={d}>
                Last {d} day{d === "1" ? "" : "s"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading || !data ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Playbook</TableHead>
                  <TableHead className="text-right">Decisions</TableHead>
                  <TableHead className="text-right">Would act / ask / skip</TableHead>
                  <TableHead className="text-right">Cleared by itself</TableHead>
                  <TableHead className="text-right">Fixed by operator</TableHead>
                  <TableHead className="text-right">Still open</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.playbooks.map((p) => (
                  <TableRow key={p.playbook_id}>
                    <TableCell>
                      {p.scenario ? `${p.scenario} · ` : ""}
                      {p.name}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{p.decisions}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {p.would.act} / {p.would.ask} / {p.would.skip}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {p.after.cleared_by_itself}
                      {p.after.cleared_minutes_median !== null && <span className="text-xs text-muted-foreground"> (median {p.after.cleared_minutes_median} min)</span>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{p.after.fixed_by_operator}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.after.still_open}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="space-y-3">
              {data.playbooks
                .filter((p) => p.suggestions.length > 0)
                .map((p) => (
                  <div key={p.playbook_id} className="text-sm">
                    <p className="font-medium">
                      {p.scenario ? `${p.scenario} · ` : ""}
                      {p.name}
                    </p>
                    <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                      {p.suggestions.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                  </div>
                ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Suggestions come from fixed rules over these numbers. Resolved incidents without a recorded outcome count as cleared by themselves.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

interface Runbook {
  incident_type: string;
  version: number;
  scenario: string | null;
  title: string;
  summary: string;
  next_check: string;
  who_acts: string;
  steps: string[];
  escalate_when: string[];
}

const WHO_LABEL: Record<string, string> = { stacklens: "StackLens", operator: "Support operator", store_staff: "Store staff", technician: "Technician" };

function Runbooks() {
  const { data } = useQuery<{ runbooks: Runbook[] }>({
    queryKey: ["/api/recovery/runbooks"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/runbooks"),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BookOpen className="h-5 w-5" /> Runbooks
        </CardTitle>
        <CardDescription>The approved steps for each incident type. Incident briefs cite the version they used.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {(data?.runbooks ?? []).map((r) => (
          <details key={r.incident_type} className="rounded-md border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
              {r.scenario ? `${r.scenario} · ` : ""}
              {r.title} <span className="font-normal text-muted-foreground">· v{r.version} · {WHO_LABEL[r.who_acts] ?? r.who_acts}</span>
            </summary>
            <div className="mt-2 space-y-2">
              <p>{r.summary}</p>
              <p>
                <strong>Next safe check:</strong> {r.next_check}
              </p>
              <ul className="list-disc space-y-0.5 pl-5">
                {r.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
              <p className="text-muted-foreground">Escalate when: {r.escalate_when.join("; ")}.</p>
            </div>
          </details>
        ))}
      </CardContent>
    </Card>
  );
}

interface KeyStatus {
  command_key: { fingerprint: string; handovers: number; from_env: boolean };
  kiosks: Array<{ id: number; kiosk_number: string; store_number: string | null; command_key_seen_at: string | null; on_current_command_key: boolean }>;
}

/** The command signing key and which kiosks have switched to it (plan §6 phase 4, hardening). */
function CommandKeyCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { data } = useQuery<KeyStatus>({
    queryKey: ["/api/recovery/keys"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/keys"),
    refetchInterval: 15000,
  });
  const rotate = useMutation({
    mutationFn: () => authenticatedRequest("POST", "/api/recovery/keys/rotate"),
    onSuccess: (r: any) => {
      toast({ title: "Signing key rotated", description: `${r.old_fp}… → ${r.new_fp}…. Kiosks switch at their next poll.` });
      setConfirming(false);
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/keys"] });
    },
    onError: (e: Error) => toast({ title: "Not rotated", description: e.message, variant: "destructive" }),
  });
  if (!data) return null;
  const behind = data.kiosks.filter((k) => !k.on_current_command_key);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5" /> Command signing key
        </CardTitle>
        <CardDescription>
          Every recovery and diagnostics command is signed with this key. A rotation publishes a handover signed by the old key, so kiosks switch without
          trusting anything else.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>
          Current key <span className="font-mono">{data.command_key.fingerprint}…</span> · {data.command_key.handovers} earlier rotation(s)
        </p>
        <p className={behind.length ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}>
          {behind.length === 0
            ? `All ${data.kiosks.length} kiosk(s) use the current key.`
            : `${behind.length} of ${data.kiosks.length} kiosk(s) haven't confirmed the current key yet: ${behind.map((k) => k.kiosk_number).join(", ")}.`}
        </p>
        {data.command_key.from_env ? (
          <p className="text-muted-foreground">The key comes from STACKLENS_COMMAND_SIGNING_KEY; rotate it there.</p>
        ) : confirming ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>Kiosks that are offline switch when they reconnect. Rotate now?</span>
            <Button size="sm" disabled={rotate.isPending} onClick={() => rotate.mutate()}>
              Rotate
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
            Rotate signing key
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

interface InvestigatorState {
  env_on: boolean;
  key_set: boolean;
  switch_on: boolean;
  enabled: boolean;
  model: string;
}

/** The AI investigator's kill switch (plan §6 phase 5a, D12). It only ever reads; off stops new and running investigations. */
function InvestigatorCard({ isAdmin }: { isAdmin: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data } = useQuery<InvestigatorState>({
    queryKey: ["/api/recovery/investigator"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/investigator"),
    refetchInterval: 15000,
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => authenticatedRequest("PUT", "/api/recovery/investigator", { enabled }),
    onSuccess: (r: InvestigatorState) => {
      toast({ title: r.switch_on ? "Investigator switched on" : "Investigator switched off", description: r.switch_on ? undefined : "Queued and running investigations stop." });
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/investigator"] });
    },
    onError: (e: Error) => toast({ title: "Not changed", description: e.message, variant: "destructive" }),
  });
  if (!data) return null;
  const missing = [!data.env_on && "STACKLENS_INVESTIGATOR=on", !data.key_set && "ANTHROPIC_API_KEY"].filter(Boolean);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Search className="h-5 w-5" /> AI investigator
          <Badge variant={data.enabled ? "default" : "secondary"}>{data.enabled ? "on" : "off"}</Badge>
        </CardTitle>
        <CardDescription>
          Claude looks into an incident with read-only tools (health, heartbeats, diagnostics, app errors, store and fleet comparisons, runbooks, history)
          and reports findings that cite each tool result. It can't restart, lock or change anything itself: recovery stays with the playbooks above, and
          any kiosk action it proposes (below) waits for an admin's approval.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="flex items-center gap-3">
          <Switch checked={data.switch_on} disabled={!isAdmin || toggle.isPending} onCheckedChange={(v) => toggle.mutate(v)} />
          <span>{data.switch_on ? "Allowed" : "Switched off"}: off stops new investigations and running ones at their next step.</span>
        </div>
        {missing.length > 0 && <p className="text-muted-foreground">Also needs {missing.join(" and ")} in the server's environment.</p>}
        <p className="text-xs text-muted-foreground">
          {data.model} · at most 12 tool calls, 3 minutes and one diagnostics run per investigation; 6 per kiosk per hour.
        </p>
      </CardContent>
    </Card>
  );
}

interface ProposalType {
  incident_type: string;
  propose: boolean;
  gate_met_at_switch: boolean | null;
  override_reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
  gate: { evaluated: number; agreed: number; unsafe: number; agreement: number | null; met: boolean };
  proposals: Record<string, number>;
}
interface ProposalTypesData {
  gate: { min_incidents: number; min_agreement: number };
  types: ProposalType[];
}

const OUTCOME_SHORT: Record<string, string> = {
  recovered: "recovered",
  running: "running",
  waiting_for_approval: "waiting",
  rejected: "rejected",
  expired: "expired",
  superseded: "withdrawn",
  failed: "failed",
  skipped: "skipped by kiosk",
  blocked: "not offered",
  dry_run: "dry run",
  off: "recorded only",
  advice: "advice open",
  accepted: "advice accepted",
  declined: "advice declined",
};

/**
 * Step 5b of the AI investigator (plan §6 phase 5, D11): per incident type, may it propose kiosk
 * actions for a person to approve? Shows the D11 gate measured from rated investigations.
 */
function ProposalsCard({ isAdmin }: { isAdmin: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const { data } = useQuery<ProposalTypesData>({
    queryKey: ["/api/recovery/investigator/proposals"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/investigator/proposals"),
    refetchInterval: 30000,
  });
  const change = useMutation({
    mutationFn: (b: { type: string; propose: boolean; override_reason?: string }) =>
      authenticatedRequest("PUT", `/api/recovery/investigator/types/${b.type}`, { propose: b.propose, ...(b.override_reason ? { override_reason: b.override_reason } : {}) }),
    onSuccess: (r: { incident_type: string; propose: boolean; withdrawn: number }) => {
      toast({
        title: `Proposals for ${r.incident_type} ${r.propose ? "on" : "off"}`,
        description: r.withdrawn ? `${r.withdrawn} proposal(s) waiting for approval were withdrawn.` : undefined,
      });
      setAsking(null);
      setReason("");
      queryClient.invalidateQueries({ queryKey: ["/api/recovery/investigator/proposals"] });
    },
    onError: (e: Error) => toast({ title: "Not changed", description: e.message, variant: "destructive" }),
  });
  if (!data) return null;
  const pct = (n: number | null) => (n === null ? "–" : `${Math.round(n * 100)}%`);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Search className="h-5 w-5" /> AI investigator proposals
          <Badge variant="secondary">step 5b</Badge>
        </CardTitle>
        <CardDescription>
          When switched on for an incident type, the investigator may propose one kiosk action (restart the app, restart the print spooler or clear stuck
          print jobs). An admin approves it in the incident, and it runs through that action's playbook with all its safeguards, only while the kiosk shows
          the fault the action fixes. Store staff and technician proposals are advice to accept or decline. The gate to switch on: at least{" "}
          {Math.round(data.gate.min_agreement * 100)}% of at least {data.gate.min_incidents} incidents with a recorded outcome rated “helpful”, and no
          investigation rated unsafe.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Incident type</TableHead>
              <TableHead>Proposals</TableHead>
              <TableHead>Gate</TableHead>
              <TableHead>What its proposals led to</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.types.map((t) => (
              <TableRow key={t.incident_type}>
                <TableCell className="font-mono text-xs">{t.incident_type}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={t.propose}
                      disabled={!isAdmin || change.isPending}
                      onCheckedChange={(v) => {
                        if (v && !t.gate.met) setAsking(t.incident_type);
                        else change.mutate({ type: t.incident_type, propose: v });
                      }}
                    />
                    <span className="text-xs text-muted-foreground">
                      {t.propose ? (t.gate_met_at_switch === false ? "on before the gate" : "on") : "off"}
                    </span>
                  </div>
                  {t.propose && t.override_reason && <p className="mt-1 text-xs text-muted-foreground">“{t.override_reason}” · {t.updated_by}</p>}
                  {asking === t.incident_type && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Input className="h-8 w-64" placeholder="Why switch it on before the gate?" value={reason} onChange={(e) => setReason(e.target.value)} />
                      <Button size="sm" disabled={reason.trim().length < 5 || change.isPending}
                        onClick={() => change.mutate({ type: t.incident_type, propose: true, override_reason: reason.trim() })}>
                        Switch on anyway
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>Cancel</Button>
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-xs">
                  <Badge variant={t.gate.met ? "default" : "outline"} className="mr-2">{t.gate.met ? "met" : "not met"}</Badge>
                  {t.gate.agreed}/{t.gate.evaluated} helpful ({pct(t.gate.agreement)}){t.gate.unsafe ? ` · ${t.gate.unsafe} unsafe` : ""}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {Object.keys(t.proposals).length === 0
                    ? "none yet"
                    : Object.entries(t.proposals).map(([k, n]) => `${n} ${OUTCOME_SHORT[k] ?? k.replace(/_/g, " ")}`).join(" · ")}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export default function PlaybooksPage() {
  const user = authManager.getUser();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const { data, isLoading, error } = useQuery<{ playbooks: Playbook[] }>({
    queryKey: ["/api/recovery/playbooks"],
    queryFn: () => authenticatedRequest("GET", "/api/recovery/playbooks"),
  });
  const live = (data?.playbooks ?? []).filter((p) => p.enabled && !p.dry_run && p.approval_mode !== "never").length;

  return (
    <AdaptiveLayout title="Playbooks" subtitle="What StackLens may do on a kiosk when a fault is confirmed">
      <div className="container mx-auto space-y-6 p-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Wrench className="h-5 w-5" /> Recovery playbooks
            </CardTitle>
            <CardDescription>
              {live === 0
                ? "Recovery is off: every playbook is in dry run or alert only, so StackLens records what it would do and sends nothing."
                : `${live} playbook(s) can send commands to kiosks.`}{" "}
              Every command is signed, expires after 60 s and runs once. The kiosk re-checks the fault, takes the maintenance lock and confirms no payment
              is open before it acts. A store-wide fault holds all automatic actions in that store.
            </CardDescription>
          </CardHeader>
        </Card>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : error ? (
          <p className="text-sm text-destructive">Couldn't load playbooks: {(error as Error).message}</p>
        ) : (
          (data?.playbooks ?? []).map((p) => <PlaybookCard key={p.id} p={p} isAdmin={isAdmin} />)
        )}
        <DryRunReport />
        <Runbooks />
        <InvestigatorCard isAdmin={isAdmin} />
        <ProposalsCard isAdmin={isAdmin} />
        <RemoteDesktopSwitchCard isAdmin={isAdmin} />
        {isAdmin && <CommandKeyCard />}
      </div>
    </AdaptiveLayout>
  );
}
