import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import AdaptiveLayout from "@/components/adaptive-layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertTriangle, Brain, CheckCircle, Flag, Layers, RefreshCw, Wrench } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { describeAction, HealProgress, HealStatusBadge, type HealActionRow } from "@/components/admin/AutoHeal";

type Status = "ongoing" | "ended" | "resolved";

interface IncidentSummary {
  id: number;
  status: Status;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  members: number;
  services: string[];
  first: { errorId: number; message: string; service: string | null } | null;
  explained: boolean;
}

interface Member {
  errorId: number;
  message: string;
  service: string | null;
  severity: string;
  errorType: string;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrences: number;
  resolved: boolean;
  aiRootCause?: string;
}

interface Explanation {
  summary: string;
  rootCause: { errorId: number; why: string } | null;
  knockOn: { errorId: number; why: string }[];
  unrelated: { errorId: number; why: string }[];
  resolutionSteps: string[];
  warnings: { command: string; risk: string }[];
  confidence: number;
}

interface IncidentDetail extends Omit<IncidentSummary, "members"> {
  members: Member[];
  explanation: Explanation | null;
  explainedAt: string | null;
  explainedMembers: number;
  resolution: { at: string; by?: string; note?: string } | null;
}

const STATUS_STYLE: Record<Status, { label: string; className: string }> = {
  ongoing: { label: "Ongoing", className: "bg-red-100 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300" },
  ended: { label: "Ended", className: "bg-muted text-muted-foreground" },
  resolved: { label: "Resolved", className: "bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300" },
};

function when(iso?: string | null) {
  return iso ? new Date(iso).toLocaleString() : "";
}

