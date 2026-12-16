import { SHOW_KIOSK_FEATURES } from "@/lib/features";
import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import AdaptiveLayout from "@/components/adaptive-layout";
import ProgressBar from "@/components/progress-bar";
import { authenticatedRequest, authManager } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import {
  FileText,
  Calendar,
  AlertTriangle,
  CheckCircle,
  Trash2,
  Download,
  Eye,
  Clock,
  TrendingUp,
  RefreshCw,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";

interface AnalysisHistory {
  id: number;
  fileId: number;
  userId: number;
  filename: string;
  fileType: string;
  fileSize: number;
  uploadTimestamp: string;
  analysisTimestamp: string;
  status: "pending" | "processing" | "completed" | "failed";
  progress: number;
  currentStep: string;
  totalErrors: number;
  criticalErrors: number;
  highErrors: number;
  mediumErrors: number;
  lowErrors: number;
  processingTime: number;
  modelAccuracy: number;
  storeNumber?: string | null; // Store number from log file
  kioskNumber?: string | null; // Kiosk number from log file
  // Additional fields from API
  analysisDate?: string; // Backward compatibility
  fileName?: string; // From file lookup
}

interface LogFile {
  id: number;
  filename: string;
  originalName: string;
  size: number;
  analysisStatus: string;
  uploadedAt: string;
  analysisId?: number; // Add analysis ID link
}

interface ErrorPattern {
  pattern: string;
  count: number;
  severity: string;
  errorType: string;
  examples: string[];
}

export default function AnalysisHistoryPage() {
  const [selectedAnalysisId, setSelectedAnalysisId] = useState<number | null>(null);
  const [selectedPatternFileId, setSelectedPatternFileId] = useState<number | null>(null);
  const [isDetailsOpen, setIsDetailsOpen] = useState(false);
  const [selectedItems, setSelectedItems] = useState<number[]>([]);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [itemToDelete, setItemToDelete] = useState<number | null>(null);
  const [filterFileId, setFilterFileId] = useState<number | null>(null);
  const [filterFileName, setFilterFileName] = useState<string>("");
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Handle URL parameters for filtering by file
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const fileIdParam = urlParams.get('fileId');
    const fileNameParam = urlParams.get('fileName');
    
    if (fileIdParam) {
      const fileId = parseInt(fileIdParam);
      if (!isNaN(fileId)) {
        setFilterFileId(fileId);
        setFilterFileName(fileNameParam ? decodeURIComponent(fileNameParam) : '');
        console.log("📁 Filtering analysis history by file:", { fileId, fileName: fileNameParam });
      }
    }
  }, []);

  // Fetch analysis history (completed analyses)
  const {
    data: analysisData,
    isLoading,
    error: historyError,
  } = useQuery({
    queryKey: ["/api/analysis/history", filterFileId],
    queryFn: async () => {
      try {
        // Build query parameters
        const params = new URLSearchParams();
        params.append("limit", "100");
        
        if (filterFileId) {
          params.append("fileId", filterFileId.toString());
        }
        
        const queryString = params.toString() ? `?${params.toString()}` : "?limit=100";
        
        // Request with reasonable limit for display but get statistics for all records
        const data = await authenticatedRequest(
          "GET",
          `/api/analysis/history${queryString}`
        );
        console.log("📊 Analysis history response:", data);

        // Handle paginated response structure
        if (data && Array.isArray(data.history)) {
          console.log("✅ Analysis history data received");
          console.log(
            `📈 Total analyses from API statistics: ${
              data.statistics?.totalAnalyses || data.history.length
            }`
          );
          console.log(
            `📈 Total errors from API statistics: ${
              data.statistics?.totalErrors || 0
            }`
          );

          const mappedHistory = data.history.map((item: any) => ({
            ...item,
            filename: item.fileName || item.filename, // Map fileName to filename
            analysisDate: item.uploadDate || item.analysisDate, // Map uploadDate to analysisDate
            analysisTimestamp: item.uploadDate || item.analysisTimestamp,
            uploadTimestamp: item.uploadDate || item.uploadTimestamp,
          }));

          return {
            history: mappedHistory,
            statistics: data.statistics || {
              totalAnalyses: mappedHistory.length,
              totalErrors: mappedHistory.reduce(
                (sum: number, item: any) => sum + (item.totalErrors || 0),
                0
              ),
              totalCriticalErrors: mappedHistory.reduce(
                (sum: number, item: any) => sum + (item.criticalErrors || 0),
                0
              ),
              totalHighErrors: mappedHistory.reduce(
                (sum: number, item: any) => sum + (item.highErrors || 0),
                0
              ),
              totalMediumErrors: mappedHistory.reduce(
                (sum: number, item: any) => sum + (item.mediumErrors || 0),
                0
              ),
              totalLowErrors: mappedHistory.reduce(
                (sum: number, item: any) => sum + (item.lowErrors || 0),
                0
              ),
            },
            pagination: data.pagination,
          };
        }

        // Fallback for direct array response
        if (Array.isArray(data)) {
          const mappedData = data.map((item: any) => ({
            ...item,
            filename: item.fileName || item.filename, // Map fileName to filename
            analysisDate: item.uploadDate || item.analysisDate, // Map uploadDate to analysisDate
            analysisTimestamp: item.uploadDate || item.analysisTimestamp,
            uploadTimestamp: item.uploadDate || item.uploadTimestamp,
          }));
          return {
            history: mappedData,
            statistics: {
              totalAnalyses: mappedData.length,
              totalErrors: mappedData.reduce(
                (sum: number, item: any) => sum + (item.totalErrors || 0),
                0
              ),
              totalCriticalErrors: mappedData.reduce(
                (sum: number, item: any) => sum + (item.criticalErrors || 0),
                0
              ),
              totalHighErrors: mappedData.reduce(
                (sum: number, item: any) => sum + (item.highErrors || 0),
                0
              ),
              totalMediumErrors: mappedData.reduce(
                (sum: number, item: any) => sum + (item.mediumErrors || 0),
                0
              ),
              totalLowErrors: mappedData.reduce(
                (sum: number, item: any) => sum + (item.lowErrors || 0),
                0
              ),
            },
            pagination: null,
          };
        }

        console.warn(
          "Unexpected analysis history API response structure:",
          data
        );
        return {
          history: [],
          statistics: {
            totalAnalyses: 0,
            totalErrors: 0,
            totalCriticalErrors: 0,
            totalHighErrors: 0,
            totalMediumErrors: 0,
            totalLowErrors: 0,
          },
          pagination: null,
        };
      } catch (error) {
        console.error("Analysis History API Error:", error);
        throw error;
      }
    },
    refetchInterval: (data) => {
      // Only poll frequently if there are processing items
      const hasProcessing =
        Array.isArray(data) &&
        data.some(
          (item: any) =>
            item.status === "processing" || item.status === "pending"
        );
      return hasProcessing ? 10000 : 30000; // 10s if processing, 30s otherwise
    },
    staleTime: 5000, // Cache for 5 seconds to reduce unnecessary requests
  });

  // Extract analysis history and statistics from the API response
  const analysisHistory = analysisData?.history || [];
  const statistics = analysisData?.statistics || {
    totalAnalyses: 0,
    totalErrors: 0,
    totalCriticalErrors: 0,
    totalHighErrors: 0,
    totalMediumErrors: 0,
    totalLowErrors: 0,
  };

  // Fetch all files including processing ones
  const { data: logFiles, error: filesError } = useQuery({
    queryKey: ["/api/files"],
    queryFn: async (): Promise<LogFile[]> => {
      try {
        const data = await authenticatedRequest("GET", "/api/files");
        console.log("Log Files API Response:", data); // Debug log

        // Handle paginated response structure
        if (data && Array.isArray(data.files)) {
          return data.files;
        }

        // Fallback for direct array response
        if (Array.isArray(data)) {
          return data;
        }

        console.warn("Unexpected API response structure:", data);
        return [];
      } catch (error) {
        console.error("Files API Error:", error);
        throw error;
      }
    },
    refetchInterval: (data) => {
      // Only poll frequently if there are processing files
      const hasProcessing =
        Array.isArray(data) &&
        data.some(
          (file: any) =>
            file.analysisStatus === "processing" ||
            file.analysisStatus === "pending"
        );
      return hasProcessing ? 15000 : false; // 15s if processing, no polling otherwise
    },
    staleTime: 10000, // Cache for 10 seconds
  });

  // Fetch error patterns for selected analysis
  const {
    data: errorPatterns,
    isLoading: patternsLoading,
    error: patternsError,
  } = useQuery({
    queryKey: [
      `/api/files/${selectedPatternFileId}/patterns`,
    ],
    queryFn: async (): Promise<ErrorPattern[]> => {
      console.log(`🔍 Frontend Query: Query function called for file ID: ${selectedPatternFileId}`);

      if (!selectedPatternFileId) {
        console.log("🔍 Frontend: No selectedPatternFileId, returning empty array");
        return [];
      }

      console.log(
        `🔍 Frontend: Starting patterns query for file ID: ${selectedPatternFileId}`
      );

      try {
        const response = await authenticatedRequest(
          "GET",
          `/api/files/${selectedPatternFileId}/patterns`
        );
        
        // Handle authenticatedRequest returning response object or parsed data
        const data = response instanceof Response ? await response.json() : response;

        console.log("🔍 Frontend: Error Patterns API Response:", data);

        // Handle response structure - server returns { patterns: [...] }
        if (data && Array.isArray(data.patterns)) {
          console.log(
            `🔍 Frontend: Found ${data.patterns.length} patterns in response`
          );
          return data.patterns;
        }

        // Fallback for direct array
        if (Array.isArray(data)) {
          console.log(`🔍 Frontend: Direct array with ${data.length} patterns`);
          return data;
        }

        console.log(
          "🔍 Frontend: No valid patterns found in response, returning empty array"
        );
        return [];
      } catch (error) {
        console.error(`🔍 Frontend: Patterns API error:`, error);
        return [];
      }
    },
    enabled: !!selectedPatternFileId && isDetailsOpen,
    retry: false,
  });

  // Combine completed analyses with processing files
  const combinedHistory = React.useMemo(() => {
    // Ensure analysisHistory is always an array
    const historyArray = Array.isArray(analysisHistory) ? analysisHistory : [];
    // Ensure logFiles is always an array
    const filesArray = Array.isArray(logFiles) ? logFiles : [];

    const completed = historyArray.map((analysis) => ({
      ...analysis,
      // Ensure completed analyses show 100% progress
      progress: analysis.status === "completed" ? 100 : analysis.progress || 0,
    }));

    const processing = filesArray
      .filter(
        (file) =>
          file.analysisStatus === "processing" ||
          file.analysisStatus === "pending"
      )
      .map((file) => {
        // Get real-time progress from analysis_history if available
        const matchingAnalysis = historyArray.find(
          (analysis) =>
            analysis.fileId === file.id &&
            (analysis.status === "processing" || analysis.status === "pending")
        );

        return {
          // Use analysis history ID if exists, otherwise use the file ID for pending files
          id: matchingAnalysis?.id || file.id,
          fileId: file.id,
          isPendingFile: !matchingAnalysis, // Flag to identify pending files without analysis records
          userId: 0,
          totalErrors: 0,
          criticalErrors: 0,
          highErrors: 0,
          mediumErrors: 0,
          lowErrors: 0,
          analysisDate: file.uploadedAt,
          processingTime: 0,
          modelAccuracy: 0,
          status: file.analysisStatus as
            | "pending"
            | "processing"
            | "completed"
            | "failed",
          fileName: file.originalName,
          filename: file.originalName,
          fileType:
            file.originalName.split(".").pop()?.toLowerCase() || "unknown",
          fileSize: file.size || 0,
          uploadTimestamp: file.uploadedAt,
          analysisTimestamp: "",
          // Use real progress from analysis_history if available
          progress:
            matchingAnalysis?.progress ||
            (file.analysisStatus === "pending" ? 0 : 25),
          currentStep:
            matchingAnalysis?.currentStep ||
            (file.analysisStatus === "pending"
              ? "Waiting to start analysis"
              : "Analyzing file content"),
        };
      });

    // Filter out processing files that already have completed analysis
    const completedFileIds = new Set(completed.map((a) => a.fileId));
    const filteredProcessing = processing.filter(
      (p) => !completedFileIds.has(p.fileId)
    );

    return [...filteredProcessing, ...completed].sort(
      (a, b) =>
        new Date(
          b.analysisDate || b.analysisTimestamp || b.uploadTimestamp
        ).getTime() -
        new Date(
          a.analysisDate || a.analysisTimestamp || a.uploadTimestamp
        ).getTime()
    );
  }, [analysisHistory, logFiles]);

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const item = combinedHistory.find(item => item.id === id);
      if (item && (item as any).fileId) {
        return await authenticatedRequest(
          "DELETE",
          `/api/files/${(item as any).fileId}`
        );
      }
      throw new Error("Item not found");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/analysis/history"] });
      queryClient.invalidateQueries({ queryKey: ["/api/files"] });
      toast({
        title: "Success",
        description: "Analysis deleted successfully",
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete analysis",
        variant: "destructive",
      });
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async (ids: number[]) => {
      return await authenticatedRequest(
        "POST",
        "/api/analysis/history/bulk-delete",
        { historyIds: ids }
      );
    },
    onSuccess: (data) => {
      // Force immediate refetch of both queries
      queryClient.invalidateQueries({ queryKey: ["/api/analysis/history"], refetchType: 'active' });
      queryClient.invalidateQueries({ queryKey: ["/api/files"], refetchType: 'active' });
      
      // Also trigger a manual refetch to ensure immediate update
      queryClient.refetchQueries({ queryKey: ["/api/analysis/history"] });
      queryClient.refetchQueries({ queryKey: ["/api/files"] });
      
      // Check if any items were actually deleted
      if (data.totalDeleted > 0 && data.totalFailed === 0) {
        // All deletions succeeded
        toast({
          title: "Success",
          description: `${data.totalDeleted} ${data.totalDeleted === 1 ? 'analysis' : 'analyses'} deleted successfully`,
        });
      } else if (data.totalDeleted > 0 && data.totalFailed > 0) {
        // Partial success
        toast({
          title: "Partial Success",
          description: `${data.totalDeleted} deleted, ${data.totalFailed} failed. Check permissions for failed items.`,
          variant: "default",
        });
      } else if (data.totalDeleted === 0 && data.totalFailed > 0) {
        // All deletions failed
        toast({
          title: "Delete Failed",
          description: `Failed to delete ${data.totalFailed} ${data.totalFailed === 1 ? 'analysis' : 'analyses'}. You may not have permission to delete these items.`,
          variant: "destructive",
        });
      } else {
        // No items to delete (shouldn't happen)
        toast({
          title: "No Items Deleted",
          description: "No analyses were selected or found.",
          variant: "default",
        });
      }
      
      // Only clear selection if at least one item was deleted
      if (data.totalDeleted > 0) {
        setSelectedItems([]);
      }
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete analyses",
        variant: "destructive",
      });
    },
  });

  const bulkDeleteFilesMutation = useMutation({
    mutationFn: async (fileIds: number[]) => {
      return await authenticatedRequest(
        "POST",
        "/api/files/bulk-delete",
        { fileIds }
      );
    },
    onSuccess: (data) => {
      // Force immediate refetch of both queries
      queryClient.invalidateQueries({ queryKey: ["/api/analysis/history"], refetchType: 'active' });
      queryClient.invalidateQueries({ queryKey: ["/api/files"], refetchType: 'active' });
      
      // Also trigger a manual refetch to ensure immediate update
      queryClient.refetchQueries({ queryKey: ["/api/analysis/history"] });
      queryClient.refetchQueries({ queryKey: ["/api/files"] });
      
      // Check if any items were actually deleted
      if (data.totalDeleted > 0 && data.totalFailed === 0) {
        toast({
          title: "Success",
          description: `${data.totalDeleted} ${data.totalDeleted === 1 ? 'file' : 'files'} deleted successfully`,
        });
      } else if (data.totalDeleted > 0 && data.totalFailed > 0) {
        toast({
          title: "Partial Success",
          description: `${data.totalDeleted} deleted, ${data.totalFailed} failed. Check permissions for failed items.`,
          variant: "default",
        });
      } else if (data.totalDeleted === 0 && data.totalFailed > 0) {
        toast({
          title: "Delete Failed",
          description: `Failed to delete ${data.totalFailed} ${data.totalFailed === 1 ? 'file' : 'files'}. You may not have permission to delete these items.`,
          variant: "destructive",
        });
      }
      
      // Only clear selection if at least one item was deleted
      if (data.totalDeleted > 0) {
        setSelectedItems([]);
      }
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete files",
        variant: "destructive",
      });
    },
  });

  const retriggerAnalysisMutation = useMutation({
    mutationFn: async () => {
      return await authenticatedRequest(
        "POST",
        "/api/analysis/retrigger-pending"
      );
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/analysis/history"] });
      queryClient.invalidateQueries({ queryKey: ["/api/files"] });
      toast({
        title: "Success",
        description: `${
          data.retriggeredCount || 0
        } pending analyses retriggered successfully`,
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to retrigger pending analyses",
        variant: "destructive",
      });
    },
  });

  const handleDelete = (id: number) => {
    setItemToDelete(id);
    setShowDeleteConfirm(true);
  };

  const confirmDelete = () => {
    if (itemToDelete) {
      deleteMutation.mutate(itemToDelete);
      setShowDeleteConfirm(false);
      setItemToDelete(null);
    }
  };

  const handleBulkDelete = () => {
    if (selectedItems.length === 0) {
      return;
    }

    // Always delete via the files endpoint to ensure complete cleanup of everything
    const fileIds: number[] = [];
    
    selectedItems.forEach(id => {
      const item = combinedHistory.find(item => item.id === id);
      // We push the fileId, not the analysis history ID
      if (item && (item as any).fileId) {
        fileIds.push((item as any).fileId);
      }
    });

    if (fileIds.length > 0) {
      bulkDeleteFilesMutation.mutate(fileIds);
    } else {
      toast({
        title: "No Valid Items",
        description: "No deletable items were selected.",
        variant: "destructive",
      });
    }
  };

  const toggleSelectItem = (id: number) => {
    setSelectedItems((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const selectAll = () => {
    // Select all items with valid positive IDs (all statuses now supported)
    const allIds = combinedHistory
      .filter((item) => item.id > 0)
      .map((item) => item.id);
    setSelectedItems(allIds);
  };

  const deselectAll = () => {
    setSelectedItems([]);
  };

  const handleExport = async (analysis: AnalysisHistory) => {
    try {
      // Make a direct fetch request since we need the blob response
      const token = authManager.getToken();
      const response = await fetch(
        `/api/export/errors?analysisId=${analysis.id}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Export failed: ${response.statusText}`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `analysis-${analysis.id}.csv`;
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

  const formatDate = (dateString: string | Date) => {
    if (!dateString) return "Unknown Date";

    try {
      const date = new Date(dateString);
      if (
        !isNaN(date.getTime()) &&
        date.getFullYear() > 2000 &&
        date.getFullYear() < 3000
      ) {
        return date.toLocaleDateString();
      }

      // Fallback for unix timestamp strings
      if (typeof dateString === "string") {
        let timestamp = parseInt(dateString);
        if (timestamp < 10000000000) {
          timestamp = timestamp * 1000;
        }
        const fallbackDate = new Date(timestamp);
        if (
          !isNaN(fallbackDate.getTime()) &&
          fallbackDate.getFullYear() > 2000 &&
          fallbackDate.getFullYear() < 3000
        ) {
          return fallbackDate.toLocaleDateString();
        }
      }
      return "Unknown Date";
    } catch (error) {
      return "Unknown Date";
    }
  };

  const formatDateTime = (dateString: string | Date) => {
    if (!dateString) return "Unknown Date";

    try {
      const date = new Date(dateString);
      if (
        !isNaN(date.getTime()) &&
        date.getFullYear() > 2000 &&
        date.getFullYear() < 3000
      ) {
        return date.toLocaleString();
      }

      // Fallback for unix timestamp strings
      if (typeof dateString === "string") {
        let timestamp = parseInt(dateString);
        if (timestamp < 10000000000) {
          timestamp = timestamp * 1000;
        }
        const fallbackDate = new Date(timestamp);
        if (
          !isNaN(fallbackDate.getTime()) &&
          fallbackDate.getFullYear() > 2000 &&
          fallbackDate.getFullYear() < 3000
        ) {
          return fallbackDate.toLocaleString();
        }
      }
      return "Unknown Date";
    } catch (error) {
      return "Unknown Date";
    }
  };

  const getFileName = (fileId: number) => {
    // Ensure logFiles is an array before calling find
    if (!Array.isArray(logFiles)) {
      console.warn("logFiles is not an array:", logFiles);
      return "Unknown File";
    }
    const file = logFiles.find((f) => f.id === fileId);
    console.log(
      `🔍 getFileName: Looking for fileId ${fileId} in logFiles:`,
      logFiles
    );
    console.log(`🔍 getFileName: Found file:`, file);
    return file?.originalName || "Unknown File";
  };

  const formatFileSize = (bytes: number) => {
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const sizes = ["Bytes", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
  };

  const formatProcessingTime = (seconds: number) => {
    if (!seconds || isNaN(seconds) || seconds <= 0) return "N/A";
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}m ${remainingSeconds.toFixed(1)}s`;
  };

  const renderAnalysisDetails = (analysis: AnalysisHistory) => {
    return (
      <div className="p-6 bg-muted/30 border-t border-b">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-8">
          {/* File Info */}
          <div className="space-y-6">
            <div className="bg-background rounded-xl p-5 border shadow-sm">
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-4 flex items-center">
                <FileText className="h-3.5 w-3.5 mr-2" />
                File Information
              </h4>
              <div className="space-y-3 pt-1">
                <div className="flex justify-between items-start gap-4">
                  <span className="text-sm font-medium text-muted-foreground">Filename</span>
                  <span className="text-sm font-semibold text-right break-all">
                    {analysis.filename || getFileName(analysis.fileId)}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm font-medium text-muted-foreground">Date</span>
                  <span className="text-sm font-semibold">
                    {formatDateTime(analysis.analysisDate || analysis.analysisTimestamp || analysis.uploadTimestamp || "")}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm font-medium text-muted-foreground">Processing Time</span>
                  <span className="text-sm font-semibold">{formatProcessingTime(analysis.processingTime)}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm font-medium text-muted-foreground">AI Accuracy</span>
                  <Badge variant="outline" className="font-mono text-xs">
                    {analysis.modelAccuracy && analysis.modelAccuracy > 0
                      ? (analysis.modelAccuracy > 1 ? analysis.modelAccuracy.toFixed(1) : (analysis.modelAccuracy * 100).toFixed(1))
                      : "0.0"}%
                  </Badge>
                </div>
                <div className="pt-2">
                  <Button
                    variant="link"
                    size="sm"
                    className="p-0 h-auto text-primary"
                    onClick={() => {
                      if (analysis.fileId) {
                        const filename = analysis.filename || "";
                        window.location.href = `/all-errors?fileFilter=${analysis.fileId}&filename=${encodeURIComponent(filename)}`;
                      }
                    }}
                  >
                    View Full Log Data →
                  </Button>
                </div>
              </div>
            </div>

            <div className="bg-primary/5 rounded-xl p-5 border border-primary/10 shadow-sm">
              <h4 className="text-xs font-bold uppercase tracking-wider text-primary mb-3 flex items-center">
                <AlertTriangle className="h-3.5 w-3.5 mr-2" />
                Total Errors
              </h4>
              <div className="flex items-baseline space-x-2">
                <span className="text-4xl font-extrabold tracking-tight">{analysis.totalErrors}</span>
                <span className="text-sm font-medium text-muted-foreground">anomalies detected</span>
              </div>
            </div>
          </div>

          {/* Severity Analysis */}
          <div className="space-y-6">
            <div className="bg-background rounded-xl p-5 border shadow-sm h-full">
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-5 flex items-center">
                <TrendingUp className="h-3.5 w-3.5 mr-2" />
                Severity Distribution
              </h4>
              <div className="space-y-5">
                {[
                  { label: "Critical", value: analysis.criticalErrors, color: "bg-red-500" },
                  { label: "High", value: analysis.highErrors, color: "bg-orange-500" },
                  { label: "Medium", value: analysis.mediumErrors, color: "bg-yellow-500" },
                  { label: "Low", value: analysis.lowErrors, color: "bg-green-500" },
                ].map((item) => (
                  <div key={item.label} className="space-y-2">
                    <div className="flex justify-between items-center text-sm">
                      <span className="font-medium">{item.label}</span>
                      <span className="font-bold">{item.value}</span>
                    </div>
                    <div className="h-2 w-full bg-muted rounded-full overflow-hidden shadow-inner">
                      <motion.div 
                        initial={{ width: 0 }}
                        animate={{ width: `${(item.value / (analysis.totalErrors || 1)) * 100}%` }}
                        className={`h-full ${item.color} rounded-full`}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Error Patterns Section */}
        <div className="mt-8 border-t pt-8">
          <div className="flex items-center justify-between mb-6">
            <h4 className="text-sm font-bold uppercase tracking-wider text-muted-foreground flex items-center">
              <TrendingUp className="h-3.5 w-3.5 mr-2" />
              Error Patterns
            </h4>
            <div className="flex items-center gap-4">
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleExport(analysis)}
              >
                <Download className="h-4 w-4 mr-2" />
                Export CSV
              </Button>
              <Badge variant="secondary" className="px-3 py-1">
                {errorPatterns?.length || 0} Patterns Detected
              </Badge>
            </div>
          </div>

          {patternsLoading ? (
            <div className="flex items-center justify-center py-12 bg-muted/20 rounded-xl border border-dashed">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
              <span className="ml-3 font-medium text-muted-foreground">Analyzing log patterns...</span>
            </div>
          ) : errorPatterns && errorPatterns.length > 0 ? (
            <div className="grid grid-cols-1 gap-4">
              {errorPatterns
                .sort((a, b) => {
                  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
                  const aSeverity = severityOrder[a.severity as keyof typeof severityOrder] ?? 4;
                  const bSeverity = severityOrder[b.severity as keyof typeof severityOrder] ?? 4;
                  if (aSeverity !== bSeverity) return aSeverity - bSeverity;
                  return (b.count || 0) - (a.count || 0);
                })
                .map((pattern, index) => (
                  <div
                    key={index}
                    className="group border rounded-xl p-5 bg-background hover:border-primary/30 transition-all duration-200 shadow-sm hover:shadow-md"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                      <div className="flex items-center space-x-3">
                        <Badge
                          variant="secondary"
                          className={`px-2.5 py-0.5 font-bold uppercase text-[10px] tracking-wider ${
                            pattern.severity === "critical"
                              ? "bg-red-500 text-white"
                              : pattern.severity === "high"
                              ? "bg-orange-500 text-white"
                              : pattern.severity === "medium"
                              ? "bg-yellow-500 text-white"
                              : "bg-green-500 text-white"
                          }`}
                        >
                          {pattern.severity}
                        </Badge>
                        <span className="font-bold text-sm text-foreground/80">
                          {pattern.errorType}
                        </span>
                      </div>
                      <div className="flex items-center space-x-2 bg-muted/50 px-3 py-1 rounded-full">
                        <span className="text-xs font-bold text-primary">{pattern.count}</span>
                        <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-tight">occurrences</span>
                      </div>
                    </div>
                    
                    <div className="bg-muted/40 rounded-lg p-3 mb-4 border border-border/40">
                      <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest mb-1.5">Pattern Architecture</p>
                      <p className="text-sm font-mono leading-relaxed break-all whitespace-pre-wrap selection:bg-primary/20">
                        {pattern.pattern}
                      </p>
                    </div>

                    {pattern.examples.length > 0 && (
                      <div className="space-y-2.5">
                        <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest px-1">Raw Examples</p>
                        <div className="grid grid-cols-1 gap-2">
                          {pattern.examples.slice(0, 3).map((example, i) => (
                            <div 
                              key={i} 
                              className="text-[11px] font-mono p-2.5 bg-muted/20 border border-border/30 rounded-lg text-muted-foreground truncate hover:whitespace-normal hover:break-all transition-all"
                              title={example}
                            >
                              • {example}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          ) : (
            <div className="text-center py-16 bg-muted/10 rounded-2xl border border-dashed border-border/60">
              <TrendingUp className="h-10 w-10 mx-auto mb-3 text-muted-foreground/30" />
              <p className="text-sm font-semibold text-muted-foreground">No complex patterns discovered</p>
              <p className="text-xs text-muted-foreground/60 mt-1">Try analyzing a larger log file for better pattern extraction</p>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <AdaptiveLayout
      title="Analysis History"
      subtitle={filterFileId ? `Showing analysis for: ${filterFileName || `File ID ${filterFileId}`}` : "Review your past log file analyses"}
    >
      {/* File Filter Alert */}
      {filterFileId && (
        <Alert className="mb-4">
          <AlertDescription className="flex items-center justify-between">
            <span>
              Showing analysis results for <strong>{filterFileName || `File ID ${filterFileId}`}</strong>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFilterFileId(null);
                setFilterFileName("");
                // Clear URL parameters
                window.history.replaceState({}, '', window.location.pathname);
              }}
            >
              Show All Files
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Summary Stats */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {isLoading ? (
          Array.from({ length: 4 }, (_, i) => (
            <Card key={i} className="hover:shadow-lg transition-all duration-200 border-0 shadow-md">
              <CardContent className="p-6">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-muted-foreground font-medium">Loading...</p>
                    <div className="text-3xl font-bold">
                      <div className="flex items-center space-x-1 my-2 py-1">
                        <div className="w-2 h-2 bg-primary rounded-full animate-pulse"></div>
                        <div className="w-2 h-2 bg-primary rounded-full animate-pulse" style={{ animationDelay: '0.2s' }}></div>
                        <div className="w-2 h-2 bg-primary rounded-full animate-pulse" style={{ animationDelay: '0.4s' }}></div>
                      </div>
                    </div>
                  </div>
                  <div className="w-14 h-14 bg-gradient-to-br from-primary/20 to-secondary/20 rounded-xl flex items-center justify-center ring-2 ring-primary/10">
                    <FileText className="w-7 h-7 text-primary animate-pulse" />
                  </div>
                </div>
              </CardContent>
            </Card>
          ))
        ) : (
          <>
            <Card className="hover:shadow-lg transition-all duration-200 border-0 shadow-md">
              <CardContent className="p-6">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-muted-foreground font-medium">Total Analyses</p>
                    <p className="text-3xl font-bold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent">
                      {statistics.totalAnalyses}
                    </p>
                  </div>
                  <div className="w-14 h-14 bg-gradient-to-br from-primary/20 to-secondary/20 rounded-xl flex items-center justify-center ring-2 ring-primary/10">
                    <FileText className="w-7 h-7 text-primary" />
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="hover:shadow-lg transition-all duration-200 border-0 shadow-md">
              <CardContent className="p-6">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-muted-foreground font-medium">Total Errors</p>
                    <p className="text-3xl font-bold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent">
                      {statistics.totalErrors}
                    </p>
                  </div>
                  <div className="w-14 h-14 bg-gradient-to-br from-primary/20 to-secondary/20 rounded-xl flex items-center justify-center ring-2 ring-primary/10">
                    <AlertTriangle className="w-7 h-7 text-primary" />
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="hover:shadow-lg transition-all duration-200 border-0 shadow-md">
              <CardContent className="p-6">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-muted-foreground font-medium">Critical Issues</p>
                    <p className="text-3xl font-bold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent text-red-600">
                      {statistics.totalCriticalErrors}
                    </p>
                  </div>
                  <div className="w-14 h-14 bg-gradient-to-br from-primary/20 to-secondary/20 rounded-xl flex items-center justify-center ring-2 ring-primary/10">
                    <CheckCircle className="w-7 h-7 text-primary" />
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="hover:shadow-lg transition-all duration-200 border-0 shadow-md">
              <CardContent className="p-6">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-muted-foreground font-medium">Avg. Accuracy</p>
                    <p className="text-3xl font-bold bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent">
                      {Array.isArray(analysisHistory) &&
                      analysisHistory.length &&
                      analysisHistory.some((a) => a.modelAccuracy && a.modelAccuracy > 0)
                        ? (
                            analysisHistory.reduce(
                              (sum, a) => sum + (a.modelAccuracy || 0),
                              0
                            ) /
                            analysisHistory.filter((a) => a.modelAccuracy && a.modelAccuracy > 0)
                              .length
                          ).toFixed(1) + "%"
                        : "0.0%"}
                    </p>
                  </div>
                  <div className="w-14 h-14 bg-gradient-to-br from-primary/20 to-secondary/20 rounded-xl flex items-center justify-center ring-2 ring-primary/10">
                    <TrendingUp className="w-7 h-7 text-primary" />
                  </div>
                </div>
              </CardContent>
            </Card>
          </>
        )}
      </div>

      {/* Analysis History Table */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle>Analysis History</CardTitle>
            <div className="flex items-center space-x-2">
              {selectedItems.length > 0 ? (
                <>
                  <span className="text-sm text-muted-foreground">
                    {selectedItems.length} selected
                  </span>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={handleBulkDelete}
                    disabled={bulkDeleteMutation.isPending}
                  >
                    <Trash2 className="h-4 w-4 mr-2" />
                    Delete Selected
                  </Button>
                  <Button variant="outline" size="sm" onClick={deselectAll}>
                    Deselect All
                  </Button>
                </>
              ) : (
                combinedHistory &&
                combinedHistory.some(
                  (item) =>
                    item.status === "processing" || item.status === "pending"
                ) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => retriggerAnalysisMutation.mutate()}
                    disabled={retriggerAnalysisMutation.isPending}
                  >
                    <RefreshCw className="h-4 w-4 mr-2" />
                    Retrigger Pending Analysis
                  </Button>
                )
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          ) : combinedHistory && combinedHistory.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1200px]">
                <thead>
                  <tr className="border-b text-left">
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={
                          selectedItems.length === combinedHistory.length &&
                          combinedHistory.length > 0
                        }
                        onChange={() =>
                          selectedItems.length === combinedHistory.length
                            ? deselectAll()
                            : selectAll()
                        }
                        className="rounded"
                        title="Select all items"
                        aria-label="Select all items"
                      />
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground min-w-[200px] max-w-[300px]">
                      File Name
                    </th>
                    {SHOW_KIOSK_FEATURES && (<>
                    <th className="py-3 px-4 font-medium text-muted-foreground min-w-[120px]">
                      Store
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground min-w-[120px]">
                      Kiosk
                    </th>
                    </>)}
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Progress
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Date
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Total Errors
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Critical
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      High
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Medium
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Low
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Processing Time
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Accuracy
                    </th>
                    <th className="py-3 px-4 font-medium text-muted-foreground">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {combinedHistory.map((analysis) => (
                    <React.Fragment key={`${analysis.status ? "processing" : "completed"}-${
                      analysis.id
                    }`}>
                      <tr className="border-b hover:bg-muted/50">
                      <td className="py-4 px-4">
                        <input
                          type="checkbox"
                          checked={selectedItems.includes(analysis.id)}
                          onChange={() => toggleSelectItem(analysis.id)}
                          className="rounded"
                          title={`Select ${
                            analysis.filename || getFileName(analysis.fileId)
                          }`}
                          aria-label={`Select ${
                            analysis.filename || getFileName(analysis.fileId)
                          }`}
                        />
                      </td>
                      <td className="py-4 px-4 min-w-[200px] max-w-[300px]">
                        <div className="flex items-center space-x-2">
                          <FileText className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                          <span className="font-medium truncate" title={analysis.filename || getFileName(analysis.fileId)}>
                            {analysis.filename || getFileName(analysis.fileId)}
                          </span>
                        </div>
                      </td>
                      {SHOW_KIOSK_FEATURES && (<>
                      <td className="py-4 px-4 min-w-[120px]">
                        <div className="flex items-center space-x-2">
                          {analysis.storeNumber ? (
                            <span 
                              className="bg-blue-100 text-blue-800 font-mono text-xs px-2 py-1 rounded truncate"
                              title={`Store: ${analysis.storeNumber}`}
                            >
                              {analysis.storeNumber}
                            </span>
                          ) : (
                            <span className="text-muted-foreground text-sm">-</span>
                          )}
                        </div>
                      </td>
                      <td className="py-4 px-4 min-w-[120px]">
                        <div className="flex items-center space-x-2">
                          {analysis.kioskNumber ? (
                            <span 
                              className="bg-green-100 text-green-800 font-mono text-xs px-2 py-1 rounded truncate"
                              title={`Kiosk: ${analysis.kioskNumber}`}
                            >
                              {analysis.kioskNumber}
                            </span>
                          ) : (
                            <span className="text-muted-foreground text-sm">-</span>
                          )}
                        </div>
                      </td>
                      </>)}
                      <td className="py-4 px-4">
                        <div className="w-32">
                          <ProgressBar
                            progress={analysis.progress ?? 0}
                            status={analysis.status || "completed"}
                            currentStep={analysis.currentStep}
                          />
                        </div>
                      </td>
                      <td className="py-4 px-4 text-muted-foreground">
                        <div className="flex items-center space-x-2">
                          <Calendar className="h-4 w-4" />
                          <span>
                            {formatDate(
                              analysis.analysisTimestamp ||
                                analysis.analysisDate ||
                                ""
                            )}
                          </span>
                        </div>
                      </td>
                      <td className="py-4 px-4 font-medium">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <span className="text-muted-foreground">-</span>
                        ) : (
                          analysis.totalErrors || 0
                        )}
                      </td>
                      <td className="py-4 px-4">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <span className="text-muted-foreground">-</span>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-red-100 text-red-800"
                          >
                            {analysis.criticalErrors || 0}
                          </Badge>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <span className="text-muted-foreground">-</span>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-orange-100 text-orange-800"
                          >
                            {analysis.highErrors || 0}
                          </Badge>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <span className="text-muted-foreground">-</span>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-yellow-100 text-yellow-800"
                          >
                            {analysis.mediumErrors || 0}
                          </Badge>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <span className="text-muted-foreground">-</span>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-green-100 text-green-800"
                          >
                            {analysis.lowErrors || 0}
                          </Badge>
                        )}
                      </td>
                      <td className="py-4 px-4 text-muted-foreground">
                        <div className="flex items-center space-x-2">
                          <Clock className="h-4 w-4" />
                          <span>
                            {analysis.status === "processing" ||
                            analysis.status === "pending"
                              ? "In Progress..."
                              : analysis.processingTime
                              ? formatProcessingTime(analysis.processingTime)
                              : "N/A"}
                          </span>
                        </div>
                      </td>
                      <td className="py-4 px-4">
                        {analysis.status === "processing" ||
                        analysis.status === "pending" ? (
                          <Badge
                            variant="secondary"
                            className="bg-gray-100 text-gray-800"
                          >
                            Pending
                          </Badge>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-blue-100 text-blue-800"
                          >
                            {analysis.modelAccuracy &&
                            analysis.modelAccuracy > 0
                              ? (analysis.modelAccuracy * 100).toFixed(1)
                              : "0.0"}
                            %
                          </Badge>
                        )}
                      </td>
                      <td className="py-4 px-4">
                        <div className="flex items-center space-x-2">
                          {analysis.status === "completed" && (
                            <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setSelectedAnalysisId(analysis.id);
                                    setSelectedPatternFileId(analysis.fileId);
                                    setIsDetailsOpen(true);
                                  }}
                                  className="text-primary hover:text-primary"
                                >
                                  <Eye className="h-4 w-4" />
                                </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleExport(analysis)}
                                className="text-muted-foreground hover:text-foreground"
                              >
                                <Download className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleDelete(analysis.id)}
                                className="text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                          {(analysis.status === "processing" ||
                            analysis.status === "pending") && (
                            <span className="text-muted-foreground text-sm">
                              Processing...
                            </span>
                          )}
                          </div>
                        </td>
                      </tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="text-center py-8">
              <FileText className="h-12 w-12 mx-auto mb-4 text-muted-foreground/50" />
              <h3 className="text-lg font-medium mb-2">No Analysis History</h3>
              <p className="text-muted-foreground mb-4">
                You haven't analyzed any log files yet.
              </p>

              {/* Debug Information */}
              {(historyError || filesError) && (
                <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg text-left">
                  <h4 className="font-medium text-red-800 mb-2">
                    Debug Information:
                  </h4>
                  {historyError && (
                    <p className="text-sm text-red-700 mb-2">
                      <strong>Analysis History Error:</strong>{" "}
                      {historyError.message}
                    </p>
                  )}
                  {filesError && (
                    <p className="text-sm text-red-700 mb-2">
                      <strong>Files Error:</strong> {filesError.message}
                    </p>
                  )}
                  <p className="text-sm text-red-700">
                    <strong>Analysis History:</strong>{" "}
                    {Array.isArray(analysisHistory)
                      ? `${analysisHistory.length} items`
                      : analysisHistory
                      ? `Invalid type: ${typeof analysisHistory}`
                      : "null/undefined"}
                  </p>
                  <p className="text-sm text-red-700">
                    <strong>Log Files:</strong>{" "}
                    {logFiles ? `${logFiles.length} items` : "null/undefined"}
                  </p>
                  <p className="text-sm text-red-700">
                    <strong>Combined History:</strong>{" "}
                    {combinedHistory
                      ? `${combinedHistory.length} items`
                      : "null/undefined"}
                  </p>
                </div>
              )}

            </div>
          )}
        </CardContent>
      </Card>

      {/* Analysis Details Dialog */}
      <Dialog
        open={isDetailsOpen}
        onOpenChange={(open) => {
          setIsDetailsOpen(open);
          if (!open) {
            setSelectedPatternFileId(null);
          }
        }}
      >
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center">
              <FileText className="h-5 w-5 mr-2 text-primary" />
              Analysis Details
            </DialogTitle>
          </DialogHeader>
          {selectedAnalysisId && combinedHistory?.find(a => a.id === selectedAnalysisId) ? (
            renderAnalysisDetails(combinedHistory.find(a => a.id === selectedAnalysisId)!)
          ) : (
            <div className="py-8 text-center text-muted-foreground">
              Loading analysis details...
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg p-6 w-full max-w-md m-4">
            <h3 className="text-lg font-semibold mb-4">Confirm Deletion</h3>
            <p className="text-sm text-muted-foreground mb-4">
              Are you sure you want to delete this analysis? This action cannot
              be undone.
            </p>
            <div className="flex justify-end space-x-2">
              <Button
                variant="outline"
                onClick={() => setShowDeleteConfirm(false)}
                className="flex-1"
              >
                Cancel
              </Button>
              <Button onClick={confirmDelete} className="flex-1">
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}
    </AdaptiveLayout>
  );
}
