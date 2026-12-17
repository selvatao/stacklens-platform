import { useState, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PastFixesPanel } from "@/components/past-fixes-panel";
import { StackTraceView } from "@/components/stack-trace-view";
import { IncidentLink } from "@/components/incident-link";
import { contextSummary, usableSuggestion } from "@/lib/ai-suggestion";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import ErrorTable from "@/components/error-table";
import { authenticatedRequest, authenticatedFetch } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import {
  X,
  FileText,
  Calendar,
  Clock,
  Activity,
  Download,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Bot,
  Brain,
  Target,
  Lightbulb,
  TrendingUp,
} from "lucide-react";
import { SEVERITY_COLORS, withAlpha } from "@/lib/constants";

interface ErrorLog {
  id: number;
  lineNumber: number;
  timestamp: string | null;
  severity: string;
  errorType: string;
  message: string;
  fullText: string;
  resolved: boolean;
  fileId?: number;
  aiSuggestion?: any;
  mlPrediction?: any;
}

interface AnalysisModalProps {
  isOpen: boolean;
  onClose: () => void;
  error: ErrorLog & { filename?: string };
  onGenerateSuggestion?: (error: ErrorLog) => void;
}

interface ErrorsResponse {
  errors: ErrorLog[];
  total: number;
}

// The ML Predictions tab is hidden: it scores keywords with fixed rules rather than a trained model, and log
// intake already sets each error's severity and type. Set to true to bring it back.
const SHOW_ML_PREDICTIONS = false;

