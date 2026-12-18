import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { authManager } from "@/lib/auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ArrowDown, Pause, Play, Radio, Search, Trash2 } from "lucide-react";

type Level = "debug" | "info" | "warn" | "error" | "fatal" | "log";

interface LiveLine {
  seq: number;
  time: string;
  sourceId: number;
  source: string;
  level: Level;
  service?: string;
  logGroup?: string;
  logStream?: string;
  requestId?: string;
  message: string;
  stored: "stored" | "repeat" | null;
  errorId?: number;
}

interface LiveSource {
  id: number;
  name: string;
  kind: string;
  isActive: boolean;
  lastSeenAt: string | null;
}

type Status = "connecting" | "live" | "reconnecting" | "signed-out";

const MAX_LINES = 1000;

const LEVEL_STYLE: Record<Level, string> = {
  debug: "text-muted-foreground",
  log: "text-muted-foreground",
  info: "text-sky-600 dark:text-sky-400",
  warn: "text-amber-600 dark:text-amber-400",
  error: "text-red-600 dark:text-red-400",
  fatal: "text-white bg-red-600 rounded px-1",
};

const ROW_STYLE: Partial<Record<Level, string>> = {
  warn: "bg-amber-50/60 dark:bg-amber-950/20",
  error: "bg-red-50/70 dark:bg-red-950/25",
  fatal: "bg-red-100/80 dark:bg-red-950/40",
};

/**
 * Adds lines to the list and keeps it in timestamp order. Lines reach StackLens in batches per service, so lines
 * from different services in the same second often arrive out of order; sorting slots each one into place.
 * When the list is full, the lines received longest ago are dropped (lowest seq), not the ones with the oldest
 * timestamp, so a late batch with old timestamps is still shown. Lines with no valid time keep their arrival order.
 */
function mergeByTime(prev: LiveLine[], incoming: LiveLine[]): LiveLine[] {
  let next = prev.concat(incoming);
  if (next.length > MAX_LINES) {
    const cutoff = next.map((l) => l.seq).sort((a, b) => b - a)[MAX_LINES - 1];
    next = next.filter((l) => l.seq >= cutoff);
  }
  const t = (l: LiveLine) => {
    const ms = Date.parse(l.time);
    return isNaN(ms) ? Infinity : ms;
  };
  return next.sort((a, b) => t(a) - t(b) || a.seq - b.seq);
}

function timeOf(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "--:--:--";
  return d.toLocaleTimeString([], { hour12: false }) + "." + String(d.getMilliseconds()).padStart(3, "0");
}

/**
 * Live tail of everything StackLens receives at /api/ingest/logs (CloudWatch, Lambda, containers, servers).
 * Reads the server-sent event stream with fetch so the session token stays in the Authorization header.
 */
