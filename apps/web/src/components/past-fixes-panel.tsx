import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { CheckCircle, History, RotateCcw, ShieldCheck, User } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";

interface PastFix {
  key: string;
  kind: "person" | "auto_heal";
  note: string;
  by?: string;
  at?: string;
  errorId: number;
}

interface Resolution {
  resolved: boolean;
  note?: string;
  by?: string;
  at?: string;
}

const MAX_NOTE = 2000;

function when(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : d.toLocaleString();
}

/**
 * What fixed this kind of error before (people's notes and verified auto-heal actions), and a way to mark
 * this one resolved with what fixed it, so the next occurrence starts from that.
 */
export function PastFixesPanel({ errorId }: { errorId: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const key = [`/api/errors/${errorId}/past-fixes`];

  const { data } = useQuery<{ resolution: Resolution; fixes: PastFix[] }>({
    queryKey: key,
    queryFn: () => authenticatedRequest("GET", `/api/errors/${errorId}/past-fixes`),
    enabled: errorId > 0,
  });

  const save = useMutation({
    mutationFn: (action: "resolve" | "reopen") =>
      authenticatedRequest("POST", `/api/errors/${errorId}/${action}`, action === "resolve" ? { note } : undefined),
    onSuccess: (_res, action) => {
      setEditing(false);
      setNote("");
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.refetchQueries({ queryKey: ["/api/errors"] });
      toast({
        title: action === "resolve" ? "Marked resolved" : "Reopened",
        description:
          action === "resolve"
            ? "Your note will be shown, and given to the AI, the next time this error appears."
            : "The error is open again.",
      });
    },
    onError: (err) =>
      toast({ title: "Not saved", description: err instanceof Error ? err.message : "Try again", variant: "destructive" }),
  });

  if (!data) return null;
  const { resolution, fixes } = data;

  return (
    <Card data-testid="past-fixes-panel">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center space-x-2 text-base">
          <History className="h-4 w-4 text-emerald-600" />
          <span>Past fixes and resolution</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {fixes.length > 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              This error happened before. What fixed it then:
            </p>
            <ul className="space-y-2">
              {fixes.map((f) => (
                <li key={f.key} className="rounded-md border p-3 text-sm">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {f.kind === "auto_heal" ? (
                      <Badge variant="outline" className="gap-1">
                        <ShieldCheck className="h-3 w-3" /> Auto-heal, verified
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="gap-1">
                        <User className="h-3 w-3" /> {f.by ?? "Team member"}
                      </Badge>
                    )}
                    <span>{when(f.at)}</span>
                  </div>
                  <p className="whitespace-pre-wrap leading-relaxed">{f.note}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No recorded fix for this error yet. When it's fixed, mark it resolved and say what worked.
          </p>
        )}

        {resolution.resolved ? (
          <div className="flex items-start justify-between gap-3 rounded-md bg-emerald-50 p-3 text-sm dark:bg-emerald-950/30">
            <div>
              <p className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle className="h-4 w-4" /> Resolved{resolution.by ? ` by ${resolution.by}` : ""}
                {resolution.at ? `, ${when(resolution.at)}` : ""}
              </p>
              {resolution.note && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{resolution.note}</p>}
            </div>
            <Button size="sm" variant="outline" onClick={() => save.mutate("reopen")} disabled={save.isPending}>
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Reopen
            </Button>
          </div>
        ) : editing ? (
          <div className="space-y-2">
            <label htmlFor={`fix-note-${errorId}`} className="text-sm font-medium">
              What fixed it?
            </label>
            <Textarea
              id={`fix-note-${errorId}`}
              value={note}
              maxLength={MAX_NOTE}
              rows={3}
              placeholder="e.g. Raised the payment gateway timeout to 45s and restarted checkout-app"
              onChange={(e) => setNote(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button size="sm" onClick={() => save.mutate("resolve")} disabled={!note.trim() || save.isPending}>
                {save.isPending ? "Saving..." : "Mark resolved"}
              </Button>
            </div>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
            <CheckCircle className="mr-1.5 h-4 w-4" /> Mark resolved…
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
