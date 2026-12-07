import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BookOpen, ClipboardCheck, FileUp, Search, Ticket } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import AdaptiveLayout from "@/components/adaptive-layout";
import { useToast } from "@/hooks/use-toast";
import { authenticatedRequest, authManager } from "@/lib/auth";

// Knowledge: equipment manuals and past service tickets the brief and the AI investigator cite
// (kiosk POC plan §6 phases 6a and 6b).

interface Source {
  id: number;
  kind: string;
  doc_ref: string;
  title: string;
  version_label: string | null;
  version: number;
  file_name: string | null;
  file_type: string | null;
  device_models: string[];
  active: boolean;
  passage_count: number;
  details: { tickets?: number; confirmed_fixes?: number; redactions?: number; summarised_by_claude?: number; jql?: string } | null;
  created_at: string;
  uploaded_by: string | null;
}

interface Passage {
  id: number;
  ref: string;
  heading: string;
  section_path: string;
  text: string;
  error_codes: string[];
  device_models?: string[];
  words?: number;
  outcome?: string | null;
  confirmed_fix?: boolean | null;
}

const OUTCOME: Record<string, string> = {
  fixed: "fixed",
  wont_fix: "won't fix",
  duplicate: "duplicate",
  cannot_reproduce: "couldn't reproduce",
  open: "open",
  other: "closed",
};

function OutcomeBadge({ p }: { p: Passage }) {
  if (!p.outcome) return null;
  return <Badge variant={p.confirmed_fix ? "default" : "secondary"}>{p.confirmed_fix ? "confirmed fix" : OUTCOME[p.outcome] ?? p.outcome}</Badge>;
}

interface Hit extends Passage {
  kind: string;
  title: string;
  version: number;
  matched_codes: string[];
  score: number;
  semantic?: number | null;
}

const when = (s: string) => new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

