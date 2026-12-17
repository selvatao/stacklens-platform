import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Copy, KeyRound, Plus, RadioTower, Trash2, X } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { IntakeQueue } from "./IntakeQueue";

type Kind = "cloudwatch" | "fluentbit" | "generic";
type MinLevel = "warning" | "error" | "critical";

export interface LogSource {
  id: number;
  name: string;
  kind: Kind;
  tokenPrefix: string;
  minLevel: MinLevel;
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  eventsReceived: number;
  errorsStored: number;
  lastError: string | null;
  /** Days to keep received errors; 0 keeps them forever. */
  retentionDays: number;
  errorsExpired: number;
  lastCleanupAt: string | null;
}

const KINDS: Record<Kind, string> = {
  cloudwatch: "CloudWatch (Lambda, ECS)",
  fluentbit: "Fluent Bit / Vector (containers, servers)",
  generic: "Other (HTTP JSON)",
};
const RETENTION_CHOICES = [7, 14, 30, 90, 180, 365, 0];

function retentionLabel(days: number): string {
  if (days === 0) return "Keep forever";
  if (days === 365) return "1 year";
  return `${days} days`;
}

/** The standard choices, plus a source's own value if it was set to something else through the API. */
function retentionChoices(current?: number): number[] {
  return current === undefined || RETENTION_CHOICES.includes(current) ? RETENTION_CHOICES : [...RETENTION_CHOICES, current].sort((a, b) => (a || 1e9) - (b || 1e9));
}

const LEVELS: Record<MinLevel, string> = {
  warning: "Warnings and above",
  error: "Errors and above",
  critical: "Critical only",
};

export function useLogSources() {
  return useQuery<{ endpoint: string; defaultRetentionDays?: number; sources: LogSource[] }>({
    queryKey: ["ingest-sources"],
    queryFn: () => authenticatedRequest("GET", "/api/ingest/sources"),
    refetchInterval: 15_000,
  });
}

