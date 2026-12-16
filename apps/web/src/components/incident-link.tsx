import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Layers } from "lucide-react";
import { authenticatedRequest } from "@/lib/auth";

interface IncidentRef {
  id: number;
  status: "ongoing" | "ended" | "resolved";
  members: number;
  services: string[];
}

/** "Part of incident #3 (4 errors, ongoing)" when this error was grouped with others. Hidden otherwise. */
export function IncidentLink({ errorId }: { errorId: number }) {
  const { data } = useQuery<{ incident: IncidentRef | null }>({
    queryKey: [`/api/incidents/by-error/${errorId}`],
    queryFn: () => authenticatedRequest("GET", `/api/incidents/by-error/${errorId}`),
    enabled: errorId > 0,
  });
  const incident = data?.incident;
  if (!incident) return null;
  return (
    <Link
      href={`/incidents?id=${incident.id}`}
      className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
    >
      <Layers className="h-4 w-4 shrink-0" />
      <span>
        Part of <span className="font-medium">incident #{incident.id}</span>: {incident.members} errors across{" "}
        {incident.services.length} service{incident.services.length === 1 ? "" : "s"} ({incident.status}). See what happened first →
      </span>
    </Link>
  );
}
