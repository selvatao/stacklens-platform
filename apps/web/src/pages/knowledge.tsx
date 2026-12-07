import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BookOpen, FileUp, Search } from "lucide-react";
import AdaptiveLayout from "@/components/adaptive-layout";
import { useToast } from "@/hooks/use-toast";
import { authenticatedRequest, authManager } from "@/lib/auth";

// Knowledge: equipment manuals the brief and the AI investigator cite (kiosk POC plan §6 phase 6a).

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
}

interface Hit extends Passage {
  title: string;
  version: number;
  matched_codes: string[];
  score: number;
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
            {source?.version_label ? ` (${source.version_label})` : ""} · {source?.passage_count} passages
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
                  <span className="text-sm text-muted-foreground">{p.section_path}</span>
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
      toast({ title: v.active ? "Switched on" : "Switched off", description: v.active ? "Other versions of this manual are off." : "Its passages are no longer searched or cited." });
      queryClient.invalidateQueries({ queryKey: ["/api/knowledge/sources"] });
    },
    onError: (e: Error) => toast({ title: "Not changed", description: e.message, variant: "destructive" }),
  });
  const sources = data?.sources ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BookOpen className="h-5 w-5" /> Manuals
        </CardTitle>
        <CardDescription>Only switched-on manuals are searched and cited. Open a manual to read its passages.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : error ? (
          <p className="text-sm text-destructive">Couldn't load manuals: {(error as Error).message}</p>
        ) : sources.length === 0 ? (
          <p className="text-sm text-muted-foreground">No manuals yet.{isAdmin ? " Import one above." : " An admin can import them."}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Short name</TableHead>
                <TableHead>Title</TableHead>
                <TableHead>Version</TableHead>
                <TableHead className="text-right">Passages</TableHead>
                <TableHead>Devices</TableHead>
                <TableHead>Imported</TableHead>
                <TableHead>Searched</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sources.map((s) => (
                <TableRow key={s.id} className={s.active ? "" : "text-muted-foreground"}>
                  <TableCell className="font-medium">{s.doc_ref}</TableCell>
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
  const [asked, setAsked] = useState<{ q: string; model: string } | null>(null);
  const { data, isFetching, error } = useQuery<{ hits: Hit[] }>({
    queryKey: ["/api/knowledge/search", asked?.q, asked?.model],
    queryFn: () =>
      authenticatedRequest("GET", `/api/knowledge/search?q=${encodeURIComponent(asked!.q)}${asked!.model ? `&device_model=${encodeURIComponent(asked!.model)}` : ""}&limit=5`),
    enabled: !!asked,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Search className="h-5 w-5" /> Try a search
        </CardTitle>
        <CardDescription>The same search the brief and the investigator use. Error codes such as PAY_TIMEOUT count most.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (q.trim()) setAsked({ q: q.trim(), model: model.trim() });
          }}
        >
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="PAY_TIMEOUT terminal says not paired" aria-label="Search the manuals" />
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
                {h.section_path} · {h.title} v{h.version}
              </span>
              {h.matched_codes.map((c) => (
                <Badge key={c} className="font-mono text-xs">
                  {c}
                </Badge>
              ))}
              <span className="ml-auto text-xs text-muted-foreground">score {h.score.toFixed(1)}</span>
            </div>
            <PassageText text={h.text} />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

export default function KnowledgePage() {
  const user = authManager.getUser();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  return (
    <AdaptiveLayout title="Knowledge" subtitle="Manuals the incident brief and the AI investigator search and cite">
      <div className="container mx-auto space-y-6 p-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5" /> How StackLens uses manuals
            </CardTitle>
            <CardDescription>
              Nothing is trained on these documents. When an incident needs it, StackLens searches the switched-on manuals and gives the best passages to
              the brief and the AI investigator as evidence, and every statement that relies on one names its reference. Switching a manual off removes it
              from new briefs and investigations at once.
            </CardDescription>
          </CardHeader>
        </Card>
        {isAdmin && <UploadCard />}
        <SourcesCard isAdmin={isAdmin} />
        <SearchCard />
      </div>
    </AdaptiveLayout>
  );
}
