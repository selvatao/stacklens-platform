import { useState, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import { authenticatedRequest } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import {
  X,
  Brain,
  Search,
  Wrench,
  Code,
  Shield,
  Download,
  CheckCircle,
  Copy,
  ExternalLink,
  Lightbulb,
  Target,
  RefreshCw,
  AlertTriangle,
  Info,
  FileText,
} from "lucide-react";
import { SEVERITY_COLORS } from "@/lib/constants";
import { HealPanel } from "@/components/admin/AutoHeal";

interface ErrorLog {
  id: number;
  lineNumber: number;
  timestamp: string | null;
  severity: string;
  errorType: string;
  message: string;
  fullText: string;
  resolved: boolean;
  aiSuggestion?: {
    rootCause: string;
    howCaused?: string;
    resolutionSteps: string[];
    codeExample?: string;
    preventionMeasures: string[];
    confidence: number;
    detailedExplanation?: string;
    impact?: string;
    relatedLogs?: string[];
    provider?: string;
    confidenceReasons?: string[];
    warnings?: { command: string; risk: string }[];
    context?: {
      source?: string;
      sourceKind?: string;
      service?: string;
      occurrences?: number;
      nearbyLines?: number;
      runbooks?: string[];
    };
  };
}

/** A saved "analysis unavailable" placeholder is not an answer: show the Generate button instead. */
function usableSuggestion(s: ErrorLog["aiSuggestion"] | undefined) {
  if (!s) return undefined;
  if (s.provider === "fallback") return undefined;
  if (!s.confidence && /^Analysis unavailable/i.test(s.rootCause || "")) return undefined;
  return s;
}

/** "Based on: AWS CloudWatch Logs · checkout-app · 176 times · 15 earlier log lines" */
function contextSummary(ctx: NonNullable<ErrorLog["aiSuggestion"]>["context"]): string[] {
  if (!ctx) return [];
  const parts: string[] = [];
  if (ctx.sourceKind) parts.push(ctx.sourceKind);
  if (ctx.service) parts.push(`service ${ctx.service}`);
  if (ctx.occurrences && ctx.occurrences > 1) parts.push(`${ctx.occurrences} occurrences`);
  if (ctx.nearbyLines) parts.push(`${ctx.nearbyLines} earlier log line${ctx.nearbyLines === 1 ? "" : "s"}`);
  if (ctx.runbooks?.length) parts.push(`auto-heal runbook “${ctx.runbooks.join("”, “")}”`);
  return parts;
}

interface AISuggestionModalProps {
  isOpen: boolean;
  onClose: () => void;
  error: ErrorLog;
  onSuggestionGenerated?: (errorId: number, suggestion: any) => void;
}

export default function AISuggestionModal({
  isOpen,
  onClose,
  error,
  onSuggestionGenerated,
}: AISuggestionModalProps) {
  const [isGenerating, setIsGenerating] = useState(false);
  const [suggestion, setSuggestion] = useState(usableSuggestion(error?.aiSuggestion));
  const [lastFailure, setLastFailure] = useState<string | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Debug logging
  console.log(
    `🤖 AI Suggestion Modal: Error ID ${error?.id}, has aiSuggestion:`,
    !!error?.aiSuggestion
  );
  if (error?.aiSuggestion) {
    console.log(
      `🤖 AI Suggestion Modal: aiSuggestion data:`,
      error.aiSuggestion
    );
  }

  // ✅ FIX: Declare mutation BEFORE using it in useEffect
  const generateSuggestionMutation = useMutation({
    mutationFn: async () => {
      if (!error?.id || error.id <= 0) {
        throw new Error(`Invalid error ID: ${error?.id}`);
      }
      console.log(`Generating suggestion for error ID: ${error.id}`);
      const response = await authenticatedRequest(
        "POST",
        `/api/errors/${error.id}/suggestion`
      );
      // authenticatedRequest already returns JSON, no need to call .json()
      return response;
    },
    onSuccess: (data) => {
      console.log("✅ AI Suggestion Success Response:", data);
      const newSuggestion = data.suggestion || data;
      console.log("✅ Setting suggestion:", newSuggestion);
      setSuggestion(newSuggestion);
      setLastFailure(null);
      // Notify parent so it can update selectedError immediately (no stale ref issue)
      if (onSuggestionGenerated && error?.id) {
        onSuggestionGenerated(error.id, newSuggestion);
      }
      // Force refetch (more reliable than invalidate with staleTime:Infinity)
      queryClient.refetchQueries({ queryKey: ["/api/errors"] });
      toast({
        title: "Success",
        description: "AI suggestion generated successfully",
      });
    },
    onError: (err) => {
      const message = err instanceof Error && err.message ? err.message : "Failed to generate AI suggestion";
      setLastFailure(message);
      toast({
        title: "No AI suggestion",
        description: message,
        variant: "destructive",
      });
    },
  });

  // Reset suggestion and generating state when error changes or modal opens/closes
  useEffect(() => {
    setSuggestion(usableSuggestion(error?.aiSuggestion));
    setLastFailure(null);
    setIsGenerating(false); // Reset generating state
  }, [error?.id, error?.aiSuggestion, isOpen]);

  // Reset generating state when mutation completes
  useEffect(() => {
    if (!generateSuggestionMutation.isPending && isGenerating) {
      setIsGenerating(false);
    }
  }, [generateSuggestionMutation.isPending, isGenerating]);

  const handleGenerateSuggestion = async () => {
    setIsGenerating(true);
    try {
      await generateSuggestionMutation.mutateAsync();
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyCode = async () => {
    if (suggestion?.codeExample) {
      await navigator.clipboard.writeText(suggestion.codeExample);
      toast({
        title: "Copied",
        description: "Code example copied to clipboard",
      });
    }
  };

  const handleExportSolution = async () => {
    try {
      const content = {
        error: {
          message: error.message,
          severity: error.severity,
          errorType: error.errorType,
          lineNumber: error.lineNumber,
        },
        suggestion: suggestion,
        timestamp: new Date().toISOString(),
      };

      const blob = new Blob([JSON.stringify(content, null, 2)], {
        type: "application/json",
      });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ai-solution-${error.id}.json`;
      a.click();
      window.URL.revokeObjectURL(url);

      toast({
        title: "Success",
        description: "Solution exported successfully",
      });
    } catch (error) {
      toast({
        title: "Error",
        description: "Failed to export solution",
        variant: "destructive",
      });
    }
  };

  const getSeverityColor = (severity: string) => {
    return (
      SEVERITY_COLORS[severity as keyof typeof SEVERITY_COLORS] ||
      SEVERITY_COLORS.medium
    );
  };

  const isSuggestionPending =
    isGenerating || generateSuggestionMutation.isPending;

  // Early return if error is invalid
  if (!error || !error.id || error.id <= 0) {
    return null;
  }

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent
        className="max-w-4xl max-h-[90vh] overflow-hidden flex flex-col"
        aria-describedby="ai-suggestion-description"
      >
        <DialogHeader className="flex-shrink-0">
          <div className="flex items-center justify-between">
            <DialogTitle className="flex items-center space-x-2">
              <Brain className="h-5 w-5" />
              <span>AI Resolution Suggestion</span>
            </DialogTitle>
          </div>
          <div id="ai-suggestion-description" className="sr-only">
            AI-powered analysis and resolution suggestions for error:{" "}
            {error.errorType} with {error.severity} severity
          </div>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-6">
          {/* Error Context */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center space-x-2 text-base">
                <Target className="h-4 w-4" />
                <span>Error Context</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <p className="text-sm text-muted-foreground">Severity</p>
                  <Badge
                    variant="secondary"
                    style={{
                      backgroundColor: `${getSeverityColor(error.severity)}20`,
                      color: getSeverityColor(error.severity),
                      borderColor: `${getSeverityColor(error.severity)}40`,
                    }}
                  >
                    {error.severity}
                  </Badge>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Error Type</p>
                  <p className="font-medium">{error.errorType || "Unknown"}</p>
                </div>
                <div className="md:col-span-2">
                  <p className="text-sm text-muted-foreground">
                    Full Error Message
                  </p>
                  <div className="mt-2 bg-muted rounded-lg p-3 font-mono text-sm max-h-40 overflow-y-auto break-words">
                    {error.fullText ||
                      error.message ||
                      "No error message available"}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          <HealPanel errorId={error.id} />

          {/* AI Analysis */}
          {suggestion ? (
            <div className="space-y-6">
              {/* Root Cause Analysis */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2 text-base">
                    <Search className="h-4 w-4 text-blue-600" />
                    <span>Root Cause Analysis</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-muted-foreground leading-relaxed">
                    {suggestion?.rootCause}
                  </p>
                  {contextSummary(suggestion?.context).length > 0 && (
                    <p className="mt-3 text-xs text-muted-foreground">
                      <span className="font-medium">Based on:</span>{" "}
                      {contextSummary(suggestion?.context).join(" · ")}
                    </p>
                  )}
                </CardContent>
              </Card>

              {/* Commands that can delete data or stop services */}
              {!!suggestion?.warnings?.length && (
                <Alert variant="destructive" data-testid="ai-risky-commands">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>
                    <p className="font-medium mb-2">
                      Careful: {suggestion.warnings.length === 1 ? "one step" : `${suggestion.warnings.length} steps`} below can delete data or stop services.
                      Run the read-only checks first, and take a backup before any of these.
                    </p>
                    <ul className="space-y-1.5">
                      {suggestion.warnings.map((w, i) => (
                        <li key={i} className="text-sm">
                          <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-xs break-all">{w.command}</code>
                          <span className="ml-2">{w.risk}</span>
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {/* Definition of this error */}
              {suggestion?.howCaused && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center space-x-2 text-base">
                      <AlertTriangle className="h-4 w-4 text-yellow-600" />
                      <span>Definition of This Error</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-muted-foreground leading-relaxed">
                      {suggestion.howCaused}
                    </p>
                  </CardContent>
                </Card>
              )}

              {/* Detailed Explanation */}
              {suggestion?.detailedExplanation && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center space-x-2 text-base">
                      <Info className="h-4 w-4 text-cyan-600" />
                      <span>Detailed Explanation</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-muted-foreground leading-relaxed">
                      {suggestion.detailedExplanation}
                    </p>
                  </CardContent>
                </Card>
              )}

              {/* Impact */}
              {suggestion?.impact && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center space-x-2 text-base">
                      <AlertTriangle className="h-4 w-4 text-red-600" />
                      <span>Impact</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-muted-foreground leading-relaxed">
                      {suggestion.impact}
                    </p>
                  </CardContent>
                </Card>
              )}

              {/* Related Logs */}
              {suggestion?.relatedLogs && suggestion.relatedLogs.length > 0 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center space-x-2 text-base">
                      <FileText className="h-4 w-4 text-gray-600" />
                      <span>Related Log Entries</span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ul className="space-y-2">
                      {suggestion.relatedLogs.map((log, idx) => (
                        <li
                          key={idx}
                          className="bg-muted rounded p-2 font-mono text-xs"
                        >
                          {log}
                        </li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
              )}

              {/* Resolution Steps */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2 text-base">
                    <Wrench className="h-4 w-4 text-orange-600" />
                    <span>Resolution Steps</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ol className="space-y-3">
                    {suggestion?.resolutionSteps?.map((step, index) => (
                      <li key={index} className="flex items-start space-x-3">
                        <span className="bg-primary text-primary-foreground rounded-full w-6 h-6 flex items-center justify-center text-sm font-medium flex-shrink-0 mt-0.5">
                          {index + 1}
                        </span>
                        <span className="text-muted-foreground leading-relaxed">
                          {step}
                        </span>
                      </li>
                    ))}
                  </ol>
                </CardContent>
              </Card>

              {/* Code Example */}
              {suggestion?.codeExample && (
                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between">
                      <CardTitle className="flex items-center space-x-2 text-base">
                        <Code className="h-4 w-4 text-green-600" />
                        <span>Code Example</span>
                      </CardTitle>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleCopyCode}
                        className="flex items-center space-x-2"
                      >
                        <Copy className="h-4 w-4" />
                        <span>Copy</span>
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <div className="bg-slate-900 text-slate-100 rounded-lg p-4 overflow-x-auto">
                      <pre className="text-sm leading-relaxed">
                        <code>{suggestion?.codeExample}</code>
                      </pre>
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* Prevention Measures */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2 text-base">
                    <Shield className="h-4 w-4 text-blue-600" />
                    <span>Prevention Measures</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="space-y-3">
                    {suggestion?.preventionMeasures?.map((measure, index) => (
                      <li key={index} className="flex items-start space-x-3">
                        <CheckCircle className="h-5 w-5 text-green-600 flex-shrink-0 mt-0.5" />
                        <span className="text-muted-foreground leading-relaxed">
                          {measure}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>

              {/* Confidence Score */}
              <Alert>
                <Lightbulb className="h-4 w-4" />
                <AlertDescription>
                  <div className="flex items-center justify-between">
                    <span>Confidence</span>
                    <Badge variant="outline" className="ml-2">
                      {Math.round(
                        (suggestion?.confidence || 0) *
                          (suggestion?.confidence <= 1 ? 100 : 1)
                      )}
                      %
                    </Badge>
                  </div>
                  {!!suggestion?.confidenceReasons?.length && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {suggestion.confidenceReasons.join(" · ")}
                    </p>
                  )}
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            /* No Suggestion Available */
            <Card>
              <CardContent className="py-12">
                <div className="text-center">
                  <Brain className="h-16 w-16 mx-auto mb-4 text-muted-foreground/50" />
                  <h3 className="text-lg font-medium mb-2">
                    {lastFailure ? "AI analysis didn't work this time" : "No AI Suggestion Available"}
                  </h3>
                  <p className="text-muted-foreground mb-6">
                    {lastFailure ??
                      "Generate an AI-powered analysis and resolution suggestion for this error."}
                  </p>
                  <Button
                    onClick={handleGenerateSuggestion}
                    disabled={isSuggestionPending}
                    className="flex items-center space-x-2"
                  >
                    {isSuggestionPending ? (
                      <RefreshCw className="h-4 w-4 animate-spin" />
                    ) : (
                      <Brain className="h-4 w-4" />
                    )}
                    <span>
                      {isSuggestionPending
                        ? "Generating..."
                        : lastFailure
                          ? "Try again"
                          : "Generate AI Suggestion"}
                    </span>
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>

        {/* Footer Actions */}
        {suggestion && (
          <div className="flex-shrink-0 border-t pt-4">
            <div className="flex justify-end space-x-3">
              <Button
                variant="outline"
                onClick={handleGenerateSuggestion}
                disabled={isSuggestionPending}
              >
                <RefreshCw
                  className={
                    isSuggestionPending
                      ? "h-4 w-4 mr-2 animate-spin"
                      : "h-4 w-4 mr-2"
                  }
                />
                {isSuggestionPending ? "Regenerating..." : "Regenerate"}
              </Button>
              <Button variant="outline" onClick={handleExportSolution}>
                <Download className="h-4 w-4 mr-2" />
                Export Solution
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