function setupSteps(kind: Kind, endpoint: string, token: string): { title: string; code: string }[] {
  const url = new URL(endpoint);
  if (kind === "cloudwatch") {
    return [
      {
        title: "Option A, any AWS plan: 1. Create a Lambda function (Node.js 22) named stacklens-log-forwarder with this index.mjs",
        code: [
          "// Sends CloudWatch Logs batches to StackLens unchanged.",
          "export const handler = async (event) => {",
          "  if (!event?.awslogs?.data) return;",
          "  const res = await fetch(process.env.STACKLENS_URL, {",
          '    method: "POST",',
          '    headers: { "content-type": "application/json", "x-stacklens-token": process.env.STACKLENS_TOKEN },',
          "    body: JSON.stringify({ awslogs: { data: event.awslogs.data } }),",
          "    signal: AbortSignal.timeout(8000),",
          "  });",
          "  console.log(`StackLens replied ${res.status}`);",
          "  // Lambda retries a failed batch twice; a wrong token (401) will not succeed later.",
          "  if (res.status === 429 || res.status >= 500) throw new Error(`StackLens returned ${res.status}`);",
          "};",
        ].join("\n"),
      },
      {
        title: "2. Give it the address and token, and let CloudWatch Logs call it",
        code: [
          "aws lambda update-function-configuration \\",
          "  --function-name stacklens-log-forwarder --timeout 15 \\",
          `  --environment "Variables={STACKLENS_URL=${endpoint},STACKLENS_TOKEN=${token}}"`,
          "",
          "# Once per log group you subscribe in step 3:",
          "aws lambda add-permission \\",
          "  --function-name stacklens-log-forwarder \\",
          "  --statement-id cwlogs-<function-name> \\",
          "  --action lambda:InvokeFunction --principal logs.amazonaws.com \\",
          "  --source-arn 'arn:aws:logs:<region>:<account-id>:log-group:/aws/lambda/<function-name>:*' \\",
          "  --source-account <account-id>",
        ].join("\n"),
      },
      {
        title: "3. Subscribe each Lambda or ECS log group to the forwarder (never the forwarder's own log group)",
        code: [
          "# An empty pattern sends every line, so Live logs shows them all.",
          "# Use '?ERROR ?WARN ?Exception ?\"Task timed out\"' to send less.",
          "aws logs put-subscription-filter \\",
          "  --log-group-name /aws/lambda/<function-name> \\",
          "  --filter-name stacklens \\",
          "  --filter-pattern '' \\",
          "  --destination-arn arn:aws:lambda:<region>:<account-id>:function:stacklens-log-forwarder",
        ].join("\n"),
      },
      {
        title: "Option B, high volume (not on the AWS free plan): 1. Create an Amazon Data Firehose stream with an HTTP endpoint destination",
        code: [
          `HTTP endpoint URL:  ${endpoint}`,
          `Access key:         ${token}`,
          "Content encoding:   GZIP",
          "Buffer interval:    60 seconds or less (lower = closer to real time)",
          "Backup:             failed data only, to an S3 bucket",
        ].join("\n"),
      },
      {
        title: "2. Subscribe each Lambda or ECS log group to the Firehose stream",
        code: [
          "aws logs put-subscription-filter \\",
          "  --log-group-name /aws/lambda/<function-name> \\",
          "  --filter-name stacklens \\",
          `  --filter-pattern '?ERROR ?WARN ?Exception ?"Task timed out"' \\`,
          "  --destination-arn <firehose-stream-arn> \\",
          "  --role-arn <role-that-cloudwatch-logs-can-assume>",
        ].join("\n"),
      },
    ];
  }
  if (kind === "fluentbit") {
    return [
      {
        title: "Docker host: send each container's output to Fluent Bit (keep milliseconds)",
        code: [
          "docker run \\",
          "  --log-driver fluentd \\",
          "  --log-opt fluentd-address=127.0.0.1:24224 \\",
          "  --log-opt fluentd-sub-second-precision=true \\",
          "  --log-opt tag={{.Name}} \\",
          "  your-image",
        ].join("\n"),
      },
      {
        title: "Docker host: receive container logs and join stack traces into one entry",
        code: [
          "# If Fluent Bit itself runs in a container, publish the port only locally:",
          "#   -p 127.0.0.1:24224:24224",
          "[INPUT]",
          "    Name   forward",
          "    Listen 0.0.0.0",
          "    Port   24224",
          "",
          "[FILTER]",
          "    Name                  multiline",
          "    Match                 *",
          "    multiline.key_content log",
          "    multiline.parser      java, python, go",
        ].join("\n"),
      },
      {
        title: "Add this output to Fluent Bit (DaemonSet on EKS, or the agent on a Docker host)",
        code: [
          "[OUTPUT]",
          "    Name        http",
          "    Match       *",
          `    Host        ${url.hostname}`,
          `    Port        ${url.port || (url.protocol === "https:" ? 443 : 80)}`,
          `    URI         ${url.pathname}`,
          "    Format      json",
          "    Compress    gzip",
          `    tls         ${url.protocol === "https:" ? "On" : "Off"}`,
          `    Header      Authorization Bearer ${token}`,
        ].join("\n"),
      },
    ];
  }
  return [
    {
      title: "Send a JSON batch",
      code: [
        `curl -X POST ${endpoint} \\`,
        `  -H "Authorization: Bearer ${token}" \\`,
        '  -H "Content-Type: application/json" \\',
        `  -d '{"events":[{"message":"Payment service timeout","level":"error","service":"checkout"}]}'`,
      ].join("\n"),
    },
  ];
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

function timeAgo(iso: string | null): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

/** Sources that push logs to POST /api/ingest/logs, with their tokens and setup steps. */
export function LogSources() {
  const { toast } = useToast();
  const { data, isLoading, refetch } = useLogSources();
  const sources = data?.sources ?? [];
  const endpoint = data?.endpoint ?? `${window.location.origin}/api/ingest/logs`;
  const [kind, setKind] = useState<Kind>("cloudwatch");
  const [minLevel, setMinLevel] = useState<MinLevel>("error");
  const [retention, setRetention] = useState<string | null>(null);
  const newRetention = retention ?? String(data?.defaultRetentionDays ?? 30);
  const [issued, setIssued] = useState<{ source: LogSource; token: string; endpoint: string } | null>(null);

  const onError = (err: any) => toast({ title: "Error", description: err.message, variant: "destructive" });
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(() => toast({ title: "Copied" }), () => onError(new Error("Copy failed")));

  const create = useMutation({
    mutationFn: (body: Record<string, string | number>) => authenticatedRequest("POST", "/api/ingest/sources", body),
    onSuccess: (res: any) => { setIssued(res); refetch(); },
    onError,
  });
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: number; isActive?: boolean; retentionDays?: number }) =>
      authenticatedRequest("PATCH", `/api/ingest/sources/${id}`, body),
    onSuccess: (_res: any, vars) => {
      if (vars.retentionDays !== undefined) {
        toast({
          title: "Retention updated",
          description:
            vars.retentionDays === 0
              ? "Errors from this source are kept until you remove them."
              : `Errors older than ${retentionLabel(vars.retentionDays)} are removed within the hour.`,
        });
      }
      refetch();
    },
    onError,
  });
  const rotate = useMutation({
    mutationFn: (id: number) => authenticatedRequest("POST", `/api/ingest/sources/${id}/rotate`),
    onSuccess: (res: any) => { setIssued(res); refetch(); },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: number) => authenticatedRequest("DELETE", `/api/ingest/sources/${id}`),
    onSuccess: () => { toast({ title: "Source removed" }); refetch(); },
    onError,
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <RadioTower className="h-5 w-5" /> Log sources
            </CardTitle>
            <CardDescription>
              CloudWatch (Lambda, ECS), containers and servers push logs here. Errors are stored with uploaded-file
              errors and kept for each source's retention period; every line shows under Live logs on the Real-time page.
            </CardDescription>
          </div>
          <Badge variant="outline">{sources.filter((s) => s.isActive).length} active</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center gap-2 rounded-md border bg-muted/40 p-3 text-sm">
          <span className="text-muted-foreground shrink-0">Endpoint</span>
          <code className="truncate">{endpoint}</code>
          <Button type="button" size="icon" variant="ghost" className="ml-auto h-7 w-7 shrink-0" aria-label="Copy endpoint" onClick={() => copy(endpoint)}>
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>

        <IntakeQueue />

        {issued && (
          <Alert className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
            <KeyRound className="h-4 w-4" />
            <AlertTitle className="flex items-center justify-between">
              Token for {issued.source.name}: copy it now, it is not shown again
              <Button type="button" size="icon" variant="ghost" className="h-6 w-6" aria-label="Hide token" onClick={() => setIssued(null)}>
                <X className="h-4 w-4" />
              </Button>
            </AlertTitle>
            <AlertDescription className="space-y-4">
              <div className="flex items-center gap-2">
                <code className="break-all rounded bg-background px-2 py-1 text-xs">{issued.token}</code>
                <Button type="button" size="sm" variant="outline" onClick={() => copy(issued.token)}>
                  <Copy className="h-3 w-3 mr-1" /> Copy
                </Button>
              </div>
              {setupSteps(issued.source.kind, issued.endpoint, issued.token).map((step) => (
                <div key={step.title} className="space-y-1">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium">{step.title}</p>
                    <Button type="button" size="sm" variant="ghost" onClick={() => copy(step.code)}>
                      <Copy className="h-3 w-3 mr-1" /> Copy
                    </Button>
                  </div>
                  <pre className="overflow-x-auto rounded bg-background p-3 text-xs">{step.code}</pre>
                </div>
              ))}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-3">
          {isLoading && <p className="text-sm text-muted-foreground">Loading sources…</p>}
          {!isLoading && sources.length === 0 && (
            <p className="text-sm text-muted-foreground">No log sources yet. Add one below to get a token and setup steps.</p>
          )}
          {sources.map((s) => (
            <div key={s.id} className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{s.name}</span>
                  <Badge variant={s.isActive ? "default" : "outline"}>{s.isActive ? "Active" : "Paused"}</Badge>
                  <Badge variant="secondary">{KINDS[s.kind]?.split(" ")[0] ?? s.kind}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {LEVELS[s.minLevel]} · Last data {timeAgo(s.lastSeenAt)} · {plural(s.eventsReceived, "line")} received ·{" "}
                  {plural(s.errorsStored, "error")} stored · Token {s.tokenPrefix}…
                </p>
                <p className="text-xs text-muted-foreground">
                  {s.retentionDays === 0
                    ? "Errors kept forever"
                    : `Errors kept ${retentionLabel(s.retentionDays)}`}
                  {s.errorsExpired > 0 && ` · ${plural(s.errorsExpired, "older error")} removed`}
                  {s.retentionDays > 0 && s.lastCleanupAt && ` · Last cleanup ${timeAgo(s.lastCleanupAt)}`}
                </p>
                {s.lastError && <p className="text-xs text-destructive">Last problem: {s.lastError}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Select
                  value={String(s.retentionDays)}
                  onValueChange={(v) => {
                    const days = Number(v);
                    if (days > 0 && (s.retentionDays === 0 || days < s.retentionDays)) {
                      const ok = confirm(
                        `Keep errors from "${s.name}" for ${retentionLabel(days)}? Older errors are deleted within the hour and cannot be recovered. Errors with an AI analysis or feedback are kept.`,
                      );
                      if (!ok) return;
                    }
                    update.mutate({ id: s.id, retentionDays: days });
                  }}
                >
                  <SelectTrigger className="h-8 w-[130px]" aria-label={`How long to keep errors from ${s.name}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {retentionChoices(s.retentionDays).map((d) => (
                      <SelectItem key={d} value={String(d)}>
                        {retentionLabel(d)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Switch
                  checked={s.isActive}
                  aria-label={`${s.isActive ? "Pause" : "Resume"} ${s.name}`}
                  onCheckedChange={(isActive) => update.mutate({ id: s.id, isActive })}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={rotate.isPending}
                  onClick={() => { if (confirm(`Issue a new token for "${s.name}"? The current token stops working at once.`)) rotate.mutate(s.id); }}
                >
                  <KeyRound className="h-3 w-3 mr-1" /> New token
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Remove ${s.name}`}
                  onClick={() => { if (confirm(`Remove "${s.name}"? Its token stops working. Errors it already sent are kept.`)) remove.mutate(s.id); }}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            </div>
          ))}
        </div>

        <form
          className="space-y-4 border-t pt-6"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const name = String(new FormData(form).get("name") || "").trim();
            create.mutate({ name, kind, minLevel, retentionDays: Number(newRetention) }, { onSuccess: () => form.reset() });
          }}
        >
          <h3 className="text-sm font-semibold">Add a log source</h3>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-2">
              <Label htmlFor="source-name">Name</Label>
              <Input id="source-name" name="name" placeholder="prod-lambdas" pattern="[A-Za-z0-9][A-Za-z0-9._\-]{1,62}" required />
            </div>
            <div className="space-y-2">
              <Label>Type</Label>
              <Select value={kind} onValueChange={(v) => setKind(v as Kind)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(KINDS).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Store</Label>
              <Select value={minLevel} onValueChange={(v) => setMinLevel(v as MinLevel)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(LEVELS).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Keep errors for</Label>
              <Select value={newRetention} onValueChange={setRetention}>
                <SelectTrigger aria-label="Keep errors for"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {retentionChoices(Number(newRetention)).map((d) => (
                    <SelectItem key={d} value={String(d)}>{retentionLabel(d)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <Button type="submit" className="w-full" disabled={create.isPending}>
            <Plus className="h-4 w-4 mr-2" /> Add source and issue token
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
