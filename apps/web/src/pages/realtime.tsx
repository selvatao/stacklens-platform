import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { authenticatedRequest, authManager } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast"; // Import useToast
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import AdaptiveLayout from "@/components/adaptive-layout";
import StatsCard from "@/components/stats-card";
import AlertDetailsModal from "@/components/alert-details-modal";
import LiveLogs from "@/components/realtime/LiveLogs";
import { Line, Bar } from "react-chartjs-2";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip,
  Legend,
  Filler,
} from "chart.js";
import {
  Activity,
  AlertTriangle,
  TrendingUp,
  Zap,
  Clock,
  Eye,
  RefreshCw,
  Pause,
  Play,
  Lightbulb,
  Zap as AlertIcon,
  AlertCircle,
  CheckCircle2 as CheckCircle,
  Bug,
  Workflow,
  ExternalLink,
  Loader2,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip,
  Legend,
  Filler
);

interface RealtimeMetrics {
  window: string;
  timestamp: string;
  total_requests: number;
  error_count: number;
  warn_count?: number;
  error_rate: number;
  /** Always null: received log lines carry no latency. */
  latency_p50: number | null;
  latency_p99: number | null;
  /** Log lines received per second. */
  throughput: number;
}

interface AlertData {
  id: string;
  rule_name: string;
  severity: "critical" | "warning" | "info";
  message: string;
  metric: string;
  value: number;
  threshold: number;
  timestamp: string;
  status: "active" | "resolved";
}

// The Error Simulation card needs the POS demo backend, which is not deployed.
const SHOW_ERROR_SIMULATION = false;