export default function LiveLogs() {
  const [sourceId, setSourceId] = useState("all");
  const [level, setLevel] = useState("all");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [held, setHeld] = useState<LiveLine[]>([]);
  const [sources, setSources] = useState<LiveSource[]>([]);
  const [status, setStatus] = useState<Status>("connecting");
  const [dropped, setDropped] = useState(0);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [followTail, setFollowTail] = useState(true);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const scrollRef = useRef<HTMLDivElement>(null);

  // (Re)connect whenever the server-side filters change.
  useEffect(() => {
    const controller = new AbortController();
    let retry = 0;
    let stopped = false;

    const add = (incoming: LiveLine[]) => {
      if (incoming.length === 0) return;
      // A source added after this page connected first shows up here; add it to the source menu.
      setSources((prev) => {
        const known = new Set(prev.map((s) => s.id));
        const extra: LiveSource[] = [];
        for (const l of incoming) {
          if (!known.has(l.sourceId)) {
            known.add(l.sourceId);
            extra.push({ id: l.sourceId, name: l.source, kind: "", isActive: true, lastSeenAt: l.time });
          }
        }
        return extra.length ? prev.concat(extra) : prev;
      });
      const target = pausedRef.current ? setHeld : setLines;
      target((prev) => mergeByTime(prev, incoming));
    };

    const run = async () => {
      while (!stopped) {
        const token = authManager.getToken();
        if (!token) {
          setStatus("signed-out");
          return;
        }
        const params = new URLSearchParams();
        if (sourceId !== "all") params.set("source", sourceId);
        if (level !== "all") params.set("level", level);
        try {
          setStatus(retry === 0 ? "connecting" : "reconnecting");
          const res = await fetch(`/api/ingest/live?${params}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (res.status === 401) {
            setStatus("signed-out");
            return;
          }
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          setStatus("live");
          retry = 0;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let cut: number;
            while ((cut = buf.indexOf("\n\n")) >= 0) {
              const chunk = buf.slice(0, cut);
              buf = buf.slice(cut + 2);
              const data = chunk
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trimStart())
                .join("\n");
              if (!data) continue;
              let msg: any;
              try {
                msg = JSON.parse(data);
              } catch {
                continue;
              }
              if (msg.type === "hello") {
                setSources(msg.sources ?? []);
                setLines(mergeByTime([], msg.lines ?? []));
                setHeld([]);
              } else if (msg.type === "lines") {
                add(msg.lines ?? []);
              } else if (msg.type === "dropped") {
                setDropped((d) => d + (msg.count || 0));
              }
            }
          }
        } catch (err: any) {
          if (controller.signal.aborted) return;
        }
        if (stopped) return;
        retry++;
        setStatus("reconnecting");
        await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** Math.min(retry, 5))));
      }
    };
    run();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [sourceId, level]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((l) =>
      [l.message, l.service, l.source, l.logGroup, l.logStream, l.requestId].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [lines, search]);

  // Keep the newest line in view unless the user has scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && followTail) el.scrollTop = el.scrollHeight;
  }, [visible, followTail]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setFollowTail(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  };

  const resume = () => {
    setLines((prev) => mergeByTime(prev, held));
    setHeld([]);
    setPaused(false);
    setFollowTail(true);
  };

  const errorCount = lines.filter((l) => l.level === "error" || l.level === "fatal").length;
  const liveSources = sources.filter((s) => s.isActive).length;

  return (
    <Card className="border-l-4 border-l-emerald-500">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Radio className="h-5 w-5 text-emerald-600" />
              <span>Live logs</span>
              <StatusPill status={status} />
            </CardTitle>
            <CardDescription className="mt-1">
              Lines from your log sources as they arrive: CloudWatch, Lambda, containers and servers. Errors are saved
              and marked; other lines are shown here only and not stored.
            </CardDescription>
          </div>
          <div className="text-right text-xs text-muted-foreground">
            <div>
              {lines.length} {lines.length === 1 ? "line" : "lines"} shown · {errorCount}{" "}
              {errorCount === 1 ? "error" : "errors"}
            </div>
            <div>
              {liveSources} of {sources.length} {sources.length === 1 ? "source" : "sources"} on
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={sourceId} onValueChange={setSourceId}>
            <SelectTrigger className="h-8 w-[190px]" aria-label="Source">
              <SelectValue placeholder="All sources" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              {sources.map((s) => (
                <SelectItem key={s.id} value={String(s.id)}>
                  {s.name}
                  {!s.isActive ? " (paused)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={level} onValueChange={setLevel}>
            <SelectTrigger className="h-8 w-[150px]" aria-label="Level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All levels</SelectItem>
              <SelectItem value="info">Info and above</SelectItem>
              <SelectItem value="warn">Warnings and above</SelectItem>
              <SelectItem value="error">Errors only</SelectItem>
            </SelectContent>
          </Select>
          <div className="relative min-w-[200px] flex-1">
            <Search className="absolute left-2 top-2 h-4 w-4 text-muted-foreground" />
            <Input
              className="h-8 pl-8"
              placeholder="Filter by text, service, request ID…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {paused ? (
            <Button size="sm" variant="default" onClick={resume}>
              <Play className="mr-1 h-4 w-4" />
              Resume{held.length > 0 ? ` (${held.length} new)` : ""}
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setPaused(true)}>
              <Pause className="mr-1 h-4 w-4" />
              Pause
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setLines([]);
              setHeld([]);
              setDropped(0);
            }}
          >
            <Trash2 className="mr-1 h-4 w-4" />
            Clear
          </Button>
        </div>

        {dropped > 0 && (
          <div className="rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
            {dropped.toLocaleString()} {dropped === 1 ? "line was" : "lines were"} skipped in this view because they
            arrived faster than it can show. Errors are still saved. Filter by source or level to see fewer lines.
          </div>
        )}

        <div className="relative">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className="h-[420px] overflow-y-auto rounded-md border bg-muted/30 font-mono text-xs"
            role="log"
            aria-live="off"
          >
            {visible.length === 0 ? (
              <EmptyState status={status} hasSources={sources.length > 0} filtered={lines.length > 0} />
            ) : (
              <ul className="divide-y divide-border/50">
                {visible.map((l) => (
                  <li key={l.seq} className={ROW_STYLE[l.level] ?? ""}>
                    <button
                      type="button"
                      className="flex w-full items-start gap-2 px-2 py-1 text-left hover:bg-muted/60"
                      onClick={() => setExpanded(expanded === l.seq ? null : l.seq)}
                    >
                      <span className="shrink-0 text-muted-foreground" title={new Date(l.time).toString()}>
                        {timeOf(l.time)}
                      </span>
                      <span className={`w-11 shrink-0 text-center font-semibold uppercase ${LEVEL_STYLE[l.level]}`}>
                        {l.level === "log" ? "—" : l.level}
                      </span>
                      <span className="max-w-[160px] shrink-0 truncate text-violet-700 dark:text-violet-300">
                        {l.service || l.source}
                      </span>
                      <span className={`min-w-0 flex-1 ${expanded === l.seq ? "whitespace-pre-wrap break-all" : "truncate"}`}>
                        {l.message}
                      </span>
                      {l.stored === "stored" && (
                        <Badge variant="destructive" className="h-4 shrink-0 px-1 text-[10px]">
                          saved
                        </Badge>
                      )}
                      {l.stored === "repeat" && (
                        <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px]">
                          repeat
                        </Badge>
                      )}
                    </button>
                    {expanded === l.seq && (
                      <div className="space-y-0.5 px-2 pb-2 pl-[7.5rem] text-[11px] text-muted-foreground">
                        <div>Source: {l.source}</div>
                        {l.logGroup && <div>Log group: {l.logGroup}</div>}
                        {l.logStream && <div>Log stream: {l.logStream}</div>}
                        {l.requestId && (
                          <div>
                            Request ID:{" "}
                            <button
                              type="button"
                              className="underline"
                              onClick={() => setSearch(l.requestId!)}
                              title="Show every line from this request"
                            >
                              {l.requestId}
                            </button>
                          </div>
                        )}
                        <div>Time: {new Date(l.time).toString()}</div>
                        {l.stored === "stored" && (
                          <div>
                            Saved as error{l.errorId ? ` #${l.errorId}` : ""} ·{" "}
                            <Link href="/all-errors" className="underline">
                              Open All Errors
                            </Link>
                          </div>
                        )}
                        {l.stored === "repeat" && (
                          <div>
                            Repeat of error{l.errorId ? ` #${l.errorId}` : ""}, which is still recurring: counted on that error, not saved again ·{" "}
                            <Link href="/all-errors" className="underline">
                              Open All Errors
                            </Link>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {!followTail && visible.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="absolute bottom-3 right-4 shadow"
              onClick={() => setFollowTail(true)}
            >
              <ArrowDown className="mr-1 h-4 w-4" />
              Newest
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function StatusPill({ status }: { status: Status }) {
  const map: Record<Status, [string, string]> = {
    live: ["Live", "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"],
    connecting: ["Connecting", "bg-muted text-muted-foreground"],
    reconnecting: ["Reconnecting", "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"],
    "signed-out": ["Signed out", "bg-muted text-muted-foreground"],
  };
  const [label, cls] = map[status];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
      {status === "live" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />}
      {label}
    </span>
  );
}

function EmptyState({ status, hasSources, filtered }: { status: Status; hasSources: boolean; filtered: boolean }) {
  let text: ReactNode;
  if (status === "signed-out") text = "Sign in again to see live logs.";
  else if (filtered) text = "No lines match the text filter.";
  else if (!hasSources)
    text = (
      <>
        No log sources yet. Add one under{" "}
        <Link href="/admin" className="underline">
          Admin → Integrations → Log sources
        </Link>{" "}
        to start receiving CloudWatch, Lambda or container logs.
      </>
    );
  else if (status === "live") text = "Waiting for logs. New lines appear here as soon as they arrive.";
  else text = "Connecting…";
  return <div className="flex h-full items-center justify-center p-6 text-center font-sans text-sm text-muted-foreground">{text}</div>;
}
