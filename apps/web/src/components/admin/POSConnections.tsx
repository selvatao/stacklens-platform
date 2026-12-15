import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, RefreshCw, ShoppingCart, Trash2 } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";

export interface POSConnection {
  id: string;
  name: string;
  endpoint: string;
  syncInterval: string;
  errorTracking: boolean;
  performanceMonitoring: boolean;
  customEvents: boolean;
  isActive: boolean;
  lastSync: string;
  createdAt: string;
}

const INTERVALS: Record<string, string> = {
  realtime: "Realtime (live)",
  "30s": "Every 30 seconds",
  "1m": "Every minute",
  "5m": "Every 5 minutes",
  "10m": "Every 10 minutes",
};

export function usePOSConnections() {
  return useQuery<POSConnection[]>({
    queryKey: ["pos-connections"],
    queryFn: () => authenticatedRequest("GET", "/api/pos-integration/connections"),
  });
}

/** POS connections, from /api/pos-integration (held in the API's memory, so they reset when it restarts). */
export function POSConnections() {
  const { toast } = useToast();
  const { data: connections = [], isLoading, refetch } = usePOSConnections();
  const [syncInterval, setSyncInterval] = useState("realtime");
  const [flags, setFlags] = useState({ errorTracking: true, performanceMonitoring: true, customEvents: true });

  const onError = (err: any) => toast({ title: "Error", description: err.message, variant: "destructive" });

  const create = useMutation({
    mutationFn: (body: Record<string, any>) => authenticatedRequest("POST", "/api/pos-integration/connections", body),
    onSuccess: () => { toast({ title: "POS connection added" }); refetch(); },
    onError,
  });
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string; isActive: boolean }) =>
      authenticatedRequest("PUT", `/api/pos-integration/connections/${id}`, body),
    onSuccess: () => refetch(),
    onError,
  });
  const sync = useMutation({
    mutationFn: (id: string) => authenticatedRequest("POST", `/api/pos-integration/sync/${id}`),
    onSuccess: (res: any) => { toast({ title: "Sync started", description: res?.message }); refetch(); },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => authenticatedRequest("DELETE", `/api/pos-integration/connections/${id}`),
    onSuccess: () => { toast({ title: "POS connection removed" }); refetch(); },
    onError,
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShoppingCart className="h-5 w-5" /> POS Applications
            </CardTitle>
            <CardDescription>
              Point of Sale applications sending errors and metrics to StackLens. Connections are kept in the
              API's memory and are lost when it restarts.
            </CardDescription>
          </div>
          <Badge variant="outline">
            {connections.filter((c) => c.isActive).length} of {connections.length} active
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-3">
          {isLoading && <p className="text-sm text-muted-foreground">Loading connections…</p>}
          {!isLoading && connections.length === 0 && (
            <p className="text-sm text-muted-foreground">No POS applications connected yet.</p>
          )}
          {connections.map((c) => (
            <div key={c.id} className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium truncate">{c.name}</span>
                  <Badge variant={c.isActive ? "default" : "outline"}>{c.isActive ? "Active" : "Paused"}</Badge>
                </div>
                <p className="text-xs text-muted-foreground break-all">{c.endpoint}</p>
                <p className="text-xs text-muted-foreground">
                  {INTERVALS[c.syncInterval] ?? c.syncInterval} · Last sync{" "}
                  {c.lastSync ? new Date(c.lastSync).toLocaleString() : "never"}
                  {" · "}
                  {[c.errorTracking && "errors", c.performanceMonitoring && "performance", c.customEvents && "custom events"]
                    .filter(Boolean)
                    .join(", ") || "nothing tracked"}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Switch
                  checked={c.isActive}
                  aria-label={`${c.isActive ? "Pause" : "Resume"} ${c.name}`}
                  onCheckedChange={(isActive) => update.mutate({ id: c.id, isActive })}
                />
                <Button size="sm" variant="outline" disabled={!c.isActive || sync.isPending} onClick={() => sync.mutate(c.id)}>
                  <RefreshCw className="h-3 w-3 mr-1" /> Sync
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Remove ${c.name}`}
                  onClick={() => { if (confirm(`Remove the POS connection "${c.name}"?`)) remove.mutate(c.id); }}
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
            const data = Object.fromEntries(new FormData(form));
            create.mutate({ ...data, syncInterval, ...flags }, { onSuccess: () => form.reset() });
          }}
        >
          <h3 className="font-semibold text-sm">Add a POS application</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="pos-name">Name</Label>
              <Input id="pos-name" name="name" placeholder="Store A, main counter" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="pos-endpoint">API endpoint URL</Label>
              <Input id="pos-endpoint" name="endpoint" type="url" placeholder="https://your-pos-api.example.com/api" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="pos-key">API key</Label>
              <Input id="pos-key" name="apiKey" type="password" autoComplete="off" required />
            </div>
            <div className="space-y-2">
              <Label>Sync interval</Label>
              <Select value={syncInterval} onValueChange={setSyncInterval}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(INTERVALS).map(([v, label]) => (
                    <SelectItem key={v} value={v}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {([
              ["errorTracking", "Error tracking"],
              ["performanceMonitoring", "Performance monitoring"],
              ["customEvents", "Custom events"],
            ] as const).map(([key, label]) => (
              <label key={key} className="flex items-center justify-between gap-2 rounded-md border p-3 text-sm">
                {label}
                <Switch checked={flags[key]} onCheckedChange={(v) => setFlags((f) => ({ ...f, [key]: v }))} />
              </label>
            ))}
          </div>
          <Button type="submit" className="w-full" disabled={create.isPending}>
            <Plus className="h-4 w-4 mr-2" /> Connect POS application
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
