import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Check, Copy, KeyRound, Plus, ShieldCheck, Trash2, Wrench, X } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";

export interface HealActionRow {
  id: number;
  runbookName: string;
  errorLogId: number | null;
  runnerName: string | null;
  action: "restart_container" | "clear_directory";
  target: string;
  path: string | null;
  status: string;
  proposedAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  finishedAt: string | null;
  verifyAfter: string | null;
  result: string | null;
  errorMessage: string | null;
  errorResolved?: boolean;
}

interface Runner {
  id: number;
  name: string;
  tokenPrefix: string;
  isActive: boolean;
  lastSeenAt: string | null;
}

interface Runbook {
  id: number;
  name: string;
  enabled: boolean;
  matchText: string;
  matchService: string | null;
  action: "restart_container" | "clear_directory";
  target: string;
  path: string | null;
  runnerId: number | null;
  maxPerHour: number;
  cooldownMinutes: number;
  verifyMinutes: number;
}

const STATUS: Record<string, { label: string; className: string; hint: string }> = {
  proposed: { label: "Waiting for approval", className: "bg-amber-100 text-amber-800", hint: "Nothing runs until someone approves it" },
  approved: { label: "Approved", className: "bg-blue-100 text-blue-800", hint: "Waiting for the runner to pick it up" },
  running: { label: "Running", className: "bg-blue-100 text-blue-800", hint: "The runner is carrying it out" },
  succeeded: { label: "Checking", className: "bg-blue-100 text-blue-800", hint: "Done; watching whether the error stops" },
  fixed: { label: "Fixed", className: "bg-green-100 text-green-800", hint: "The error stopped after the action" },
  not_fixed: { label: "Didn't help: escalated", className: "bg-red-100 text-red-800", hint: "The error kept happening after the action" },
  failed: { label: "Failed", className: "bg-red-100 text-red-800", hint: "The runner could not carry it out" },
  rejected: { label: "Rejected", className: "bg-muted text-muted-foreground", hint: "Someone decided not to run it" },
  expired: { label: "Expired", className: "bg-muted text-muted-foreground", hint: "No decision within 24 hours" },
};

export function describeAction(a: Pick<HealActionRow, "action" | "target" | "path">): string {
  return a.action === "restart_container" ? `Restart container ${a.target}` : `Empty ${a.path} in container ${a.target}`;
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "";
}

const STEPS = ["Approved", "Ran", "Checked"] as const;

/** Where an action is after approval, in steps, with one line saying what is happening now. */
export function HealProgress({ a }: { a: HealActionRow }) {
  const done =
    a.status === "approved" ? 1 : a.status === "running" ? 1 : a.status === "succeeded" ? 2 : ["fixed", "not_fixed"].includes(a.status) ? 3 : 0;
  const failedAt = a.status === "failed" ? 2 : 0;
  const line: Record<string, string> = {
    approved: "Approved. Waiting for the runner to pick it up (it checks in every few seconds).",
    running: "The runner is carrying it out now.",
    succeeded: `Done. Watching the logs to see whether the error stops${a.verifyAfter ? `; result around ${new Date(a.verifyAfter).toLocaleTimeString()}` : ""}.`,
    fixed: `Fixed: the error stopped after the action${a.finishedAt ? ` (ran at ${new Date(a.finishedAt).toLocaleTimeString()})` : ""}.`,
    not_fixed: "Didn't help: the error kept happening after the action. Escalated to Slack and email.",
    failed: "The runner could not carry it out. See its output below.",
  };
  if (!line[a.status]) return null;
  const tone =
    a.status === "fixed" ? "text-green-700 dark:text-green-400" : ["not_fixed", "failed"].includes(a.status) ? "text-red-700 dark:text-red-400" : "text-blue-700 dark:text-blue-400";
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-1" aria-label={`Progress: ${STATUS[a.status]?.label ?? a.status}`}>
        {STEPS.map((step, i) => {
          const reached = i < done;
          const bad = failedAt === i + 1 || (a.status === "not_fixed" && i === 2);
          const current = !reached && !bad && i === done && !["fixed", "not_fixed", "failed"].includes(a.status);
          return (
            <div key={step} className="flex flex-1 items-center gap-1">
              <div
                className={`h-1.5 flex-1 rounded-full ${
                  bad ? "bg-red-500" : reached ? (a.status === "fixed" ? "bg-green-500" : "bg-blue-500") : current ? "animate-pulse bg-blue-300" : "bg-muted"
                }`}
              />
              <span className={`text-[11px] ${reached || current || bad ? "text-foreground" : "text-muted-foreground"}`}>{step}</span>
            </div>
          );
        })}
      </div>
      <p className={`text-xs ${tone}`}>{line[a.status]}</p>
    </div>
  );
}