export default function Realtime() {
  const { toast } = useToast(); // Initialize toast
  const isAuthenticated = authManager.isAuthenticated();
  const [isAutoRefresh, setIsAutoRefresh] = useState(true);
  const [selectedWindow, setSelectedWindow] = useState<"1min" | "5min" | "1hour">("1min");
  const [selectedAlert, setSelectedAlert] = useState<AlertData | null>(null);
  const [showAlertModal, setShowAlertModal] = useState(false);
  const [selectedScenario, setSelectedScenario] = useState<string>("");
  const [isSimulating, setIsSimulating] = useState(false);
  const [scenarios, setScenarios] = useState<{id: string, name: string}[]>([]);

  // Fetch scenarios on mount
  useEffect(() => {
    // Scenarios come from the POS demo backend; only needed while the simulation card is shown.
    if (!isAuthenticated || !SHOW_ERROR_SIMULATION) {
      setScenarios([]);
      return;
    }

    authenticatedRequest("GET", "/api/scenarios")
      .then(data => {
        if (data.success) {
          setScenarios(data.scenarios);
        }
      })
      .catch(err => console.error("Failed to fetch scenarios", err));
  }, [isAuthenticated]);

  const handleSimulateError = async (scenarioId: string) => {
    if (!scenarioId) return;
    setIsSimulating(true);
    try {
      // Call the POS Demo App to simulate the error
      // 🎯 UPDATED: Using Proxy Endpoint in Main API
      // This avoids direct connection to port 3000 from client
      const response = await authenticatedRequest('POST', `/api/simulate-error/${scenarioId}`);
      
      // authenticatedRequest returns parsed JSON, not Response object
      if (!response.success) {
        throw new Error(response.message || 'Simulation failed');
      }
      
      toast({
        title: "Simulation Started",
        description: "Error scenario triggered successfully",
      });

      // Refresh data shortly after
      setTimeout(() => {
        refetchMetrics();
        refetchAlerts();
      }, 1000);
    } catch (e) {
      console.error("Simulation failed", e);
      toast({
        title: "Simulation Failed",
        description: "Could not trigger error scenario. Is the POS Backend running?",
        variant: "destructive"
      });
    } finally {
      setIsSimulating(false);
    }
  };

  // Fetch realtime metrics
  const { data: metricsData, refetch: refetchMetrics } = useQuery({
    queryKey: ["realtime-metrics", selectedWindow],
    queryFn: async () => {
      // Calculate limit based on window (assuming 5s interval)
      // 1min = 12 points -> fetch 20 for safety
      // 5min = 60 points -> fetch 60
      // 1hour = 720 points -> fetch 720
      const limit = selectedWindow === '1min' ? 20 : selectedWindow === '5min' ? 60 : 720;
      
      return authenticatedRequest(
        "GET",
        `/api/analytics/metrics?window=${selectedWindow}&limit=${limit}`
      );
    },
    enabled: isAuthenticated,
    refetchInterval: isAutoRefresh ? 5000 : false, // Auto-refresh every 5 seconds
    retry: false,
  });

  // Fetch alerts with time window filtering
  const { data: alertsData, refetch: refetchAlerts } = useQuery({
    queryKey: ["realtime-alerts", selectedWindow],
    queryFn: async () => {
      return authenticatedRequest(
        "GET",
        `/api/analytics/alerts?status=active&window=${selectedWindow}`
      );
    },
    enabled: isAuthenticated,
    refetchInterval: isAutoRefresh ? 10000 : false, // Auto-refresh every 10 seconds
    retry: false,
  });

  // Fetch health status
  const { data: healthData } = useQuery({
    queryKey: ["realtime-health"],
    queryFn: async () => {
      return authenticatedRequest("GET", "/api/analytics/health-status");
    },
    enabled: isAuthenticated,
    refetchInterval: isAutoRefresh ? 5000 : false,
    retry: false,
  });

  // Fetch AI analysis for active alerts - only when there are alerts
  // Create a stable key based on alert count and IDs to prevent unnecessary refetches
  const alertsKey = React.useMemo(() => {
    const alerts = alertsData?.data?.alerts || [];
    if (alerts.length === 0) return 'no-alerts';
    // Create a hash from alert IDs to detect actual changes
    return alerts.map((a: any) => a.id).sort().join('-');
  }, [alertsData?.data?.alerts]);

  const { data: aiAnalysisData, isFetching: isAiFetching, refetch: runAiAnalysis } = useQuery({
    queryKey: ["realtime-ai-analysis", alertsKey, selectedWindow],
    queryFn: async () => {
      const alerts = alertsData?.data?.alerts || [];
      console.log("🔍 AI Analysis Query Running - Alerts count:", alerts.length);
      if (alerts.length === 0) return { data: { hasErrors: false, analysis: null } };
      
      try {
        const data = await authenticatedRequest("POST", "/api/analytics/ai-analysis", {
          alerts: alerts,
          metrics: metricsData?.data?.metrics?.[metricsData.data.metrics.length - 1] || null,
          window: selectedWindow,
        });
        console.log("✅ AI Analysis Response:", data);
        return data;
      } catch (error) {
        console.error("❌ AI analysis error:", error);
        return { data: { hasErrors: false, analysis: null } };
      }
    },
    // AI runs only when someone clicks "Analyze with AI": it costs money per call, so it never runs on its own.
    enabled: false,
    gcTime: 10 * 60_000,
    placeholderData: (previousData: any) => previousData, // Prevent blinking by keeping previous data while fetching
    retry: false,
  });

  // Debug logging
  console.log("🔍 Realtime Debug:", {
    alertsCount: alertsData?.data?.alerts?.length || 0,
    queryEnabled: Boolean(alertsData?.data?.alerts?.length),
    hasAnalysisData: !!aiAnalysisData,
    hasErrors: aiAnalysisData?.data?.hasErrors,
    hasAnalysis: !!aiAnalysisData?.data?.analysis
  });

  // Prepare chart data
  const metrics: RealtimeMetrics[] = metricsData?.data?.metrics || [];
  const windowLabel = selectedWindow === "1min" ? "last minute" : selectedWindow === "5min" ? "last 5 minutes" : "last hour";
  const timeLabels = metrics
    .map((m) =>
      new Date(m.timestamp).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        ...(selectedWindow === "1hour" ? {} : { second: "2-digit" }),
      }),
    )
    .reverse();

  const chartData = {
    labels: timeLabels,
    datasets: [
      {
        label: "Error Rate (%)",
        data: metrics.map((m) => m.error_rate).reverse(),
        borderColor: "rgb(239, 68, 68)",
        backgroundColor: "rgba(239, 68, 68, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
        yAxisID: "y",
      },
      {
        label: "Lines/s",
        data: metrics.map((m) => m.throughput).reverse(),
        borderColor: "rgb(34, 197, 94)",
        backgroundColor: "rgba(34, 197, 94, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
        yAxisID: "y1",
      },
    ],
  };

  // Lines received in each step, split by level.
  const volumeChartData = {
    labels: timeLabels,
    datasets: [
      {
        label: "Errors",
        data: metrics.map((m) => m.error_count).reverse(),
        backgroundColor: "rgba(239, 68, 68, 0.8)",
      },
      {
        label: "Warnings",
        data: metrics.map((m) => m.warn_count ?? 0).reverse(),
        backgroundColor: "rgba(245, 158, 11, 0.8)",
      },
      {
        label: "Other lines",
        data: metrics.map((m) => Math.max(0, m.total_requests - m.error_count - (m.warn_count ?? 0))).reverse(),
        backgroundColor: "rgba(59, 130, 246, 0.5)",
      },
    ],
  };

  const chartOptions = {
    responsive: true,
    interaction: {
      mode: "index" as const,
      intersect: false,
    },
    plugins: {
      legend: {
        display: true,
        position: "top" as const,
      },
      title: {
        display: false,
      },
    },
    scales: {
      y: {
        type: "linear" as const,
        display: true,
        position: "left" as const,
        beginAtZero: true,
        suggestedMax: 10,
        title: {
          display: true,
          text: "Error Rate (%)",
        },
      },
      y1: {
        type: "linear" as const,
        display: true,
        position: "right" as const,
        beginAtZero: true,
        suggestedMax: 1,
        title: {
          display: true,
          text: "Lines/s",
        },
        grid: {
          drawOnChartArea: false,
        },
      },
    },
  };

  const volumeChartOptions = {
    responsive: true,
    interaction: {
      mode: "index" as const,
      intersect: false,
    },
    plugins: {
      legend: {
        display: true,
        position: "top" as const,
      },
    },
    scales: {
      x: { stacked: true },
      y: {
        stacked: true,
        beginAtZero: true,
        ticks: { precision: 0 },
        title: {
          display: true,
          text: "Lines",
        },
      },
    },
  };

  const latestMetric = metricsData?.data?.currentMetric || metrics[metrics.length - 1] || {
    error_rate: 0,
    throughput: 0,
    error_count: 0,
    warn_count: 0,
    total_requests: 0,
  };

  const alerts: AlertData[] = alertsData?.data?.alerts || [];
  const criticalAlerts = alerts.filter((a) => a.severity === "critical").length;
  const warningAlerts = alerts.filter((a) => a.severity === "warning").length;

  const handleViewAlertDetails = (alert: AlertData) => {
    setSelectedAlert(alert);
    setShowAlertModal(true);
  };

  return (
    <AdaptiveLayout
      title="Real-time Analytics"
      subtitle="Live monitoring and alerting dashboard"
      onUploadClick={() => {}}
    >
      <div className="space-y-6">
        {/* Control Bar */}
        <div className="flex items-center justify-between flex-wrap gap-4">
          <div className="flex items-center space-x-2">
            <span className="text-sm font-medium">Window:</span>
            {(["1min", "5min", "1hour"] as const).map((window) => (
              <Button
                key={window}
                variant={selectedWindow === window ? "default" : "outline"}
                size="sm"
                onClick={() => setSelectedWindow(window)}
              >
                {window === "1min" ? "1 Min" : window === "5min" ? "5 Min" : "1 Hour"}
              </Button>
            ))}
          </div>
          <div className="flex items-center space-x-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setIsAutoRefresh(!isAutoRefresh)}
              className="flex items-center space-x-2"
            >
              {isAutoRefresh ? (
                <>
                  <Pause className="h-4 w-4" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  <span>Resume</span>
                </>
              )}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                refetchMetrics();
                refetchAlerts();
              }}
              className="flex items-center space-x-2"
            >
              <RefreshCw className="h-4 w-4" />
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        {/* Live log tail from /api/ingest/logs sources */}
        <LiveLogs />

        {/* Error Simulation Card: hidden. It forwards to the old POS demo backend,
            which isn't deployed. Set SHOW_ERROR_SIMULATION to true to bring it back. */}
        {SHOW_ERROR_SIMULATION && (
        <Card className="border-l-4 border-l-purple-500 bg-gradient-to-br from-purple-50/50 to-indigo-50/50 dark:from-purple-950/20 dark:to-indigo-950/20">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center space-x-2">
              <Bug className="h-5 w-5 text-purple-600" />
              <span>Error Simulation</span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-center gap-4">
              <div className="w-full md:w-64">
                <Select value={selectedScenario} onValueChange={setSelectedScenario}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select Error Scenario" />
                  </SelectTrigger>
                  <SelectContent>
                    {scenarios.map((scenario) => (
                      <SelectItem key={scenario.id} value={scenario.id}>
                        {scenario.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button 
                onClick={() => handleSimulateError(selectedScenario)}
                disabled={!selectedScenario || isSimulating}
                className="bg-purple-600 hover:bg-purple-700"
              >
                {isSimulating ? "Simulating..." : "Trigger Error"}
              </Button>
              
              <div className="h-6 w-px bg-border hidden md:block" />
              
              <div className="flex items-center space-x-2">
                <span className="text-sm text-muted-foreground">Quick Triggers:</span>
                <Button variant="outline" size="sm" onClick={() => handleSimulateError('PAY_006')}>
                  Wallet Fail
                </Button>
                <Button variant="outline" size="sm" onClick={() => handleSimulateError('NET_004')}>
                  DNS Fail
                </Button>
                <Button variant="outline" size="sm" onClick={() => handleSimulateError('HW_005')}>
                  Scale Error
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
        )}

        {/* Health Status */}
        <Card className="border-l-4 border-l-blue-500">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle className="flex items-center space-x-2">
                <Activity className="h-5 w-5 text-blue-500" />
                <span>System Status</span>
              </CardTitle>
              <Badge variant="outline" className="bg-green-50 text-green-700 border-green-200">
                <span className="inline-block w-2 h-2 bg-green-500 rounded-full mr-2 animate-pulse"></span>
                Live
              </Badge>
            </div>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div>
                <p className="text-sm text-muted-foreground">Status</p>
                <p className="text-lg font-semibold text-green-600">
                  {healthData?.data?.status === "healthy" ? "✓ Healthy" : "⚠ Degraded"}
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">API uptime</p>
                <p className="text-lg font-semibold">{(() => {
                  const mins = Math.floor((healthData?.data?.uptime || 0) / 60);
                  return mins < 60 ? `${mins}m` : mins < 48 * 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${Math.floor(mins / 1440)}d`;
                })()}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Log lines/s</p>
                <p className="text-lg font-semibold">{(latestMetric?.throughput ?? 0).toFixed(2)}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Lines received ({windowLabel})</p>
                <p className="text-lg font-semibold">{latestMetric?.total_requests ?? 0}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* AI Error Analysis - No Alerts Message */}
        {(!alertsData?.data?.alerts?.length) && (
          <Card className="border-l-4 border-l-blue-500 bg-gradient-to-br from-blue-50/50 to-indigo-50/50 dark:from-blue-950/20 dark:to-indigo-950/20">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center space-x-2">
                <Lightbulb className="h-5 w-5 text-blue-600" />
                <span>AI Error Analysis (Last {selectedWindow === "1min" ? "1 Minute" : selectedWindow === "5min" ? "5 Minutes" : "1 Hour"})</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex items-center space-x-3 text-muted-foreground">
                <AlertCircle className="h-5 w-5" />
                <p className="text-sm">No active alerts. When errors arrive you can ask AI to analyze them here.</p>
              </div>
            </CardContent>
          </Card>
        )}

        {/* AI Error Analysis - Alerts waiting for a click (AI never runs on its own) */}
        {(Number(alertsData?.data?.alerts?.length) > 0) && (!aiAnalysisData?.data?.hasErrors || !aiAnalysisData?.data?.analysis) && !isAiFetching && (
          <Card className="border-l-4 border-l-blue-500 bg-gradient-to-br from-blue-50/50 to-indigo-50/50 dark:from-blue-950/20 dark:to-indigo-950/20">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center space-x-2">
                <Lightbulb className="h-5 w-5 text-blue-600" />
                <span>AI Error Analysis (Last {selectedWindow === "1min" ? "1 Minute" : selectedWindow === "5min" ? "5 Minutes" : "1 Hour"})</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-wrap items-center gap-3">
                <AlertCircle className="h-5 w-5 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">
                  {alertsData.data.alerts.length} active alert{alertsData.data.alerts.length === 1 ? "" : "s"}.
                </p>
                <Button size="sm" onClick={() => runAiAnalysis()}>
                  <Lightbulb className="h-4 w-4 mr-1" />
                  Analyze with AI
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* AI Error Analysis - Analyzing State */}
        {(Number(alertsData?.data?.alerts?.length) > 0) && (!aiAnalysisData?.data?.hasErrors || !aiAnalysisData?.data?.analysis) && isAiFetching && (
          <Card className="border-l-4 border-l-blue-500 bg-gradient-to-br from-blue-50/50 to-indigo-50/50 dark:from-blue-950/20 dark:to-indigo-950/20">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center space-x-2">
                <Lightbulb className="h-5 w-5 text-blue-600" />
                <span>AI Error Analysis (Last {selectedWindow === "1min" ? "1 Minute" : selectedWindow === "5min" ? "5 Minutes" : "1 Hour"})</span>
                <Loader2 className="h-4 w-4 ml-2 animate-spin text-blue-600" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex items-center space-x-3 text-muted-foreground">
                <p className="text-sm animate-pulse">Running AI analysis on {alertsData.data.alerts.length} active alerts...</p>
              </div>
            </CardContent>
          </Card>
        )}

        {/* AI Error Analysis - With Analysis */}
        {(Number(alertsData?.data?.alerts?.length) > 0) && aiAnalysisData?.data?.hasErrors && aiAnalysisData?.data?.analysis && (
          <Card className="border-l-4 border-l-amber-500 bg-gradient-to-br from-amber-50/50 to-orange-50/50 dark:from-amber-950/20 dark:to-orange-950/20">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between w-full">
                <div className="flex items-center space-x-4">
                  <CardTitle className="flex items-center space-x-2">
                    <Lightbulb className="h-5 w-5 text-amber-600" />
                    <span>AI Error Analysis (Last {selectedWindow === "1min" ? "1 Minute" : selectedWindow === "5min" ? "5 Minutes" : "1 Hour"})</span>
                    {isAiFetching && <Loader2 className="h-4 w-4 ml-2 animate-spin text-amber-600/50" />}
                  </CardTitle>
                  <Button variant="outline" size="sm" className="h-7 text-xs" disabled={isAiFetching} onClick={() => runAiAnalysis()}>
                    Analyze again
                  </Button>
                  <Button variant="outline" size="sm" className="h-7 text-xs flex items-center gap-1 bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100 dark:bg-blue-950/30 dark:text-blue-300 dark:border-blue-800">
                    <Workflow className="h-3 w-3" />
                    AI Automation Workflow
                  </Button>
                  {aiAnalysisData.data.aiProvider && (
                    <div className="flex items-center gap-2">
                      <Badge variant="outline" className="h-7 text-xs bg-green-50 text-green-700 border-green-200 dark:bg-green-950/30 dark:text-green-300">
                        {aiAnalysisData.data.aiProvider}
                      </Badge>
                      {aiAnalysisData.data.aiResponseTimeMs && (
                        <Badge variant="outline" className="h-7 text-xs bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/30 dark:text-purple-300">
                          <Clock className="h-3 w-3 mr-1" />
                          {aiAnalysisData.data.aiResponseTimeMs}ms
                        </Badge>
                      )}
                    </div>
                  )}
                </div>
                <Badge 
                  className={`${
                    aiAnalysisData.data.analysis.severity === "critical" 
                      ? "bg-red-600 hover:bg-red-700" 
                      : aiAnalysisData.data.analysis.severity === "high"
                      ? "bg-orange-600 hover:bg-orange-700"
                      : aiAnalysisData.data.analysis.severity === "medium"
                      ? "bg-yellow-600 hover:bg-yellow-700"
                      : "bg-blue-600 hover:bg-blue-700"
                  } text-white`}
                >
                  {aiAnalysisData.data.analysis.severity?.toUpperCase()}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Error Categories and Types */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <h4 className="text-sm font-semibold text-muted-foreground mb-2">Error Categories</h4>
                  <div className="flex flex-wrap gap-2">
                    {aiAnalysisData.data.analysis.errorCategories?.map((category: string, idx: number) => (
                      <Badge key={idx} variant="outline" className="bg-blue-50 text-blue-700 border-blue-200">
                        {category}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div>
                  <h4 className="text-sm font-semibold text-muted-foreground mb-2">Error Types</h4>
                  <div className="flex flex-wrap gap-2">
                    {aiAnalysisData.data.analysis.errorTypes?.map((type: string, idx: number) => (
                      <Badge key={idx} variant="outline" className="bg-purple-50 text-purple-700 border-purple-200">
                        {type}
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>

              {/* Pattern and Root Cause */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-1">Error Pattern</h4>
                <p className="text-sm text-foreground">{aiAnalysisData.data.analysis.pattern}</p>
              </div>
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-1">Root Cause</h4>
                <p className="text-sm text-foreground">{aiAnalysisData.data.analysis.rootCause}</p>
              </div>

              {/* Impact */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-1">System Impact</h4>
                <p className="text-sm text-foreground">{aiAnalysisData.data.analysis.estimatedImpact}</p>
              </div>

              {/* Immediate Actions */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-2 flex items-center space-x-1">
                  <AlertCircle className="h-4 w-4" />
                  <span>Immediate Actions</span>
                </h4>
                <ul className="space-y-1">
                  {aiAnalysisData.data.analysis.immediateActions?.map((action: string, idx: number) => (
                    <li key={idx} className="text-sm flex items-start space-x-2">
                      <span className="text-red-600 font-bold">→</span>
                      <span>{action}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Suggestions */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-2 flex items-center space-x-1">
                  <Lightbulb className="h-4 w-4" />
                  <span>AI Suggestions</span>
                </h4>
                <ul className="space-y-1">
                  {aiAnalysisData.data.analysis.suggestions?.map((suggestion: string, idx: number) => (
                    <li key={idx} className="text-sm flex items-start space-x-2">
                      <span className="text-amber-600 font-bold">✓</span>
                      <span>{suggestion}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Long Term Fixes */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground mb-2 flex items-center space-x-1">
                  <CheckCircle className="h-4 w-4" />
                  <span>Long-term Fixes</span>
                </h4>
                <ul className="space-y-1">
                  {aiAnalysisData.data.analysis.longTermFixes?.map((fix: string, idx: number) => (
                    <li key={idx} className="text-sm flex items-start space-x-2">
                      <span className="text-green-600 font-bold">⚙</span>
                      <span>{fix}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Jira Integration */}
              {aiAnalysisData.data.analysis.jiraTicket && (
                <div className="mt-4 p-4 bg-blue-50 dark:bg-blue-950/20 rounded-lg border border-blue-100 dark:border-blue-900">
                  <h4 className="text-sm font-semibold text-blue-800 dark:text-blue-300 mb-2 flex items-center justify-between">
                    <span className="flex items-center gap-2">
                      <img src="https://cdn.icon-icons.com/icons2/2699/PNG/512/atlassian_jira_logo_icon_170511.png" alt="Jira" className="w-4 h-4" />
                      Jira Ticket Created
                    </span>
                    <a 
                      href={aiAnalysisData.data.analysis.jiraLink} 
                      target="_blank" 
                      rel="noopener noreferrer"
                      className="text-xs flex items-center gap-1 hover:underline"
                    >
                      {aiAnalysisData.data.analysis.jiraTicket}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </h4>
                  <p className="text-sm text-blue-700 dark:text-blue-400">
                    A Jira ticket has been automatically created for this issue. Status: <strong>{aiAnalysisData.data.analysis.jiraStatus}</strong>
                  </p>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Key Metrics Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          <StatsCard
            title="Error Rate"
            value={`${(latestMetric?.error_rate ?? 0).toFixed(2)}%`}
            icon={AlertTriangle}
            trend={{
              value: `${latestMetric?.error_count ?? 0} of ${latestMetric?.total_requests ?? 0} lines`,
              isPositive: (latestMetric?.error_rate ?? 0) <= 5,
              label: windowLabel,
            }}
            className="bg-gradient-to-br from-red-50 to-red-100 border-red-200/50 dark:from-red-950/20 dark:to-red-900/20 dark:border-red-800/30"
          />
          <StatsCard
            title="Throughput"
            value={`${(latestMetric?.throughput ?? 0).toFixed(2)} lines/s`}
            icon={Zap}
            trend={{
              value: `${latestMetric?.total_requests ?? 0} lines`,
              isPositive: (latestMetric?.total_requests ?? 0) > 0,
              label: windowLabel,
            }}
            className="bg-gradient-to-br from-green-50 to-green-100 border-green-200/50 dark:from-green-950/20 dark:to-green-900/20 dark:border-green-800/30"
          />
          <StatsCard
            title="Warnings"
            value={latestMetric?.warn_count ?? 0}
            icon={AlertCircle}
            trend={{
              value: "warn lines",
              isPositive: (latestMetric?.warn_count ?? 0) === 0,
              label: windowLabel,
            }}
            className="bg-gradient-to-br from-purple-50 to-purple-100 border-purple-200/50 dark:from-purple-950/20 dark:to-purple-900/20 dark:border-purple-800/30"
          />
          <StatsCard
            title="Errors"
            value={latestMetric?.error_count ?? 0}
            icon={TrendingUp}
            trend={{
              value: "error and fatal lines",
              isPositive: (latestMetric?.error_count ?? 0) === 0,
              label: windowLabel,
            }}
            className="bg-gradient-to-br from-orange-50 to-orange-100 border-orange-200/50 dark:from-orange-950/20 dark:to-orange-900/20 dark:border-orange-800/30"
          />
        </div>

        {/* Charts */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <TrendingUp className="h-5 w-5" />
                <span>Error Rate & Throughput</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {metrics.length > 0 ? (
                <Line data={chartData} options={chartOptions} />
              ) : (
                <div className="h-72 flex items-center justify-center text-muted-foreground">
                  No data available
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center space-x-2">
                <Activity className="h-5 w-5" />
                <span>Log Volume by Level</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {metrics.length > 0 ? (
                <Bar data={volumeChartData} options={volumeChartOptions} />
              ) : (
                <div className="h-72 flex items-center justify-center text-muted-foreground">
                  No data available
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Alerts */}
        <Card className={`border-l-4 ${criticalAlerts > 0 ? "border-l-red-500" : "border-l-blue-500"}`}>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="flex items-center space-x-2">
                <AlertTriangle className="h-5 w-5" />
                <span>Active Alerts (Last {selectedWindow === "1min" ? "1 Minute" : selectedWindow === "5min" ? "5 Minutes" : "1 Hour"})</span>
              </CardTitle>
              <div className="flex items-center space-x-2">
                {criticalAlerts > 0 && (
                  <Badge variant="destructive">
                    {criticalAlerts} Critical
                  </Badge>
                )}
                {warningAlerts > 0 && (
                  <Badge variant="secondary">
                    {warningAlerts} Warnings
                  </Badge>
                )}
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {alerts.length > 0 ? (
              <div className="space-y-2 max-h-96 overflow-y-auto">
                {alerts.slice(0, 10).map((alert) => (
                  <div
                    key={alert.id}
                    className="flex items-center justify-between p-3 bg-muted rounded-lg border hover:bg-muted/80 transition-colors"
                  >
                    <div className="flex-1">
                      <div className="flex items-center space-x-2 mb-1">
                        <p className="font-medium text-sm">{alert.rule_name}</p>
                        <Badge
                          variant={
                            alert.severity === "critical"
                              ? "destructive"
                              : alert.severity === "warning"
                              ? "secondary"
                              : "outline"
                          }
                          className="text-xs"
                        >
                          {alert.severity}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {alert.metric}: {(alert.value ?? 0).toFixed(2)} (threshold: {(alert.threshold ?? 0).toFixed(2)})
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleViewAlertDetails(alert)}
                      className="ml-4"
                    >
                      View More
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center py-8 text-muted-foreground">
                <Eye className="h-8 w-8 mx-auto mb-2 opacity-50" />
                <p>No active alerts in the selected time window</p>
                <p className="text-xs mt-1">Showing alerts from the last {selectedWindow === "1min" ? "1 minute" : selectedWindow === "5min" ? "5 minutes" : "1 hour"}</p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Footer */}
        <div className="text-xs text-muted-foreground text-center">
          Last updated: {new Date().toLocaleTimeString()}
          {isAutoRefresh && " • Auto-refreshing every 5 seconds"}
        </div>
      </div>

      {/* Alert Details Modal */}
      <AlertDetailsModal
        isOpen={showAlertModal}
        onClose={() => setShowAlertModal(false)}
        alert={selectedAlert}
        aiAnalysis={aiAnalysisData?.data?.analysis || null}
      />
    </AdaptiveLayout>
  );
}