function duration(fromIso: string, toIso: string) {
  const s = Math.max(0, Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

function StatusBadge({ status }: { status: Status }) {
  const s = STATUS_STYLE[status] ?? STATUS_STYLE.ended;
  return (
    <Badge variant="outline" className={s.className}>
      {s.label}
    </Badge>
  );
}

function selectedFromUrl(): number | null {
  const id = Number(new URLSearchParams(window.location.search).get("id"));
  return Number.isInteger(id) && id > 0 ? id : null;
}

export default function Incidents() {
  const [selected, setSelected] = useState<number | null>(selectedFromUrl());

  const { data: list, isLoading } = useQuery<{ incidents: IncidentSummary[] }>({
    queryKey: ["/api/incidents"],
    queryFn: () => authenticatedRequest("GET", "/api/incidents"),
    refetchInterval: 15_000,
  });
  const incidents = list?.incidents ?? [];

  useEffect(() => {
    if (!selected && incidents.length) setSelected(incidents[0].id);
  }, [incidents, selected]);

  useEffect(() => {
    if (!selected) return;
    const url = new URL(window.location.href);
    url.searchParams.set("id", String(selected));
    window.history.replaceState({}, "", url.toString());
  }, [selected]);

  return (
    <AdaptiveLayout
      title="Incidents"
      subtitle="Serious errors that happened together, grouped so the first failure stands out"
    >
      <div className="grid gap-4 lg:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
        <Card className="h-fit">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Layers className="h-4 w-4" /> Incidents
            </CardTitle>
            <CardDescription>
              High and critical errors from log sources that start within 5 minutes of each other are grouped. An
              incident ends after 10 minutes with none of its errors.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
            {!isLoading && incidents.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No incidents yet. One appears when two or more different serious errors happen close together.
              </p>
            )}
            {incidents.map((i) => (
              <button
                key={i.id}
                type="button"
                onClick={() => setSelected(i.id)}
                className={`w-full rounded-md border p-3 text-left transition-colors hover:bg-muted/60 ${
                  selected === i.id ? "border-primary bg-muted/60" : ""
                }`}
                data-testid={`incident-${i.id}`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">Incident #{i.id}</span>
                  <StatusBadge status={i.status} />
                </div>
                <p className="line-clamp-2 text-sm text-muted-foreground">
                  {i.first ? `${i.first.service ? `${i.first.service}: ` : ""}${i.first.message}` : "—"}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {i.members} errors · {i.services.length} service{i.services.length === 1 ? "" : "s"} · started {when(i.startedAt)}
                </p>
              </button>
            ))}
          </CardContent>
        </Card>

        {selected ? <IncidentView id={selected} /> : null}
      </div>
    </AdaptiveLayout>
  );
}

function IncidentView({ id }: { id: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [note, setNote] = useState("");
  const key = [`/api/incidents/${id}`];

  const { data, isLoading } = useQuery<{ incident: IncidentDetail }>({
    queryKey: key,
    queryFn: () => authenticatedRequest("GET", `/api/incidents/${id}`),
    refetchInterval: 15_000,
  });

  // Auto-heal actions for this incident's errors, so each error shows its fix and how it went.
  const heal = useQuery<{ actions: HealActionRow[] }>({
    queryKey: ["heal-actions", "incident", id],
    queryFn: () => authenticatedRequest("GET", "/api/heal/actions?limit=200"),
    refetchInterval: 5000,
  });

  const refresh = (incident: IncidentDetail) => {
    queryClient.setQueryData(key, { incident });
    queryClient.invalidateQueries({ queryKey: ["/api/incidents"] });
  };

  const explain = useMutation({
    mutationFn: () => authenticatedRequest("POST", `/api/incidents/${id}/explain`),
    onSuccess: (res) => refresh(res.incident),
    onError: (err) =>
      toast({ title: "No AI explanation", description: err instanceof Error ? err.message : "Try again", variant: "destructive" }),
  });

  const resolve = useMutation({
    mutationFn: () => authenticatedRequest("POST", `/api/incidents/${id}/resolve`, { note }),
    onSuccess: (res) => {
      refresh(res.incident);
      setNote("");
      queryClient.refetchQueries({ queryKey: ["/api/errors"] });
      toast({ title: "Incident resolved", description: "Its errors were resolved with your note, which will show as a past fix." });
    },
    onError: (err) =>
      toast({ title: "Not saved", description: err instanceof Error ? err.message : "Try again", variant: "destructive" }),
  });

  const incident = data?.incident;
  if (isLoading || !incident) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">Loading incident…</CardContent>
      </Card>
    );
  }

  const members = incident.members;
  const start = members[0]?.firstSeenAt ?? incident.startedAt;
  const byId = new Map(members.map((m) => [m.errorId, m]));
  const label = (errorId: number) => {
    const m = byId.get(errorId);
    return m ? `${m.service ? `${m.service}: ` : ""}${m.message}` : `Error ${errorId}`;
  };
  const memberIds = new Set(members.map((m) => m.errorId));
  const fixesByError = new Map<number, HealActionRow[]>();
  for (const a of heal.data?.actions ?? []) {
    if (a.errorLogId == null || !memberIds.has(a.errorLogId) || ["rejected", "expired"].includes(a.status)) continue;
    fixesByError.set(a.errorLogId, [...(fixesByError.get(a.errorLogId) ?? []), a]);
  }
  const fixes = Array.from(fixesByError.values()).map((list) => list[0]); // newest per error
  const fixed = fixes.filter((a) => a.status === "fixed");
  const waiting = fixes.filter((a) => a.status === "proposed").length;
  const inFlight = fixes.filter((a) => ["approved", "running", "succeeded"].includes(a.status)).length;
  const didntHelp = fixes.filter((a) => ["not_fixed", "failed"].includes(a.status)).length;
  const lastFixAt = Math.max(0, ...fixed.map((a) => new Date(a.finishedAt ?? 0).getTime()));
  const quietSinceFix = fixed.length > 0 && new Date(incident.lastSeenAt).getTime() <= lastFixAt;
  const healSummary = fixed.length
    ? `Auto-heal: ${fixed.map((a) => `${describeAction(a).replace(/^./, (c) => c.toLowerCase())} (runbook "${a.runbookName}")`).join("; ")}. The errors stopped afterwards.`
    : "";

  const ex = incident.explanation;
  const newSinceExplained = ex && members.length > incident.explainedMembers;

  return (
    <div className="min-w-0 space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-lg">Incident #{incident.id}</CardTitle>
            <StatusBadge status={incident.status} />
          </div>
          <CardDescription>
            Started {when(incident.startedAt)} · last error {when(incident.lastSeenAt)} · lasted{" "}
            {duration(incident.startedAt, incident.endedAt ?? incident.lastSeenAt)}
          </CardDescription>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {incident.services.map((s) => (
              <Badge key={s} variant="secondary" className="font-mono text-xs font-normal">
                {s}
              </Badge>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {members[0] && (
            <p className="text-sm">
              Started with <span className="font-medium">{label(members[0].errorId)}</span>
              {members.length > 1 &&
                `, then ${members.length - 1} more error${members.length > 2 ? "s" : ""} within ${duration(
                  start,
                  members[members.length - 1].firstSeenAt,
                )}.`}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">What happened, in order</CardTitle>
          <CardDescription>When each error first occurred during this incident.</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="space-y-2">
            {members.map((m, i) => {
              const role =
                ex?.rootCause?.errorId === m.errorId
                  ? { text: "Likely root cause", className: "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300" }
                  : ex?.unrelated.some((u) => u.errorId === m.errorId)
                    ? { text: "Probably unrelated", className: "bg-muted text-muted-foreground" }
                    : ex?.knockOn.some((k) => k.errorId === m.errorId)
                      ? { text: "Knock-on effect", className: "bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300" }
                      : null;
              return (
                <li key={m.errorId} className="flex gap-3 rounded-md border p-3 text-sm">
                  <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">
                    +{duration(start, m.firstSeenAt)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                      {i === 0 && (
                        <Badge variant="outline" className="gap-1">
                          <Flag className="h-3 w-3" /> Started here
                        </Badge>
                      )}
                      {role && (
                        <Badge variant="outline" className={role.className}>
                          {role.text}
                        </Badge>
                      )}
                      {m.service && (
                        <Badge variant="secondary" className="font-mono text-xs font-normal">
                          {m.service}
                        </Badge>
                      )}
                      <span className="text-xs text-muted-foreground">
                        {m.severity} · {m.errorType} · ×{m.occurrences}
                      </span>
                      {m.resolved && <CheckCircle className="h-3.5 w-3.5 text-emerald-600" aria-label="Resolved" />}
                    </div>
                    <p className="break-words">{m.message}</p>
                    {(fixesByError.get(m.errorId) ?? []).slice(0, 1).map((a) => (
                      <div key={a.id} className="mt-2 rounded-md bg-muted/50 px-2.5 py-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
                          <span className="font-medium">Auto-heal: {describeAction(a)}</span>
                          <HealStatusBadge status={a.status} />
                          {a.status === "proposed" && (
                            <a href="/admin" className="text-primary underline-offset-2 hover:underline">
                              Approve in Admin → Integrations → Auto-heal
                            </a>
                          )}
                        </div>
                        <HealProgress a={a} />
                      </div>
                    ))}
                  </div>
                </li>
              );
            })}
          </ol>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Brain className="h-4 w-4" /> AI explanation
            </CardTitle>
            <Button size="sm" variant={ex ? "outline" : "default"} onClick={() => explain.mutate()} disabled={explain.isPending}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${explain.isPending ? "animate-spin" : ""}`} />
              {explain.isPending ? "Asking the AI…" : ex ? "Explain again" : "Explain with AI"}
            </Button>
          </div>
          <CardDescription>
            Only runs when you click: one AI request, and the answer is saved.
            {ex && incident.explainedAt ? ` Last explained ${when(incident.explainedAt)}.` : ""}
          </CardDescription>
        </CardHeader>
        {ex && (
          <CardContent className="space-y-3 text-sm">
            {newSinceExplained && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                {members.length - incident.explainedMembers} error(s) joined after this explanation.
              </p>
            )}
            {ex.summary && <p className="leading-relaxed">{ex.summary}</p>}
            {ex.rootCause && (
              <div>
                <p className="font-medium">Likely root cause</p>
                <p className="text-muted-foreground">
                  {label(ex.rootCause.errorId)} — {ex.rootCause.why}
                </p>
              </div>
            )}
            {ex.knockOn.length > 0 && (
              <div>
                <p className="font-medium">Knock-on effects</p>
                <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                  {ex.knockOn.map((k) => (
                    <li key={k.errorId}>
                      {label(k.errorId)} — {k.why}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {ex.unrelated.length > 0 && (
              <div>
                <p className="font-medium">Probably unrelated (happened at the same time)</p>
                <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                  {ex.unrelated.map((u) => (
                    <li key={u.errorId}>
                      {label(u.errorId)} — {u.why}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {ex.warnings.length > 0 && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  <p className="mb-1 font-medium">Careful: some steps below can delete data or stop services.</p>
                  <ul className="space-y-1">
                    {ex.warnings.map((w, i) => (
                      <li key={i}>
                        <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-xs break-all">{w.command}</code>
                        <span className="ml-2">{w.risk}</span>
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {ex.resolutionSteps.length > 0 && (
              <div>
                <p className="font-medium">What to do</p>
                <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                  {ex.resolutionSteps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
              </div>
            )}
            <p className="text-xs text-muted-foreground">Confidence {Math.round(ex.confidence * 100)}% (the AI's own estimate)</p>
          </CardContent>
        )}
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Resolution</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {incident.resolution ? (
            <div className="rounded-md bg-emerald-50 p-3 dark:bg-emerald-950/30">
              <p className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle className="h-4 w-4" /> Resolved{incident.resolution.by ? ` by ${incident.resolution.by}` : ""},{" "}
                {when(incident.resolution.at)}
              </p>
              {incident.resolution.note && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{incident.resolution.note}</p>}
            </div>
          ) : (
            <>
              {fixes.length > 0 && (
                <div
                  className={`rounded-md p-3 ${
                    didntHelp
                      ? "bg-red-50 dark:bg-red-950/30"
                      : fixed.length === fixes.length
                        ? "bg-emerald-50 dark:bg-emerald-950/30"
                        : "bg-blue-50 dark:bg-blue-950/30"
                  }`}
                >
                  <p className="font-medium">
                    Auto-heal: {fixed.length} of {fixes.length} fix{fixes.length === 1 ? "" : "es"} worked
                    {waiting > 0 && ` · ${waiting} waiting for approval`}
                    {inFlight > 0 && ` · ${inFlight} in progress`}
                    {didntHelp > 0 && ` · ${didntHelp} didn't help`}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {didntHelp
                      ? "At least one fix did not stop its error: look into it before resolving."
                      : fixed.length === fixes.length && quietSinceFix
                        ? "Every fix worked and no error has come back since. It looks safe to resolve."
                        : fixed.length === fixes.length
                          ? "Every fix worked, but errors were seen after the last fix: check they have stopped before resolving."
                          : "Wait for the fixes to finish before resolving."}
                  </p>
                  {healSummary && !note && (
                    <Button size="sm" variant="outline" className="mt-2" onClick={() => setNote(healSummary)}>
                      Use this as the note
                    </Button>
                  )}
                </div>
              )}
              <label htmlFor={`incident-note-${id}`} className="font-medium">
                What fixed it?
              </label>
              <Textarea
                id={`incident-note-${id}`}
                rows={3}
                maxLength={2000}
                value={note}
                placeholder="e.g. Postgres had run out of connections; raised max_connections and restarted orders-db"
                onChange={(e) => setNote(e.target.value)}
              />
              <div className="flex items-end justify-between gap-3">
                <div className="text-xs text-muted-foreground">
                  <p>Resolving:</p>
                  <ul className="ml-4 list-disc">
                    <li>closes this incident and saves your note;</li>
                    <li>
                      marks its {members.length} error{members.length === 1 ? "" : "s"} resolved with the same note, so they leave the
                      open errors and the note shows as a past fix next time;
                    </li>
                    <li>sends a "resolved" alert to Slack and email.</li>
                  </ul>
                  <p>It does not run anything or change your systems.</p>
                </div>
                <Button size="sm" onClick={() => resolve.mutate()} disabled={!note.trim() || resolve.isPending}>
                  {resolve.isPending ? "Saving…" : "Resolve incident"}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