export function HealStatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, className: "", hint: "" };
  return (
    <Badge variant="outline" className={`border-0 ${s.className}`} title={s.hint}>
      {s.label}
    </Badge>
  );
}

function useDecide() {
  const { toast } = useToast();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, approve }: { id: number; approve: boolean }) =>
      authenticatedRequest("POST", `/api/heal/actions/${id}/${approve ? "approve" : "reject"}`),
    onSuccess: (_d, v) => {
      toast({
        title: v.approve ? "Approved" : "Rejected",
        description: v.approve ? "The runner will carry it out. Its progress shows on the action: Approved → Ran → Checked." : undefined,
      });
      qc.invalidateQueries({ queryKey: ["heal-actions"] });
    },
    onError: (err: any) => toast({ title: "Could not update the action", description: err?.message, variant: "destructive" }),
  });
}

/** Actions as cards with Approve / Reject on the ones waiting. Used on the Auto-heal tab and in error details. */
export function HealActionList({ actions, showError }: { actions: HealActionRow[]; showError?: boolean }) {
  const decide = useDecide();
  return (
    <div className="space-y-2">
      {actions.map((a) => (
        <div key={a.id} className="rounded-md border p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Wrench className="h-4 w-4 text-muted-foreground" />
            <span className="font-medium">{describeAction(a)}</span>
            <HealStatusBadge status={a.status} />
            <span className="ml-auto text-xs text-muted-foreground">#{a.id} · {when(a.proposedAt)}</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Runbook “{a.runbookName}” · runner {a.runnerName ?? "(deleted)"}
            {a.decidedByName && ` · ${a.status === "rejected" ? "rejected" : "approved"} by ${a.decidedByName}`}
          </p>
          {showError && a.errorMessage && (
            <p className="mt-1 truncate font-mono text-xs" title={a.errorMessage}>
              Error #{a.errorLogId}: {a.errorMessage}
            </p>
          )}
          <HealProgress a={a} />
          {a.result && <pre className="mt-2 whitespace-pre-wrap rounded bg-muted px-2 py-1 text-xs">{a.result}</pre>}
          {a.status === "proposed" && (
            <div className="mt-2 flex gap-2">
              <Button size="sm" onClick={() => decide.mutate({ id: a.id, approve: true })} disabled={decide.isPending}>
                <Check className="mr-1 h-3.5 w-3.5" /> Approve
              </Button>
              <Button size="sm" variant="outline" onClick={() => decide.mutate({ id: a.id, approve: false })} disabled={decide.isPending}>
                <X className="mr-1 h-3.5 w-3.5" /> Reject
              </Button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Shown in an error's details: what auto-heal proposed or did for this error. Hidden when there is nothing. */
export function HealPanel({ errorId }: { errorId: number }) {
  const { data } = useQuery<{ actions: HealActionRow[] }>({
    queryKey: ["heal-actions", "error", errorId],
    queryFn: () => authenticatedRequest("GET", `/api/heal/actions?errorId=${errorId}&limit=10`),
    refetchInterval: 3000,
  });
  const actions = data?.actions ?? [];
  if (actions.length === 0) return null;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4 text-green-600" /> Auto-heal
        </CardTitle>
        <CardDescription>
          A runbook matched this error. Only the action shown runs, and only after approval. AI-suggested commands are never run.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <HealActionList actions={actions} />
      </CardContent>
    </Card>
  );
}

const EMPTY_RUNBOOK: Omit<Runbook, "id"> = {
  name: "",
  enabled: true,
  matchText: "",
  matchService: "",
  action: "restart_container",
  target: "",
  path: "/tmp",
  runnerId: null,
  maxPerHour: 3,
  cooldownMinutes: 10,
  verifyMinutes: 2,
};

function runnerCommand(origin: string, token: string, containers: string) {
  const url = new URL(origin);
  // Inside a container, "localhost" is the container itself.
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.hostname = "host.docker.internal";
  const base = url.origin;
  return [
    "docker run -d --name heal-runner --restart unless-stopped \\",
    "  -v /var/run/docker.sock:/var/run/docker.sock \\",
    `  -e STACKLENS_URL=${base} \\`,
    `  -e STACKLENS_RUNNER_TOKEN=${token} \\`,
    `  -e HEAL_ALLOWED_CONTAINERS=${containers || "<container1,container2>"} \\`,
    "  node:22-alpine sh -c 'wget -qO /heal-runner.mjs \"$STACKLENS_URL/api/heal/runner.mjs\" && node /heal-runner.mjs'",
  ].join("\n");
}

export function AutoHeal() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const onError = (err: any) => toast({ title: "Something went wrong", description: err?.message, variant: "destructive" });
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(() => toast({ title: "Copied" }), () => onError(new Error("Copy failed")));

  const pending = useQuery<{ actions: HealActionRow[] }>({
    queryKey: ["heal-actions", "pending"],
    queryFn: () => authenticatedRequest("GET", "/api/heal/actions?status=proposed&limit=50"),
    refetchInterval: 5000,
  });
  const settings = useQuery<{ enabled: boolean; updatedByName: string | null; updatedAt: string | null }>({
    queryKey: ["heal-settings"],
    queryFn: () => authenticatedRequest("GET", "/api/heal/settings"),
    refetchInterval: 10_000,
  });
  const setEnabled = useMutation({
    mutationFn: (enabled: boolean) => authenticatedRequest("PUT", "/api/heal/settings", { enabled }),
    onSuccess: (s: { enabled: boolean }) => {
      qc.setQueryData(["heal-settings"], s);
      toast({
        title: s.enabled ? "Auto-heal is on" : "Auto-heal is off",
        description: s.enabled
          ? "Runbooks propose fixes again, and approved fixes run."
          : "No new proposals. Approving is blocked and runners are handed nothing until you turn it back on.",
      });
    },
    onError,
  });
  const healOn = settings.data?.enabled ?? true;

  const recent = useQuery<{ actions: HealActionRow[] }>({
    queryKey: ["heal-actions", "recent"],
    queryFn: () => authenticatedRequest("GET", "/api/heal/actions?limit=15"),
    refetchInterval: 5000,
  });
  // The top card: what is waiting, what is running or being checked, and what just finished. A finished action
  // leaves once its error is resolved (for example with its incident) or after 15 minutes; it stays in Recent actions.
  const IN_FLIGHT = ["approved", "running", "succeeded"];
  const JUST_FINISHED_MS = 15 * 60_000;
  const others = (recent.data?.actions ?? []).filter((a) => a.status !== "proposed");
  const waiting = pending.data?.actions ?? [];
  const inProgress = others.filter((a) => IN_FLIGHT.includes(a.status));
  const justFinished = others.filter(
    (a) =>
      ["fixed", "not_fixed", "failed"].includes(a.status) &&
      !a.errorResolved &&
      Date.now() - new Date(a.finishedAt ?? a.decidedAt ?? a.proposedAt).getTime() < JUST_FINISHED_MS,
  );
  const sections = [
    { title: "Waiting for approval", hint: "Nothing runs until someone approves it.", actions: waiting },
    { title: "In progress", hint: "Approved; running or being checked.", actions: inProgress },
    {
      title: "Just finished",
      hint: "Shown until its error is resolved, or for 15 minutes. Everything stays in Recent actions below.",
      actions: justFinished,
    },
  ].filter((sec) => sec.actions.length > 0);
  const runbooks = useQuery<{ runbooks: Runbook[]; actions: { value: string; label: string }[]; clearableRoots: string[] }>({
    queryKey: ["heal-runbooks"],
    queryFn: () => authenticatedRequest("GET", "/api/heal/runbooks"),
  });
  const runners = useQuery<{ runners: Runner[] }>({
    queryKey: ["heal-runners"],
    queryFn: () => authenticatedRequest("GET", "/api/heal/runners"),
    refetchInterval: 10_000,
  });

  const [form, setForm] = useState<Omit<Runbook, "id"> & { id?: number }>({ ...EMPTY_RUNBOOK });
  const [showForm, setShowForm] = useState(false);
  const [runnerName, setRunnerName] = useState("");
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const [allowed, setAllowed] = useState("");

  const saveRunbook = useMutation({
    mutationFn: () => {
      const { id, ...body } = form;
      return authenticatedRequest(id ? "PUT" : "POST", id ? `/api/heal/runbooks/${id}` : "/api/heal/runbooks", {
        ...body,
        matchService: body.matchService || null,
        path: body.action === "clear_directory" ? body.path : null,
      });
    },
    onSuccess: () => {
      toast({ title: "Runbook saved" });
      setShowForm(false);
      setForm({ ...EMPTY_RUNBOOK });
      qc.invalidateQueries({ queryKey: ["heal-runbooks"] });
    },
    onError,
  });
  const toggleRunbook = useMutation({
    mutationFn: (rb: Runbook) => authenticatedRequest("PUT", `/api/heal/runbooks/${rb.id}`, { ...rb, enabled: !rb.enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["heal-runbooks"] }),
    onError,
  });
  const deleteRunbook = useMutation({
    mutationFn: (id: number) => authenticatedRequest("DELETE", `/api/heal/runbooks/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["heal-runbooks"] }),
    onError,
  });
  const createRunner = useMutation({
    mutationFn: () => authenticatedRequest("POST", "/api/heal/runners", { name: runnerName }),
    onSuccess: (d: any) => {
      setIssued({ name: d.runner.name, token: d.token });
      setRunnerName("");
      qc.invalidateQueries({ queryKey: ["heal-runners"] });
    },
    onError,
  });
  const rotateRunner = useMutation({
    mutationFn: (id: number) => authenticatedRequest("POST", `/api/heal/runners/${id}/rotate`),
    onSuccess: (d: any) => setIssued({ name: d.runner.name, token: d.token }),
    onError,
  });
  const deleteRunner = useMutation({
    mutationFn: (id: number) => authenticatedRequest("DELETE", `/api/heal/runners/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["heal-runners"] }),
    onError,
  });

  const runnerList = runners.data?.runners ?? [];
  const runnerById = new Map(runnerList.map((r) => [r.id, r]));
  const online = (r: Runner) => !!r.lastSeenAt && Date.now() - new Date(r.lastSeenAt).getTime() < 60_000;
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <div className="space-y-4">
      <Alert>
        <ShieldCheck className="h-4 w-4" />
        <AlertTitle>How auto-heal works</AlertTitle>
        <AlertDescription>
          When an error from a log source matches a runbook, StackLens proposes that runbook's action. Nothing runs until an
          admin approves it. A runner next to your containers carries it out, and StackLens then watches whether the error
          stops. If it keeps happening, the action is marked "didn't help" and escalated (Slack, when configured). Commands
          suggested by the AI are never run: runbooks can only restart a container or empty a temporary folder.
        </AlertDescription>
      </Alert>

      <Card className={healOn ? "" : "border-amber-300 dark:border-amber-800"}>
        <CardContent className="flex flex-wrap items-center gap-4 py-4">
          <Switch
            id="heal-master"
            checked={healOn}
            disabled={settings.isLoading || setEnabled.isPending}
            onCheckedChange={(on) => {
              if (!on && !confirm("Turn auto-heal off? No fixes will be proposed or run until it is turned back on.")) return;
              setEnabled.mutate(on);
            }}
            aria-label="Auto-heal on or off"
          />
          <div className="min-w-0 flex-1">
            <label htmlFor="heal-master" className="font-medium">
              Auto-heal is {healOn ? "on" : "off"}
            </label>
            <p className="text-xs text-muted-foreground">
              {healOn
                ? "Runbooks propose fixes for matching errors; a person approves each one before it runs."
                : "No fixes are proposed, approving is blocked, and runners are handed nothing. Fixes that already ran are still checked."}
              {settings.data?.updatedByName &&
                ` Turned ${healOn ? "on" : "off"} by ${settings.data.updatedByName}${settings.data.updatedAt ? `, ${when(settings.data.updatedAt)}` : ""}.`}
            </p>
          </div>
          <Badge variant="outline" className={`border-0 ${healOn ? "bg-green-100 text-green-800" : "bg-amber-100 text-amber-800"}`}>
            {healOn ? "On" : "Off"}
          </Badge>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Current actions</CardTitle>
          <CardDescription>
            Approve or reject what is waiting, then follow each fix here until it is done. Proposals expire after 24 hours
            without a decision.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {sections.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing waiting or in progress.</p>
          ) : (
            sections.map((sec) => (
              <div key={sec.title} className="space-y-2">
                <div className="flex items-baseline gap-2">
                  <h4 className="text-sm font-semibold">
                    {sec.title} <span className="font-normal text-muted-foreground">({sec.actions.length})</span>
                  </h4>
                  <span className="text-xs text-muted-foreground">{sec.hint}</span>
                </div>
                <HealActionList actions={sec.actions} showError />
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between space-y-0">
          <div>
            <CardTitle className="text-base">Runbooks</CardTitle>
            <CardDescription>Which error leads to which action. Matching is on the error text, and optionally the service.</CardDescription>
          </div>
          {!showForm && (
            <Button size="sm" onClick={() => { setForm({ ...EMPTY_RUNBOOK, runnerId: runnerList[0]?.id ?? null }); setShowForm(true); }} disabled={runnerList.length === 0}>
              <Plus className="mr-1 h-4 w-4" /> New runbook
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {runnerList.length === 0 && <p className="text-sm text-muted-foreground">Add a runner first (below): every runbook needs one.</p>}

          {showForm && (
            <form
              className="grid gap-3 rounded-md border p-3 md:grid-cols-2"
              onSubmit={(e) => { e.preventDefault(); saveRunbook.mutate(); }}
            >
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor="rb-name">Name</Label>
                <Input id="rb-name" value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Disk full in checkout-app" required />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rb-text">When the error contains</Label>
                <Input id="rb-text" value={form.matchText} onChange={(e) => set({ matchText: e.target.value })} placeholder="No space left on device" required />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rb-service">From service (optional)</Label>
                <Input id="rb-service" value={form.matchService ?? ""} onChange={(e) => set({ matchService: e.target.value })} placeholder="checkout-app" />
              </div>
              <div className="space-y-1">
                <Label>Action</Label>
                <Select value={form.action} onValueChange={(v) => set({ action: v as Runbook["action"] })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(runbooks.data?.actions ?? []).map((a) => <SelectItem key={a.value} value={a.value}>{a.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="rb-target">Container</Label>
                <Input id="rb-target" value={form.target} onChange={(e) => set({ target: e.target.value })} placeholder="checkout-app" required />
              </div>
              {form.action === "clear_directory" && (
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor="rb-path">Folder to empty</Label>
                  <Input id="rb-path" value={form.path ?? ""} onChange={(e) => set({ path: e.target.value })} placeholder="/tmp/cache" required />
                  <p className="text-xs text-muted-foreground">
                    Only folders under {(runbooks.data?.clearableRoots ?? []).join(", ")}. Its contents are deleted; the folder and anything mounted in it are kept.
                  </p>
                </div>
              )}
              <div className="space-y-1">
                <Label>Runner</Label>
                <Select value={form.runnerId ? String(form.runnerId) : ""} onValueChange={(v) => set({ runnerId: Number(v) })}>
                  <SelectTrigger><SelectValue placeholder="Pick a runner" /></SelectTrigger>
                  <SelectContent>
                    {runnerList.map((r) => <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1">
                  <Label htmlFor="rb-max" className="text-xs">Max per hour</Label>
                  <Input id="rb-max" type="number" min={1} max={20} value={form.maxPerHour} onChange={(e) => set({ maxPerHour: Number(e.target.value) })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-cool" className="text-xs">Cooldown (min)</Label>
                  <Input id="rb-cool" type="number" min={1} max={1440} value={form.cooldownMinutes} onChange={(e) => set({ cooldownMinutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-verify" className="text-xs">Check after (min)</Label>
                  <Input id="rb-verify" type="number" min={1} max={60} value={form.verifyMinutes} onChange={(e) => set({ verifyMinutes: Number(e.target.value) })} />
                </div>
              </div>
              <div className="flex gap-2 md:col-span-2">
                <Button type="submit" size="sm" disabled={saveRunbook.isPending}>Save runbook</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button>
              </div>
            </form>
          )}

          {(runbooks.data?.runbooks ?? []).map((rb) => (
            <div key={rb.id} className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm">
              <Switch checked={rb.enabled} onCheckedChange={() => toggleRunbook.mutate(rb)} aria-label={`Turn ${rb.name} ${rb.enabled ? "off" : "on"}`} />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{rb.name}</p>
                <p className="text-xs text-muted-foreground">
                  Error contains “{rb.matchText}”{rb.matchService ? ` from ${rb.matchService}` : ""} → {describeAction(rb)} via {runnerById.get(rb.runnerId ?? 0)?.name ?? "(no runner)"}
                  {` · max ${rb.maxPerHour}/hour, ${rb.cooldownMinutes} min cooldown, checked after ${rb.verifyMinutes} min`}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => { setForm({ ...rb, matchService: rb.matchService ?? "", path: rb.path ?? "/tmp" }); setShowForm(true); }}>Edit</Button>
              <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Delete ${rb.name}`} onClick={() => { if (confirm(`Delete runbook "${rb.name}"?`)) deleteRunbook.mutate(rb.id); }}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Runners</CardTitle>
          <CardDescription>
            A small program next to your containers. It only connects out to StackLens, runs only approved runbook actions, and
            only on the containers you list when starting it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); createRunner.mutate(); }}>
            <Input value={runnerName} onChange={(e) => setRunnerName(e.target.value)} placeholder="docker-desktop" className="max-w-xs" aria-label="Runner name" />
            <Button type="submit" size="sm" disabled={!runnerName || createRunner.isPending}><Plus className="mr-1 h-4 w-4" /> Add runner</Button>
          </form>

          {issued && (
            <Alert>
              <KeyRound className="h-4 w-4" />
              <AlertTitle className="flex items-center gap-2">
                Token for {issued.name}: copy it now, it is not shown again
                <Button type="button" size="icon" variant="ghost" className="ml-auto h-6 w-6" aria-label="Close" onClick={() => setIssued(null)}><X className="h-3.5 w-3.5" /></Button>
              </AlertTitle>
              <AlertDescription className="space-y-2">
                <div className="flex items-center gap-2">
                  <code className="break-all rounded bg-background px-2 py-1 text-xs">{issued.token}</code>
                  <Button type="button" size="sm" variant="outline" onClick={() => copy(issued.token)}><Copy className="mr-1 h-3 w-3" /> Copy</Button>
                </div>
                <Label htmlFor="allowed" className="text-xs">Containers it may act on (comma-separated)</Label>
                <Input id="allowed" value={allowed} onChange={(e) => setAllowed(e.target.value)} placeholder="checkout-app" className="max-w-sm" />
                <p className="text-xs">Start it on the Docker host. It needs the Docker socket, so treat its token like a server password.</p>
                <div className="relative">
                  <pre className="overflow-x-auto rounded bg-background p-2 text-xs">{runnerCommand(window.location.origin, issued.token, allowed)}</pre>
                  <Button type="button" size="sm" variant="outline" className="absolute right-1 top-1" onClick={() => copy(runnerCommand(window.location.origin, issued.token, allowed))}>
                    <Copy className="mr-1 h-3 w-3" /> Copy
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {runnerList.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm">
              <span className="font-medium">{r.name}</span>
              <Badge variant="outline" className={online(r) ? "border-0 bg-green-100 text-green-800" : ""}>
                {online(r) ? "Online" : r.lastSeenAt ? `Last seen ${when(r.lastSeenAt)}` : "Never connected"}
              </Badge>
              <code className="text-xs text-muted-foreground">{r.tokenPrefix}…</code>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => { if (confirm(`Issue a new token for ${r.name}? The old one stops working.`)) rotateRunner.mutate(r.id); }}>New token</Button>
              <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Delete ${r.name}`} onClick={() => { if (confirm(`Delete runner "${r.name}"? Its runbooks will have no runner.`)) deleteRunner.mutate(r.id); }}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent actions</CardTitle>
        </CardHeader>
        <CardContent>
          {(recent.data?.actions ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">No actions yet.</p>
          ) : (
            <HealActionList actions={recent.data!.actions.filter((a) => a.status !== "proposed")} showError />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
