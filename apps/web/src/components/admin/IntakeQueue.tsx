import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleOff, Layers, RotateCcw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";

/** GET /api/ingest/queue */
export interface QueueStats {
  enabled: boolean;
  worker: boolean;
  connected?: boolean;
  waiting?: number;
  active?: number;
  delayed?: number;
  failed?: number;
  completed?: number;
  error?: string;
}

type Tone = "ok" | "warn" | "off";

export function queueState(s: QueueStats | undefined): { tone: Tone; label: string; detail: string } {
  if (!s || !s.enabled) {
    return {
      tone: "off",
      label: "Off",
      detail: "No REDIS_URL set: batches are processed during the request and can be lost if the server restarts.",
    };
  }
  if (!s.connected) {
    return {
      tone: "warn",
      label: "Redis unreachable",
      detail: "Batches are processed during the request until Redis answers again. Nothing is being dropped.",
    };
  }
  if (!s.worker) {
    return { tone: "warn", label: "Queuing only", detail: "This server queues batches; another process must run the worker." };
  }
  return {
    tone: "ok",
    label: "On",
    detail: "Batches are saved to Redis before the sender is answered, then processed; failed ones are retried.",
  };
}

const TONE: Record<Tone, string> = {
  ok: "bg-green-100 text-green-800 dark:bg-green-950/40 dark:text-green-300",
  warn: "bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  off: "bg-muted text-muted-foreground",
};

/** Status of the log intake queue (BullMQ on Redis), shown inside the Log sources card. */
export function IntakeQueue() {
  const { toast } = useToast();
  const { data, refetch, isError } = useQuery<QueueStats>({
    queryKey: ["ingest-queue"],
    queryFn: () => authenticatedRequest("GET", "/api/ingest/queue"),
    refetchInterval: 5000,
  });
  const retry = useMutation({
    mutationFn: () => authenticatedRequest("POST", "/api/ingest/queue/retry-failed"),
    onSuccess: (res: any) => {
      toast({ title: "Failed batches queued again", description: `${res.retried} batch${res.retried === 1 ? "" : "es"} will be processed again.` });
      refetch();
    },
    onError: (err: any) => toast({ title: "Error", description: err.message, variant: "destructive" }),
  });

  const state = isError
    ? { tone: "warn" as Tone, label: "Status unavailable", detail: "Could not read the queue status from the server." }
    : queueState(data);
  const Icon = state.tone === "ok" ? CheckCircle2 : state.tone === "warn" ? TriangleAlert : CircleOff;
  const failed = data?.failed ?? 0;
  const counts: [string, number | undefined, string?][] = [
    ["Waiting", (data?.waiting ?? 0) + (data?.delayed ?? 0)],
    ["Processing", data?.active],
    ["Failed", data?.failed, failed > 0 ? "text-destructive" : undefined],
    ["Done, last hour", data?.completed],
  ];

  return (
    <div className="rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Layers className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <span className="font-medium">Intake queue</span>
        <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${TONE[state.tone]}`}>
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          {state.label}
        </span>
        {failed > 0 && (
          <Button type="button" size="sm" variant="outline" className="ml-auto h-7 gap-1.5 text-xs" disabled={retry.isPending} onClick={() => retry.mutate()}>
            <RotateCcw className="h-3.5 w-3.5" />
            Retry {failed} failed
          </Button>
        )}
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">{state.detail}</p>
      {data?.enabled && data.connected && (
        <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {counts.map(([label, n, cls]) => (
            <div key={label} className="rounded bg-muted/40 px-2.5 py-1.5">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className={`text-base font-medium tabular-nums ${cls ?? ""}`}>{(n ?? 0).toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      )}
      {failed > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Failed batches were tried 8 times and are kept for 7 days. The source's last error says why; retry once it is fixed.
        </p>
      )}
    </div>
  );
}