export default function AnalysisModal({
  isOpen,
  onClose,
  error,
  onGenerateSuggestion,
}: AnalysisModalProps) {
  // File name is now included directly in the error object from the database query
  // No need for a separate API call
  const [activeTab, setActiveTab] = useState("details");
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize] = useState(10);
  const [selectedErrorId, setSelectedErrorId] = useState(error.id);
  const { toast } = useToast();
  // Ref to the scrollable modal body so we can reset scroll position
  const modalBodyRef = useRef<HTMLDivElement>(null);

  // Reset selectedErrorId when error changes
  useEffect(() => {
    setSelectedErrorId(error.id);
  }, [error.id]);

  // Fetch related errors based on error type and severity (not just same file)
  const { data: errorsData, isLoading } = useQuery({
    queryKey: ["related-errors", error.errorType, error.severity, currentPage],
    queryFn: async (): Promise<ErrorsResponse> => {
      // Fetch errors from all files with the same error type or severity
      const data = await authenticatedRequest(
        "GET",
        `/api/errors?errorType=${encodeURIComponent(error.errorType)}&severity=${error.severity}&page=${currentPage}&limit=${pageSize}`
      );
      console.log(`🔍 Related errors response:`, data);
      return {
        errors: data.errors || [],
        total: data.total || 0
      };
    },
    enabled: isOpen,
  });

  // Find the currently selected error from the errors list
  const currentError =
    error.id === selectedErrorId
      ? error
      : errorsData?.errors?.find((e) => e.id === selectedErrorId) || error;

  // Fetch ML prediction for the current error if not already available
  const { data: mlPrediction, isLoading: mlLoading, refetch: refetchMLPrediction } = useQuery({
    queryKey: ["ml-prediction", currentError.id],
    queryFn: async () => {
      console.log(`🔍 Fetching ML prediction for error ${currentError.id}`);
      try {
        const data = await authenticatedRequest(
          "POST",
          `/api/errors/${currentError.id}/prediction`,
          {}
        );
        console.log(`✅ ML prediction response:`, data);
        // authenticatedRequest already returns parsed JSON
        return data.prediction || data;
      } catch (err) {
        console.error(`❌ Failed to fetch ML prediction:`, err);
        return null;
      }
    },
    enabled: SHOW_ML_PREDICTIONS && isOpen && !currentError.mlPrediction,
    staleTime: 5 * 60 * 1000, // Cache for 5 minutes
  });

  // Merge ML prediction from query with existing prediction
  const effectiveMLPrediction = currentError.mlPrediction || mlPrediction;

  // Fetch error patterns for the file (using the original error's fileId)
  const { data: patternsData, isLoading: patternsLoading } = useQuery({
    queryKey: ["/api/files", error.fileId, "patterns"],
    queryFn: async (): Promise<{ patterns: any[] }> => {
      console.log(
        `🔍 Analysis Modal: Fetching patterns for file ${error.fileId}`
      );
      const data = await authenticatedRequest(
        "GET",
        `/api/files/${error.fileId}/patterns`
      );
      console.log(`🔍 Analysis Modal: Patterns response:`, data);
      return data;
    },
    enabled: isOpen && !!error.fileId,
  });

  const handleExport = async () => {
    try {
      const response = await authenticatedFetch(
        "GET",
        `/api/export/errors?fileId=${error.fileId}&format=csv`
      );
      if (!response.ok) {
        throw new Error(`Export failed: ${response.status} ${response.statusText}`);
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `error-analysis-${error.fileId}.csv`;
      a.click();
      window.URL.revokeObjectURL(url);

      toast({
        title: "Success",
        description: "Analysis exported successfully",
      });
    } catch (error) {
      toast({
        title: "Error",
        description: "Failed to export analysis",
        variant: "destructive",
      });
    }
  };

  const handleViewDetails = (selectedError: ErrorLog) => {
    // Switch to viewing this error's details in the same modal
    setSelectedErrorId(selectedError.id);
    setActiveTab("details"); // Switch to details tab to show the new error's context
    console.log("Switching to view details for error:", selectedError.id);
    // Scroll the modal body back to top so the full error details are visible
    if (modalBodyRef.current) {
      modalBodyRef.current.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const totalPages = Math.ceil((errorsData?.total || 0) / pageSize);
  const startIndex = (currentPage - 1) * pageSize + 1;
  const endIndex = Math.min(currentPage * pageSize, errorsData?.total || 0);

  const renderPagination = () => {
    const pages = [];
    const maxVisiblePages = 5;

    if (totalPages <= maxVisiblePages) {
      for (let i = 1; i <= totalPages; i++) {
        pages.push(i);
      }
    } else {
      if (currentPage <= 3) {
        pages.push(1, 2, 3, 4, 5);
        if (totalPages > 5) pages.push("...", totalPages);
      } else if (currentPage >= totalPages - 2) {
        pages.push(
          1,
          "...",
          totalPages - 4,
          totalPages - 3,
          totalPages - 2,
          totalPages - 1,
          totalPages
        );
      } else {
        pages.push(
          1,
          "...",
          currentPage - 1,
          currentPage,
          currentPage + 1,
          "...",
          totalPages
        );
      }
    }

    return (
      <div className="flex items-center justify-between mt-6">
        <div className="text-sm text-muted-foreground">
          Showing {startIndex}-{endIndex} of {errorsData?.total || 0} errors
        </div>
        <div className="flex items-center space-x-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setCurrentPage(Math.max(1, currentPage - 1))}
            disabled={currentPage === 1}
          >
            <ChevronLeft className="h-4 w-4" />
            Previous
          </Button>

          {pages.map((pageNum, index) => (
            <Button
              key={index}
              variant={pageNum === currentPage ? "default" : "outline"}
              size="sm"
              onClick={() =>
                typeof pageNum === "number" && setCurrentPage(pageNum)
              }
              disabled={pageNum === "..."}
              className="min-w-[2rem]"
            >
              {pageNum}
            </Button>
          ))}

          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setCurrentPage(Math.min(totalPages, currentPage + 1))
            }
            disabled={currentPage === totalPages}
          >
            Next
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    );
  };

  const getSeverityColor = (severity: string) => {
    return (
      SEVERITY_COLORS[severity as keyof typeof SEVERITY_COLORS] ||
      SEVERITY_COLORS.medium
    );
  };

  const formatFullText = (text: string) => {
    if (!text) return "";
    try {
      const parsed = JSON.parse(text);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return text;
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-6xl h-[90vh] overflow-hidden flex flex-col p-0 gap-0">
        <DialogHeader className="flex-shrink-0 flex flex-row items-center justify-between space-y-0 p-6 border-b bg-background sticky top-0 z-50">
          <DialogTitle>Analysis Details</DialogTitle>
          <div className="flex items-center space-x-2">
            {onGenerateSuggestion && (
              <Button
                size="sm"
                onClick={() => onGenerateSuggestion(currentError)}
              >
                <Brain className="h-4 w-4 mr-2" />
                {currentError.aiSuggestion ? "Regenerate AI Suggestion" : "Generate AI Suggestion"}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={handleExport}>
              <Download className="h-4 w-4 mr-2" />
              Export
            </Button>
            <Button variant="ghost" size="sm" onClick={onClose}>
              <X className="h-4 w-4" />
              <span className="sr-only">Close</span>
            </Button>
          </div>
        </DialogHeader>

        <div ref={modalBodyRef} className="flex-1 overflow-y-auto space-y-6 p-6">
          {/* Error Context */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <FileText className="h-5 w-5" />
                <span>Error Context</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <p className="text-sm text-muted-foreground">File Name</p>
                  <p className="font-medium">
                    {error.filename ||
                      (error.fileId ? `File #${error.fileId}` : "Unknown File")}
                  </p>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Line Number</p>
                  <p className="font-medium">{currentError.lineNumber}</p>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Timestamp</p>
                  <p className="font-medium">
                    {currentError.timestamp
                      ? new Date(currentError.timestamp).toLocaleString()
                      : "N/A"}
                  </p>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Error Type</p>
                  <p className="font-medium">{currentError.errorType}</p>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Severity</p>
                  <Badge
                    variant="secondary"
                    className="px-3 py-1"
                    style={{
                      backgroundColor: withAlpha(getSeverityColor(currentError.severity), 0.12),
                      color: getSeverityColor(currentError.severity),
                      borderColor: withAlpha(getSeverityColor(currentError.severity), 0.25),
                    }}
                  >
                    {currentError.severity}
                  </Badge>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Status</p>
                  <Badge
                    variant={currentError.resolved ? "default" : "secondary"}
                    className="px-3 py-1"
                  >
                    {currentError.resolved ? "Resolved" : "Open"}
                  </Badge>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">AI Analysis</p>
                  <div className="flex items-center space-x-2">
                    {currentError.aiSuggestion && (
                      <Lightbulb className="h-4 w-4 text-yellow-600" />
                    )}
                    {SHOW_ML_PREDICTIONS && currentError.mlPrediction && (
                      <Target className="h-4 w-4 text-blue-600" />
                    )}
                    {!currentError.aiSuggestion &&
                      !(SHOW_ML_PREDICTIONS && currentError.mlPrediction) && (
                        <span className="text-sm text-muted-foreground">
                          None
                        </span>
                      )}
                  </div>
                </div>
              </div>

              <div className="mt-4">
                <p className="text-sm text-muted-foreground mb-2">
                  Full Error Message
                </p>
                <div className="bg-muted rounded-lg p-3 font-mono text-sm whitespace-pre-wrap break-words overflow-x-auto">
                  {formatFullText(currentError.fullText)}
                </div>
              </div>

              <StackTraceView text={currentError.fullText} />
            </CardContent>
          </Card>

          <IncidentLink errorId={currentError.id} />

          <PastFixesPanel errorId={currentError.id} />

          {/* Tabs for different views */}
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className={`grid w-full ${SHOW_ML_PREDICTIONS ? "grid-cols-4" : "grid-cols-3"}`}>
              <TabsTrigger value="details">Related Errors</TabsTrigger>
              <TabsTrigger value="suggestions">AI Suggestions</TabsTrigger>
              {SHOW_ML_PREDICTIONS && <TabsTrigger value="predictions">ML Predictions</TabsTrigger>}
              <TabsTrigger value="patterns">Patterns</TabsTrigger>
            </TabsList>

            <TabsContent value="details" className="space-y-4">
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <CardTitle>Related Errors</CardTitle>
                    <Badge variant="secondary" className="text-xs px-3 py-1 max-w-[200px] truncate">
                      Same Type: {error.errorType}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent>
                  {isLoading ? (
                    <div className="flex justify-center py-8">
                      <RefreshCw className="h-6 w-6 animate-spin" />
                    </div>
                  ) : errorsData?.errors && errorsData.errors.length > 0 ? (
                    <>
                      <ErrorTable
                        errors={errorsData.errors}
                        onViewDetails={handleViewDetails}
                        onGenerateSuggestion={
                          onGenerateSuggestion || (() => {})
                        }
                        showLineNumbers={true}
                        showTimestamp={true}
                      />
                      {renderPagination()}
                    </>
                  ) : (
                    <div className="text-center py-8 text-muted-foreground">
                      <FileText className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p>No errors found</p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="suggestions" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2">
                    <Lightbulb className="h-5 w-5" />
                    <span>AI Suggestions</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {usableSuggestion(currentError.aiSuggestion) ? (
                    <div className="space-y-4">
                      <Alert>
                        <Bot className="h-4 w-4" />
                        <AlertDescription>
                          AI-powered analysis and resolution suggestions based
                          on error patterns.
                        </AlertDescription>
                      </Alert>

                      <div className="space-y-4">
                        <div>
                          <h4 className="font-medium mb-2">Root Cause</h4>
                          <p className="text-sm text-muted-foreground">
                            {currentError.aiSuggestion.rootCause}
                          </p>
                          {contextSummary(currentError.aiSuggestion.context).length > 0 && (
                            <p className="mt-2 text-xs text-muted-foreground">
                              <span className="font-medium">Based on:</span>{" "}
                              {contextSummary(currentError.aiSuggestion.context).join(" · ")}
                            </p>
                          )}
                          {currentError.aiSuggestion.auto && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Analysed automatically when the error first arrived.
                            </p>
                          )}
                        </div>

                        {!!currentError.aiSuggestion.warnings?.length && (
                          <Alert variant="destructive">
                            <AlertDescription>
                              <p className="font-medium mb-1">
                                Careful: some steps below can delete data or stop services. Run the read-only checks first and take a backup.
                              </p>
                              <ul className="space-y-1">
                                {currentError.aiSuggestion.warnings.map((w: { command: string; risk: string }, i: number) => (
                                  <li key={i} className="text-sm">
                                    <code className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-xs break-all">{w.command}</code>
                                    <span className="ml-2">{w.risk}</span>
                                  </li>
                                ))}
                              </ul>
                            </AlertDescription>
                          </Alert>
                        )}

                        <div>
                          <h4 className="font-medium mb-2">Resolution Steps</h4>
                          <ol className="text-sm text-muted-foreground space-y-1">
                            {currentError.aiSuggestion.resolutionSteps?.map(
                              (step: string, index: number) => (
                                <li key={index} className="flex items-start">
                                  <span className="bg-primary text-primary-foreground rounded-full w-5 h-5 flex items-center justify-center text-xs mr-3 mt-0.5">
                                    {index + 1}
                                  </span>
                                  <span>{step}</span>
                                </li>
                              )
                            )}
                          </ol>
                        </div>

                        {currentError.aiSuggestion.codeExample && (
                          <div>
                            <h4 className="font-medium mb-2">Code Example</h4>
                            <div className="bg-muted rounded-lg p-3 font-mono text-sm overflow-x-auto">
                              <pre>{currentError.aiSuggestion.codeExample}</pre>
                            </div>
                          </div>
                        )}

                        <div>
                          <h4 className="font-medium mb-2">
                            Prevention Measures
                          </h4>
                          <ul className="text-sm text-muted-foreground space-y-1">
                            {currentError.aiSuggestion.preventionMeasures?.map(
                              (measure: string, index: number) => (
                                <li key={index} className="flex items-start">
                                  <span className="text-green-600 mr-2">•</span>
                                  <span>{measure}</span>
                                </li>
                              )
                            )}
                          </ul>
                        </div>

                        <div className="flex items-center space-x-2">
                          <Badge variant="outline">
                            Confidence:{" "}
                            {Math.round(
                              (currentError.aiSuggestion.confidence || 0) *
                                (currentError.aiSuggestion.confidence <= 1
                                  ? 100
                                  : 1)
                            )}
                            %
                          </Badge>
                          {!!currentError.aiSuggestion.confidenceReasons?.length && (
                            <span className="text-xs text-muted-foreground">
                              {currentError.aiSuggestion.confidenceReasons.join(" · ")}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-8 text-muted-foreground">
                      <Lightbulb className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p>No AI suggestions available</p>
                      {onGenerateSuggestion && (
                        <Button
                          onClick={() => onGenerateSuggestion(currentError)}
                          className="mt-4"
                        >
                          Generate AI Suggestion
                        </Button>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            {SHOW_ML_PREDICTIONS && (
            <TabsContent value="predictions" className="space-y-4">
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between w-full">
                    <div className="flex items-center space-x-2">
                      <Target className="h-5 w-5" />
                      <span className="font-semibold">ML Predictions</span>
                    </div>
                    {!effectiveMLPrediction && (
                      <Button 
                        size="sm" 
                        variant="outline"
                        onClick={() => refetchMLPrediction()}
                        disabled={mlLoading}
                      >
                        {mlLoading ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Loading...
                          </>
                        ) : (
                          <>
                            <Target className="h-4 w-4 mr-2" />
                            Generate Prediction
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent>
                  {mlLoading ? (
                    <div className="flex justify-center py-8">
                      <RefreshCw className="h-6 w-6 animate-spin" />
                      <span className="ml-2">Generating ML prediction...</span>
                    </div>
                  ) : effectiveMLPrediction ? (
                    <div className="space-y-4">
                      <Alert>
                        <Activity className="h-4 w-4" />
                        <AlertDescription>
                          Machine learning model predictions based on historical
                          error patterns.
                        </AlertDescription>
                      </Alert>

                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div className="text-center p-4 bg-muted rounded-lg">
                          <div className="text-2xl font-bold">
                            {effectiveMLPrediction.severity || effectiveMLPrediction.predictedSeverity || 'N/A'}
                          </div>
                          <p className="text-sm text-muted-foreground">
                            Predicted Severity
                          </p>
                        </div>
                        <div className="text-center p-4 bg-muted rounded-lg">
                          <div className="text-2xl font-bold">
                            {effectiveMLPrediction.errorType || effectiveMLPrediction.predictedType || 'N/A'}
                          </div>
                          <p className="text-sm text-muted-foreground">
                            Predicted Type
                          </p>
                        </div>
                        <div className="text-center p-4 bg-muted rounded-lg">
                          <div className="text-2xl font-bold">
                            {Math.round(
                              (effectiveMLPrediction.confidence || 0) *
                                (effectiveMLPrediction.confidence <= 1
                                  ? 100
                                  : 1)
                            )}
                            %
                          </div>
                          <p className="text-sm text-muted-foreground">
                            Confidence
                          </p>
                        </div>
                      </div>

                      {effectiveMLPrediction.features && effectiveMLPrediction.features.length > 0 && (
                        <div>
                          <h4 className="font-medium mb-2">Key Features</h4>
                          <div className="flex flex-wrap gap-2">
                            {effectiveMLPrediction.features.map(
                              (feature: string, index: number) => (
                                <Badge key={index} variant="secondary">
                                  {feature}
                                </Badge>
                              )
                            )}
                          </div>
                        </div>
                      )}

                      {effectiveMLPrediction.probabilities && (
                        <div>
                          <h4 className="font-medium mb-2">Prediction Probabilities</h4>
                          <div className="space-y-2">
                            {Object.entries(effectiveMLPrediction.probabilities).map(
                              ([key, value]: [string, any], index: number) => (
                                <div key={index} className="flex items-center space-x-2">
                                  <span className="text-sm w-24">{key}:</span>
                                  <div className="flex-1 bg-muted rounded-full h-2">
                                    <div 
                                      className="bg-primary h-2 rounded-full" 
                                      style={{ width: `${(value * 100)}%` }}
                                    ></div>
                                  </div>
                                  <span className="text-sm text-muted-foreground w-12 text-right">
                                    {(value * 100).toFixed(1)}%
                                  </span>
                                </div>
                              )
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-center py-8 text-muted-foreground">
                      <Target className="h-8 w-8 mx-auto mb-4 opacity-50" />
                      <p className="font-medium mb-2">No ML predictions available</p>
                      <p className="text-sm mb-4">
                        Click "Generate Prediction" above to get ML model analysis
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
            )}

            <TabsContent value="patterns" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center space-x-2">
                    <TrendingUp className="h-5 w-5" />
                    <span>Error Patterns</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {!error.fileId ? (
                    <div className="text-center py-8 text-muted-foreground">
                      <TrendingUp className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p>File information not available</p>
                      <p className="text-sm">
                        Cannot analyze patterns without file ID
                      </p>
                    </div>
                  ) : patternsLoading ? (
                    <div className="flex justify-center py-8">
                      <RefreshCw className="h-6 w-6 animate-spin" />
                    </div>
                  ) : patternsData?.patterns &&
                    patternsData.patterns.length > 0 ? (
                    <div className="space-y-4">
                      <Alert>
                        <Activity className="h-4 w-4" />
                        <AlertDescription>
                          Errors from the same log file or log source, grouped by
                          message, with how often each happened.
                        </AlertDescription>
                      </Alert>

                      <div className="space-y-4">
                        {patternsData.patterns.map(
                          (pattern: any, index: number) => (
                            <div key={index} className="border rounded-lg p-4">
                              <div className="flex items-center justify-between mb-2">
                                <div className="flex items-center space-x-2">
                                  <Badge
                                    variant="secondary"
                                    style={{
                                      backgroundColor: withAlpha(getSeverityColor(pattern.severity || "medium"), 0.12),
                                      color: getSeverityColor(
                                        pattern.severity || "medium"
                                      ),
                                      borderColor: withAlpha(getSeverityColor(pattern.severity || "medium"), 0.25),
                                    }}
                                  >
                                    {pattern.severity || "medium"}
                                  </Badge>
                                  <Badge variant="outline">
                                    {(() => {
                                      const n = pattern.frequency || pattern.count || 1;
                                      return `${n} occurrence${n === 1 ? "" : "s"}`;
                                    })()}
                                  </Badge>
                                  {/^([\w.-]{1,30}): /.exec(pattern.pattern || "")?.[1] && (
                                    <Badge variant="outline" className="font-normal">
                                      {/^([\w.-]{1,30}): /.exec(pattern.pattern)![1]}
                                    </Badge>
                                  )}
                                </div>
                              </div>

                              <h4 className="font-medium mb-2 break-all overflow-hidden max-w-full">
                                {(pattern.pattern || "").replace(/^[\w.-]{1,30}: /, "") ||
                                  pattern.description ||
                                  "Error Pattern"}
                              </h4>

                              {pattern.regex && (
                                <div className="mb-2">
                                  <p className="text-sm text-muted-foreground mb-1">
                                    Pattern Regex:
                                  </p>
                                  <div className="bg-muted rounded p-2 font-mono text-xs overflow-x-auto whitespace-pre-wrap break-all">
                                    {pattern.regex}
                                  </div>
                                </div>
                              )}

                              {pattern.examples &&
                                pattern.examples.length > 0 && (
                                  <div className="mb-2">
                                    <p className="text-sm text-muted-foreground mb-1">
                                      Example Errors:
                                    </p>
                                    <div className="space-y-1">
                                      {pattern.examples
                                        .slice(0, 3)
                                        .map(
                                          (
                                            example: string,
                                            exIndex: number
                                          ) => (
                                            <div
                                              key={exIndex}
                                              className="bg-muted rounded p-2 text-xs font-mono break-all overflow-hidden"
                                            >
                                              {example}
                                            </div>
                                          )
                                        )}
                                      {pattern.examples.length > 3 && (
                                        <p className="text-sm text-muted-foreground">
                                          +{pattern.examples.length - 3} more
                                          examples
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                )}

                              {pattern.category && (
                                <div className="flex items-center space-x-2">
                                  <Badge variant="outline">
                                    {pattern.category}
                                  </Badge>
                                  {pattern.confidence && (
                                    <Badge variant="outline">
                                      {Math.round(pattern.confidence * 100)}%
                                      confidence
                                    </Badge>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-8 text-muted-foreground">
                      <TrendingUp className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p>No error patterns discovered for this analysis</p>
                      <p className="text-sm">
                        The system automatically discovers patterns from
                        recurring errors in your log files.
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </div>
      </DialogContent>
    </Dialog>
  );
}
