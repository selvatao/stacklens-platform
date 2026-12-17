import { SHOW_KIOSK_FEATURES } from "@/lib/features";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Eye, Bot, ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { SEVERITY_COLORS, withAlpha } from "@/lib/constants";

interface ErrorLog {
  id: number;
  fileId?: number;
  lineNumber: number;
  timestamp: string | null;
  severity: string;
  errorType: string;
  message: string;
  fullText: string;
  resolved: boolean;
  aiSuggestion?: any;
  mlPrediction?: any;
  storeNumber?: string | null;
  kioskNumber?: string | null;
  /** Errors from log sources: how often it recurred, and when last. */
  occurrences?: number;
  lastSeenAt?: string | null;
  /** Errors from log sources: the service or container that logged it. */
  service?: string | null;
}

interface ErrorTableProps {
  errors: ErrorLog[];
  onViewDetails: (error: ErrorLog) => void;
  onGenerateSuggestion: (error: ErrorLog) => void;
  showLineNumbers?: boolean;
  /** Header for the number column: "Line" for one uploaded file; "Error #" where live sources mix in, since
   *  there each source numbers its own errors and the number is not a line in any file. */
  lineNumberLabel?: string;
  showTimestamp?: boolean;
  showFileName?: boolean;
  showStoreKiosk?: boolean;
  fileName?: string;
}

export default function ErrorTable({
  errors,
  onViewDetails,
  onGenerateSuggestion,
  showLineNumbers = true,
  lineNumberLabel = "Line",
  showTimestamp = true,
  showFileName = false,
  showStoreKiosk = SHOW_KIOSK_FEATURES,
  fileName,
}: ErrorTableProps) {
  const getSeverityColor = (severity: string) => {
    return (
      SEVERITY_COLORS[severity as keyof typeof SEVERITY_COLORS] ||
      SEVERITY_COLORS.medium
    );
  };

  const formatTimestamp = (timestamp: string | null) => {
    if (!timestamp) return "N/A";
    try {
      // Handle multiple timestamp formats
      let date: Date;
      
      // Check if it's already a valid date string
      if (timestamp.includes('T') || timestamp.includes('-')) {
        date = new Date(timestamp);
      } else {
        // Handle Unix timestamp (seconds or milliseconds)
        const numTimestamp = parseInt(timestamp);
        if (!isNaN(numTimestamp)) {
          // If timestamp is in seconds (10 digits), convert to milliseconds
          date = new Date(numTimestamp < 10000000000 ? numTimestamp * 1000 : numTimestamp);
        } else {
          throw new Error('Invalid timestamp format');
        }
      }
      
      // Verify the date is valid
      if (isNaN(date.getTime())) {
        throw new Error('Invalid date');
      }
      
      return date.toLocaleString();
    } catch (error) {
      console.warn('Failed to parse timestamp:', timestamp, error);
      return "Invalid Date";
    }
  };

  const truncateMessage = (message: string, maxLength: number = 80) => {
    if (message.length <= maxLength) return message;
    return message.substring(0, maxLength) + "...";
  };

  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            {showLineNumbers && <TableHead className="whitespace-nowrap">{lineNumberLabel}</TableHead>}
            {showTimestamp && <TableHead>Timestamp</TableHead>}
            {showFileName && <TableHead>File</TableHead>}
            {showStoreKiosk && <TableHead>Store</TableHead>}
            {showStoreKiosk && <TableHead>Kiosk</TableHead>}
            <TableHead>Severity</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Error Message</TableHead>
            <TableHead>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {errors.map((error) => (
            <TableRow key={error.id} className="hover:bg-muted/50">
              {showLineNumbers && (
                <TableCell className="text-muted-foreground">
                  {error.lineNumber}
                </TableCell>
              )}
              {showTimestamp && (
                <TableCell className="text-muted-foreground text-sm">
                  {formatTimestamp(error.timestamp)}
                </TableCell>
              )}
              {showFileName && (
                <TableCell className="text-muted-foreground">
                  {(error as any).filename || "Unknown"}
                </TableCell>
              )}
              {showStoreKiosk && (
                <TableCell className="text-muted-foreground">
                  {error.storeNumber || "N/A"}
                </TableCell>
              )}
              {showStoreKiosk && (
                <TableCell className="text-muted-foreground">
                  {error.kioskNumber || "N/A"}
                </TableCell>
              )}
              <TableCell>
                <Badge
                  variant="secondary"
                  className={cn("capitalize", `bg-severity-${error.severity}`)}
                  style={{
                    backgroundColor: withAlpha(getSeverityColor(error.severity), 0.12),
                    color: getSeverityColor(error.severity),
                    borderColor: withAlpha(getSeverityColor(error.severity), 0.25),
                  }}
                >
                  {error.severity}
                </Badge>
              </TableCell>
              <TableCell className="font-medium">{error.errorType}</TableCell>
              <TableCell className="max-w-md">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="min-w-0 truncate" title={error.message}>
                    {truncateMessage(error.message)}
                  </div>
                  {(error.occurrences ?? 1) > 1 && (
                    <Badge
                      variant="outline"
                      className="shrink-0"
                      title={`Happened ${error.occurrences!.toLocaleString()} times${error.lastSeenAt ? `, last at ${new Date(error.lastSeenAt).toLocaleString()}` : ""}`}
                    >
                      ×{error.occurrences!.toLocaleString()}
                    </Badge>
                  )}
                </div>
                {/* The service sits under the message so the row stays narrow. */}
                {error.service && (
                  <Badge
                    variant="secondary"
                    className="mt-1 max-w-full truncate font-mono text-xs font-normal"
                    title={`Service: ${error.service}`}
                  >
                    {error.service}
                  </Badge>
                )}
              </TableCell>
              <TableCell>
                <div className="flex items-center space-x-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onViewDetails(error)}
                    className="text-primary hover:text-primary"
                  >
                    <Eye className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onGenerateSuggestion(error)}
                    className="text-blue-600 hover:text-blue-700"
                  >
                    <Bot className="h-4 w-4" />
                  </Button>
                  {error.resolved && (
                    <div
                      className="w-2 h-2 bg-green-500 rounded-full"
                      title="Resolved"
                    />
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      {errors.length === 0 && (
        <div className="text-center py-8 text-muted-foreground">
          <ExternalLink className="h-8 w-8 mx-auto mb-2 opacity-50" />
          <p>No errors found</p>
        </div>
      )}
    </div>
  );
}