function PassageText({ text, long = false }: { text: string; long?: boolean }) {
  const [open, setOpen] = useState(long);
  const short = text.length > 420 && !open;
  return (
    <div className="space-y-1">
      <pre className="whitespace-pre-wrap break-words font-sans text-sm text-muted-foreground">{short ? `${text.slice(0, 420)}…` : text}</pre>
      {text.length > 420 && !long && (
        <button type="button" className="text-xs text-primary underline-offset-2 hover:underline" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function UploadCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [docRef, setDocRef] = useState("");
  const [title, setTitle] = useState("");
  const [versionLabel, setVersionLabel] = useState("");
  const [models, setModels] = useState("");

  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append("file", file as File);
      if (docRef.trim()) form.append("doc_ref", docRef.trim());
      if (title.trim()) form.append("title", title.trim());
      if (versionLabel.trim()) form.append("version_label", versionLabel.trim());
      if (models.trim()) form.append("device_models", models.trim());
      return authenticatedRequest("POST", "/api/knowledge/sources", form);
    },
    onSuccess: (r: { doc_ref: string; version: number; passages: number; replaced: Array<{ version: number }> }) => {
      toast({
        title: `Imported ${r.doc_ref} version ${r.version}`,
        description: `${r.passages} passages.${r.replaced.length ? ` Version ${r.replaced.map((x) => x.version).join(", ")} switched off.` : ""}`,
      });
      setFile(null);
      setDocRef("");
      setTitle("");
      setVersionLabel("");
      setModels("");
      if (fileRef.current) fileRef.current.value = "";
      queryClient.invalidateQueries({ queryKey: ["/api/knowledge/sources"] });
    },
    onError: (e: Error) => toast({ title: "Not imported", description: e.message, variant: "destructive" }),
  });

  const pick = (f: File | null) => {
    setFile(f);
    if (f && !docRef) setDocRef((f.name.replace(/\.[^.]+$/, "").split(/[^A-Za-z0-9]+/).find(Boolean) ?? "").toUpperCase().slice(0, 16));
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileUp className="h-5 w-5" /> Import a manual
        </CardTitle>
        <CardDescription>
          Markdown, text, PDF or Word, up to 25 MB. The manual is split into passages by its headings. Importing a new version under the same short name
          switches the old version off; old versions stay listed.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-4 md:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (file) upload.mutate();
          }}
        >
          <div className="space-y-1.5 md:col-span-2">
            <Label htmlFor="kn-file">File</Label>
            <Input id="kn-file" ref={fileRef} type="file" accept=".md,.markdown,.txt,.pdf,.docx" onChange={(e) => pick(e.target.files?.[0] ?? null)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="kn-ref">Short name</Label>
            <Input id="kn-ref" value={docRef} onChange={(e) => setDocRef(e.target.value.toUpperCase())} placeholder="SK20" maxLength={16} />
            <p className="text-xs text-muted-foreground">Used in citations, for example SK20 §4.1.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="kn-title">Title</Label>
            <Input id="kn-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="From the document's first heading" maxLength={200} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="kn-version">Document version</Label>
            <Input id="kn-version" value={versionLabel} onChange={(e) => setVersionLabel(e.target.value)} placeholder="Revision C, March 2026" maxLength={60} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="kn-models">Device models</Label>
            <Input id="kn-models" value={models} onChange={(e) => setModels(e.target.value)} placeholder="SK-20, TP-7" />
          </div>
          <div className="md:col-span-2">
            <Button type="submit" disabled={!file || upload.isPending}>
              {upload.isPending ? "Importing…" : "Import"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

type TicketImport = { doc_ref: string; version: number; tickets: number; confirmed_fixes: number; redactions: number; summarised_by_claude: number; replaced: Array<{ version: number }> };

function TicketImportCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [docRef, setDocRef] = useState("");
  const [jql, setJql] = useState("");
  const { data: status } = useQuery<{ jira_configured: boolean; ai: { enabled: boolean; configured: boolean; model: string } }>({
    queryKey: ["/api/knowledge/tickets/status"],
    queryFn: () => authenticatedRequest("GET", "/api/knowledge/tickets/status"),
  });
  const done = (r: TicketImport) => {
    toast({
      title: `Imported ${r.doc_ref} version ${r.version}`,
      description: `${r.tickets} tickets, ${r.confirmed_fixes} confirmed fixes, ${r.redactions} personal details removed${r.summarised_by_claude ? `, ${r.summarised_by_claude} summarised by Claude` : ""}.${r.replaced.length ? ` Version ${r.replaced.map((x) => x.version).join(", ")} switched off.` : ""}`,
    });
    setFile(null);
    if (fileRef.current) fileRef.current.value = "";
    queryClient.invalidateQueries({ queryKey: ["/api/knowledge/sources"] });
  };
  const fail = (e: Error) => toast({ title: "Not imported", description: e.message, variant: "destructive" });
  const csv = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append("file", file as File);
      if (docRef.trim()) form.append("doc_ref", docRef.trim());
      return authenticatedRequest("POST", "/api/knowledge/tickets/csv", form);
    },
    onSuccess: done,
    onError: fail,
  });
  const jira = useMutation({
    mutationFn: () => authenticatedRequest("POST", "/api/knowledge/tickets/jira", { doc_ref: docRef.trim() || undefined, jql: jql.trim() || undefined }),
    onSuccess: done,
    onError: fail,
  });
  const busy = csv.isPending || jira.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Ticket className="h-5 w-5" /> Import past service tickets
        </CardTitle>
        <CardDescription>
          A CSV export from any ticket system, or resolved issues straight from Jira. Names, phone numbers, email addresses and card numbers are removed
          before anything is stored or sent to a model; reporter, assignee and other person columns are never stored. A ticket counts as a confirmed fix
          only when it was resolved as fixed and says what fixed it.
          {status?.ai.enabled
            ? ` Tickets without a cause or fix column are summarised by Claude (${status.ai.model}) after redaction.`
            : " Tickets without a fix column use their last comment as the fix."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="tk-file">CSV file</Label>
            <Input
              id="tk-file"
              ref={fileRef}
              type="file"
              accept=".csv,.tsv,.txt"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                if (f && !docRef) setDocRef((f.name.replace(/\.[^.]+$/, "").split(/[^A-Za-z0-9]+/).find(Boolean) ?? "").toUpperCase().slice(0, 16));
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tk-ref">Short name</Label>
            <Input id="tk-ref" value={docRef} onChange={(e) => setDocRef(e.target.value.toUpperCase())} placeholder="SR" maxLength={16} />
            <p className="text-xs text-muted-foreground">Groups this import's versions. Citations use each ticket's own key, for example SR-1021.</p>
          </div>
        </div>
        <Button type="button" disabled={!file || busy} onClick={() => csv.mutate()}>
          {csv.isPending ? "Importing…" : "Import CSV"}
        </Button>
        <div className="space-y-1.5 border-t pt-4">
          <Label htmlFor="tk-jql">From Jira</Label>
          {status && !status.jira_configured ? (
            <p className="text-sm text-muted-foreground">Jira isn't set up on this server. Add the JIRA_* settings, or your own Jira settings, to import from it.</p>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input id="tk-jql" value={jql} onChange={(e) => setJql(e.target.value)} placeholder="Resolved issues in the project (or your own JQL)" />
              <Button type="button" variant="outline" disabled={busy} onClick={() => jira.mutate()}>
                {jira.isPending ? "Importing…" : "Import from Jira"}
              </Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function PassagesDialog({ source, onClose }: { source: Source | null; onClose: () => void }) {
  const { data, isLoading } = useQuery<{ passages: Passage[] }>({
    queryKey: ["/api/knowledge/sources", source?.id, "passages"],
    queryFn: () => authenticatedRequest("GET", `/api/knowledge/sources/${source!.id}/passages`),
    enabled: !!source,
  });
  return (
    <Dialog open={!!source} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {source?.doc_ref} · {source?.title}
          </DialogTitle>
          <DialogDescription>
            Version {source?.version}
            {source?.version_label ? ` (${source.version_label})` : ""} · {source?.passage_count} {source?.kind === "tickets" ? "tickets" : "passages"}
          </DialogDescription>
        </DialogHeader>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="space-y-4">
            {(data?.passages ?? []).map((p) => (
              <div key={p.id} className="space-y-1 border-b pb-3 last:border-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{p.ref}</span>
                  {p.outcome ? <span className="text-sm">{p.heading}</span> : null}
                  <span className="text-sm text-muted-foreground">{p.section_path}</span>
                  <OutcomeBadge p={p} />
                  {p.error_codes.map((c) => (
                    <Badge key={c} variant="outline" className="font-mono text-xs">
                      {c}
                    </Badge>
                  ))}
                </div>
                <PassageText text={p.text} />
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SourcesCard({ isAdmin }: { isAdmin: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<Source | null>(null);
  const { data, isLoading, error } = useQuery<{ sources: Source[] }>({
    queryKey: ["/api/knowledge/sources"],
    queryFn: () => authenticatedRequest("GET", "/api/knowledge/sources"),
  });
  const toggle = useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) => authenticatedRequest("PUT", `/api/knowledge/sources/${id}`, { active }),
    onSuccess: (_r, v) => {
      toast({ title: v.active ? "Switched on" : "Switched off", description: v.active ? "Other versions under this short name are off." : "Its passages are no longer searched or cited." });
      queryClient.invalidateQueries({ queryKey: ["/api/knowledge/sources"] });
    },
    onError: (e: Error) => toast({ title: "Not changed", description: e.message, variant: "destructive" }),
  });
  const sources = data?.sources ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BookOpen className="h-5 w-5" /> Manuals and tickets
        </CardTitle>
        <CardDescription>Only switched-on sources are searched and cited. Open one to read its passages or tickets.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : error ? (
          <p className="text-sm text-destructive">Couldn't load sources: {(error as Error).message}</p>
        ) : sources.length === 0 ? (
          <p className="text-sm text-muted-foreground">No manuals or tickets yet.{isAdmin ? " Import some above." : " An admin can import them."}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Short name</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Title</TableHead>
                <TableHead>Version</TableHead>
                <TableHead className="text-right">Passages</TableHead>
                <TableHead className="text-right">Fixes</TableHead>
                <TableHead>Devices</TableHead>
                <TableHead>Imported</TableHead>
                <TableHead>Searched</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sources.map((s) => (
                <TableRow key={s.id} className={s.active ? "" : "text-muted-foreground"}>
                  <TableCell className="font-medium">{s.doc_ref}</TableCell>
                  <TableCell>{s.kind === "tickets" ? "Tickets" : "Manual"}</TableCell>
                  <TableCell className="min-w-[14rem]">
                    <button type="button" className="text-left text-primary underline-offset-2 hover:underline" onClick={() => setOpen(s)}>
                      {s.title}
                    </button>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {s.version}
                    {s.version_label ? <span className="text-muted-foreground"> · {s.version_label}</span> : null}
                  </TableCell>
                  <TableCell className="text-right">{s.passage_count}</TableCell>
                  <TableCell className="text-right">{s.kind === "tickets" ? s.details?.confirmed_fixes ?? "—" : "—"}</TableCell>
                  <TableCell>{s.device_models.join(", ") || "—"}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {when(s.created_at)}
                    {s.uploaded_by ? <span className="text-muted-foreground"> · {s.uploaded_by}</span> : null}
                  </TableCell>
                  <TableCell>
                    {isAdmin ? (
                      <Switch
                        checked={s.active}
                        disabled={toggle.isPending}
                        onCheckedChange={(v) => toggle.mutate({ id: s.id, active: v })}
                        aria-label={`Search ${s.doc_ref} version ${s.version}`}
                      />
                    ) : (
                      <Badge variant={s.active ? "default" : "secondary"}>{s.active ? "on" : "off"}</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <PassagesDialog source={open} onClose={() => setOpen(null)} />
    </Card>
  );
}

function SearchCard() {
  const [q, setQ] = useState("");
  const [model, setModel] = useState("");
  const [kind, setKind] = useState("manual");
  const [asked, setAsked] = useState<{ q: string; model: string; kind: string } | null>(null);
  const { data, isFetching, error } = useQuery<{ hits: Hit[] }>({
    queryKey: ["/api/knowledge/search", asked?.q, asked?.model, asked?.kind],
    queryFn: () =>
      authenticatedRequest(
        "GET",
        `/api/knowledge/search?q=${encodeURIComponent(asked!.q)}${asked!.model ? `&device_model=${encodeURIComponent(asked!.model)}` : ""}&kind=${asked!.kind}&limit=5`,
      ),
    enabled: !!asked,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Search className="h-5 w-5" /> Try a search
        </CardTitle>
        <CardDescription>
          The same search the brief and the investigator use. Error codes such as PAY_TIMEOUT count most. The brief uses only confirmed fixes from past tickets.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (q.trim()) setAsked({ q: q.trim(), model: model.trim(), kind });
          }}
        >
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="PAY_TIMEOUT terminal says not paired" aria-label="Search the knowledge" />
          <select
            className="h-10 rounded-md border border-input bg-background px-3 text-sm sm:w-44"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            aria-label="What to search"
          >
            <option value="manual">Manuals</option>
            <option value="tickets">Past tickets</option>
            <option value="manual,tickets">Both</option>
          </select>
          <Input className="sm:w-40" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Device (optional)" aria-label="Device model" />
          <Button type="submit" disabled={!q.trim() || isFetching}>
            Search
          </Button>
        </form>
        {error ? <p className="text-sm text-destructive">{(error as Error).message}</p> : null}
        {asked && data && data.hits.length === 0 && <p className="text-sm text-muted-foreground">No passage matches.</p>}
        {(data?.hits ?? []).map((h, n) => (
          <div key={h.id} className="space-y-1 border-b pb-3 last:border-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-muted-foreground">{n + 1}.</span>
              <span className="font-medium">{h.ref}</span>
              <span className="text-sm text-muted-foreground">
                {h.kind === "tickets" ? h.heading : h.section_path} · {h.title} v{h.version}
              </span>
              <OutcomeBadge p={h} />
              {h.matched_codes.map((c) => (
                <Badge key={c} className="font-mono text-xs">
                  {c}
                </Badge>
              ))}
              <span className="ml-auto text-xs text-muted-foreground">
                score {h.score.toFixed(1)}
                {h.semantic != null ? ` · meaning ${h.semantic.toFixed(2)}` : ""}
              </span>
            </div>
            <PassageText text={h.text} />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

// ---------- runbook drafts (phase 6c) ----------

interface RunbookBody {
  title: string;
  summary: string;
  confirm: string[];
  next_check: string;
  who_acts: string;
  steps: string[];
  escalate_when: string[];
}

interface RunbookDraftRow {
  id: number;
  incident_type: string;
  base_version: number | null;
  status: string;
  source: string;
  model: string | null;
  created_at: string;
  created_by: string | null;
  decided_by: string | null;
  approved_version: number | null;
  edit_class: string | null;
  warning_count: number;
}

interface RunbookDraftFull extends RunbookDraftRow {
  draft: RunbookBody & { changes: Array<{ text: string; evidence: string[] }>; step_evidence: string[][] };
  base: RunbookBody | null;
  current_version: number | null;
  evidence: Array<{ id: string; kind: string; ref?: string; text: string }>;
  dropped: string[];
  warnings: string[];
  error: string | null;
  reject_reason: string | null;
}

interface DraftStats {
  closeout: { approved: number; unchanged: number; small_edits: number; large_edits: number; small_or_no_edits_rate: number | null };
  runbook: { approved: number; rejected: number; unchanged: number; small_edits: number; large_edits: number; small_or_no_edits_rate: number | null };
}

const WHO_LABEL: Record<string, string> = { stacklens: "StackLens (playbook)", operator: "Operator", store_staff: "Store staff", technician: "Technician" };
const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const rate = (r: number | null) => (r == null ? "—" : `${Math.round(r * 100)}%`);

function RunbookReviewDialog({ id, isAdmin, onClose }: { id: number | null; isAdmin: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: d, isLoading } = useQuery<RunbookDraftFull>({
    queryKey: ["/api/knowledge/runbook-drafts", id],
    queryFn: () => authenticatedRequest("GET", `/api/knowledge/runbook-drafts/${id}`),
    enabled: id != null,
  });
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [reason, setReason] = useState("");
  const f = form ?? (d ? {
    title: d.draft.title, summary: d.draft.summary, confirm: d.draft.confirm.join("\n"), next_check: d.draft.next_check,
    who_acts: d.draft.who_acts, steps: d.draft.steps.join("\n"), escalate_when: d.draft.escalate_when.join("\n"),
  } : null);
  const set = (k: string, v: string) => setForm({ ...(f as Record<string, string>), [k]: v });
  const done = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/knowledge/runbook-drafts"] });
    queryClient.invalidateQueries({ queryKey: ["/api/knowledge/draft-stats"] });
    setForm(null);
    setReason("");
    onClose();
  };
  const approve = useMutation({
    mutationFn: () => authenticatedRequest("POST", `/api/knowledge/runbook-drafts/${id}/approve`, {
      title: f!.title, summary: f!.summary, confirm: lines(f!.confirm), next_check: f!.next_check, who_acts: f!.who_acts,
      steps: lines(f!.steps), escalate_when: lines(f!.escalate_when),
    }),
    onSuccess: (r: { incident_type: string; version: number; edit_class: string }) => {
      toast({ title: `Approved: ${r.incident_type} runbook version ${r.version}`, description: `Briefs and the investigator use it from now on (${r.edit_class === "unchanged" ? "approved as drafted" : `${r.edit_class} edits`}).` });
      done();
    },
    onError: (e: Error) => toast({ title: "Not approved", description: e.message, variant: "destructive" }),
  });
  const reject = useMutation({
    mutationFn: () => authenticatedRequest("POST", `/api/knowledge/runbook-drafts/${id}/reject`, { reason }),
    onSuccess: () => {
      toast({ title: "Draft rejected", description: "The current runbook stays as it is." });
      done();
    },
    onError: (e: Error) => toast({ title: "Not rejected", description: e.message, variant: "destructive" }),
  });
  const editable = isAdmin && d?.status === "draft";
  const field = (k: string, label: string, multi = false, hint?: string) => (
    <div className="space-y-1">
      <Label htmlFor={`rb-${k}`}>{label}</Label>
      {multi ? (
        <Textarea id={`rb-${k}`} rows={Math.min(10, Math.max(3, lines(f?.[k] ?? "").length + 1))} value={f?.[k] ?? ""} disabled={!editable} onChange={(e) => set(k, e.target.value)} />
      ) : (
        <Input id={`rb-${k}`} value={f?.[k] ?? ""} disabled={!editable} onChange={(e) => set(k, e.target.value)} />
      )}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
  return (
    <Dialog open={id != null} onOpenChange={(o) => { if (!o) { setForm(null); onClose(); } }}>
      <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Runbook draft #{id}{d ? ` · ${d.incident_type}` : ""}</DialogTitle>
          <DialogDescription>
            {d
              ? `Proposed next version of the ${d.incident_type} runbook (current version ${d.base_version ?? "none"}), written ${d.source === "claude" ? `by Claude (${d.model})` : "by rules"}. Status: ${d.status}${d.approved_version ? `, approved as version ${d.approved_version}` : ""}.`
              : "Loading…"}
          </DialogDescription>
        </DialogHeader>
        {isLoading || !d || !f ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="space-y-4 text-sm">
            {d.error && <p className="text-muted-foreground">The AI draft failed ({d.error}); this is the rules draft.</p>}
            {d.current_version !== d.base_version && d.status === "draft" && (
              <p className="text-destructive">The runbook changed since this draft was made (now version {d.current_version}). Draft again to approve.</p>
            )}
            {d.warnings.length > 0 && (
              <div className="rounded-md border border-destructive/50 p-2">
                <p className="font-medium text-destructive">Check before approving</p>
                <ul className="list-disc pl-5">{d.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              </div>
            )}
            <div>
              <p className="font-medium">What changed</p>
              {d.draft.changes.length ? (
                <ul className="list-disc pl-5">
                  {d.draft.changes.map((c, i) => (
                    <li key={i}>
                      {c.text} <span className="text-xs text-muted-foreground">({c.evidence.join(", ")})</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">No changes proposed: the evidence adds nothing to the current version.</p>
              )}
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {field("title", "Title")}
              <div className="space-y-1">
                <Label htmlFor="rb-who">Who acts</Label>
                <select id="rb-who" className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={f.who_acts} disabled={!editable}
                  onChange={(e) => set("who_acts", e.target.value)}>
                  {Object.entries(WHO_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
            </div>
            {field("summary", "Summary", true)}
            {field("confirm", "How to confirm it", true, "One per line.")}
            {field("next_check", "Safe next check")}
            {field("steps", "Steps", true, "One per line.")}
            {field("escalate_when", "Escalate when", true, "One per line.")}
            <Collapsible>
              <CollapsibleTrigger className="text-sm text-primary">Evidence ({d.evidence.length}) and the current version</CollapsibleTrigger>
              <CollapsibleContent className="space-y-1 pt-2 text-xs">
                {d.evidence.map((e) => (
                  <p key={e.id}>
                    <strong>{e.id}</strong> [{e.kind}] {e.text}
                  </p>
                ))}
                {d.dropped.length > 0 && <p className="text-muted-foreground">Dropped for citing nothing: {d.dropped.join("; ")}</p>}
              </CollapsibleContent>
            </Collapsible>
            {editable && (
              <div className="flex flex-col gap-2 border-t pt-3 sm:flex-row sm:items-center">
                <Button disabled={approve.isPending || d.current_version !== d.base_version} onClick={() => approve.mutate()}>
                  Approve as version {(d.base_version ?? 0) + 1}
                </Button>
                <Input className="sm:ml-auto sm:w-64" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" aria-label="Reason for rejecting" />
                <Button variant="outline" disabled={reject.isPending} onClick={() => reject.mutate()}>
                  Reject
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RunbookDraftsCard({ isAdmin }: { isAdmin: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [type, setType] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const { data } = useQuery<{ drafts: RunbookDraftRow[]; incident_types: string[]; ai: { enabled: boolean; model: string } }>({
    queryKey: ["/api/knowledge/runbook-drafts"],
    queryFn: () => authenticatedRequest("GET", "/api/knowledge/runbook-drafts"),
  });
  const { data: stats } = useQuery<DraftStats>({
    queryKey: ["/api/knowledge/draft-stats"],
    queryFn: () => authenticatedRequest("GET", "/api/knowledge/draft-stats"),
  });
  const make = useMutation({
    mutationFn: (): Promise<{ id: number }> => authenticatedRequest("POST", "/api/knowledge/runbook-drafts", { incident_type: type }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["/api/knowledge/runbook-drafts"] });
      setOpen(r.id);
    },
    onError: (e: Error) => toast({ title: "No draft", description: e.message, variant: "destructive" }),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ClipboardCheck className="h-5 w-5" /> Runbook drafts
        </CardTitle>
        <CardDescription>
          A proposed next version of a runbook, from the current version, the manuals, past tickets with a confirmed fix and StackLens's resolved
          incidents. {data?.ai.enabled ? `Written by Claude (${data.ai.model}).` : "Written by rules."} Nothing is used until an admin edits and approves it,
          which adds a new runbook version.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {stats && (
          <p className="text-sm text-muted-foreground">
            Approved with small or no edits: runbook drafts {rate(stats.runbook.small_or_no_edits_rate)} of {stats.runbook.approved}
            {stats.runbook.rejected ? ` (${stats.runbook.rejected} rejected)` : ""}; close-out drafts {rate(stats.closeout.small_or_no_edits_rate)} of{" "}
            {stats.closeout.approved}.
          </p>
        )}
        {isAdmin && (
          <div className="flex flex-col gap-2 sm:flex-row">
            <select className="h-10 rounded-md border border-input bg-background px-3 text-sm sm:w-64" value={type} onChange={(e) => setType(e.target.value)}
              aria-label="Incident type">
              <option value="">Choose an incident type</option>
              {(data?.incident_types ?? []).map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <Button disabled={!type || make.isPending} onClick={() => make.mutate()}>
              {make.isPending ? "Drafting…" : "Draft the next version"}
            </Button>
          </div>
        )}
        {(data?.drafts ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No drafts yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Incident type</TableHead>
                <TableHead>From version</TableHead>
                <TableHead>Written by</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.drafts ?? []).map((d) => (
                <TableRow key={d.id}>
                  <TableCell>
                    <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => setOpen(d.id)}>
                      {d.id}
                    </button>
                  </TableCell>
                  <TableCell>{d.incident_type}</TableCell>
                  <TableCell>{d.base_version ?? "—"}</TableCell>
                  <TableCell>{d.source === "claude" ? "Claude" : "Rules"}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    <Badge variant={d.status === "draft" ? "default" : "secondary"}>
                      {d.status === "approved" ? `approved as v${d.approved_version}` : d.status}
                    </Badge>
                    {d.edit_class ? <span className="ml-1 text-xs text-muted-foreground">{d.edit_class} edits</span> : null}
                    {d.status === "draft" && d.warning_count > 0 ? <span className="ml-1 text-xs text-destructive">{d.warning_count} to check</span> : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{when(d.created_at)}{d.created_by ? <span className="text-muted-foreground"> · {d.created_by}</span> : null}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <RunbookReviewDialog id={open} isAdmin={isAdmin} onClose={() => setOpen(null)} />
    </Card>
  );
}

export default function KnowledgePage() {
  const user = authManager.getUser();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  return (
    <AdaptiveLayout title="Knowledge" subtitle="Manuals and past tickets the incident brief and the AI investigator search and cite">
      <div className="container mx-auto space-y-6 p-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5" /> How StackLens uses manuals and tickets
            </CardTitle>
            <CardDescription>
              Nothing is trained on these documents. When an incident needs it, StackLens searches the switched-on manuals and past tickets and gives the
              best passages to the brief and the AI investigator as evidence, and every statement that relies on one names its reference (SK20 §4.1, or a
              ticket key such as SR-1021). Manuals say how to check or fix a fault; past tickets say what caused and fixed similar faults before. Switching a
              source off removes it from new briefs and investigations at once.
            </CardDescription>
          </CardHeader>
        </Card>
        {isAdmin && <UploadCard />}
        {isAdmin && <TicketImportCard />}
        <SourcesCard isAdmin={isAdmin} />
        <SearchCard />
        <RunbookDraftsCard isAdmin={isAdmin} />
      </div>
    </AdaptiveLayout>
  );
}
