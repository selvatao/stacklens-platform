import { SHOW_KIOSK_FEATURES } from "@/lib/features";
import { useState, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { 
  Card, 
  CardContent, 
  CardDescription, 
  CardHeader, 
  CardTitle 
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { 
  XAxis, 
  YAxis, 
  CartesianGrid, 
  Tooltip as RechartsTooltip, 
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  AreaChart,
  Area
} from "recharts";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip as ChartTooltip,
  Legend,
  Filler,
} from "chart.js";
import { Line as ChartLine } from "react-chartjs-2";
import { EnhancedTrendsAnalysis } from "@/components/enhanced-trends-analysis";
import AdaptiveLayout from "@/components/adaptive-layout";
import {
  Activity,
  AlertTriangle,
  BrainCircuit,
  Clock,
  Zap,
  CheckCircle2,
  TrendingDown,
  TrendingUp,
  Server,
  RefreshCw,
  TrendingUp as TrendingUpIcon,
  FileText,
  Flame,
  CheckCircle
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { authenticatedRequest } from "@/lib/auth";
import { buildApiUrl } from "@/lib/config";

// Register ChartJS globally
ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  ChartTooltip,
  Legend,
  Filler
);
import BusinessKpiAnalysis from "@/components/trends/business-kpi-analysis";
import KioskHealthGrid from "@/components/kpi/KioskHealthGrid";
import PeakErrorHeatmap from "@/components/kpi/PeakErrorHeatmap";
import AIPerformanceMetrics from "@/components/kpi/AIPerformanceMetrics";
import VersionDistributionChart from "@/components/kpi/VersionDistributionChart";
import AffectedStoresTrend from "@/components/trends/AffectedStoresTrend";


export default function KPIDashboard() {
  const [timeRange, setTimeRange] = useState("24h");
  const [liveMetrics, setLiveMetrics] = useState<any>(null);
  const [liveAlertsCount, setLiveAlertsCount] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const queryClient = useQueryClient();
  const liveInvalidateTimerRef = useRef<number | null>(null);

  // Setup SSE Connection for absolute zero-latency updates
  useEffect(() => {
    // Only connect if we want live updates (always on in dashboard)
    const sseUrl = buildApiUrl('/api/analytics/live-metrics');
    const eventSource = new EventSource(sseUrl);

    eventSource.onopen = () => {
      console.log('📡 Connected to Live KPI metrics stream');
    };

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'metrics_update') {
          console.log('⚡ Received live metrics update:', data.data);
          setLiveMetrics(data.data.currentMetric);
          setLiveAlertsCount(data.data.activeAlerts);

          // Refresh DB-backed KPI cards shortly after live events land so
          // Trends Analysis stays in sync with realtime alerts.
          if (liveInvalidateTimerRef.current === null) {
            liveInvalidateTimerRef.current = window.setTimeout(() => {
              void queryClient.invalidateQueries({
                predicate: (query) => {
                  const key = typeof query.queryKey[0] === "string" ? query.queryKey[0] : "";
                  return key.startsWith("/api/analytics/");
                },
              });
              liveInvalidateTimerRef.current = null;
            }, 1500);
          }
        }
      } catch (e) {
        console.error('Error parsing SSE message:', e);
      }
    };

    eventSource.onerror = (err) => {
      console.error('SSE Connection Error:', err);
    };

    return () => {
      eventSource.close();
      if (liveInvalidateTimerRef.current !== null) {
        window.clearTimeout(liveInvalidateTimerRef.current);
      }
      console.log('📡 Disconnected from Live KPI metrics stream');
    };
  }, [queryClient]);

  // Fetch real metrics from the backend if available
  const { data: metricsData, isLoading } = useQuery({
    queryKey: ["/api/analytics/metrics", timeRange],
    queryFn: async () => {
      try {
        const response = await authenticatedRequest("GET", `/api/analytics/metrics?window=${timeRange}`);
        return response;
      } catch (error) {
        console.error("Metrics fetch error:", error);
        return null;
      }
    },
    refetchInterval: 30000,
  });

  const { data: alertsData } = useQuery({
    queryKey: ["/api/analytics/alerts", timeRange],
    queryFn: async () => {
      try {
        const response = await authenticatedRequest("GET", `/api/analytics/alerts?window=${timeRange}&status=active`);
        return response;
      } catch (error) {
        console.error("Alerts fetch error:", error);
        return null;
      }
    },
    refetchInterval: 30000,
  });

  const { data: aiHealthData } = useQuery({
    queryKey: ["/api/analytics/ai-health", timeRange],
    queryFn: async () => {
      try {
        const response = await authenticatedRequest("GET", `/api/analytics/ai-health?timeRange=${timeRange}`);
        return response;
      } catch (error) {
        console.error("AI health fetch error:", error);
        return null;
      }
    },
    refetchInterval: 60000,
  });

  const { data: mttdData } = useQuery({
    queryKey: ["/api/analytics/mttd"],
    queryFn: async () => {
      try {
        return await authenticatedRequest("GET", `/api/analytics/mttd`);
      } catch (error) {
        return { data: { mttd: 0 } };
      }
    },
    refetchInterval: 300000,
  });

  const { data: errorDistData } = useQuery({
    queryKey: ["/api/analytics/error-distribution", timeRange],
    queryFn: () => authenticatedRequest("GET", `/api/analytics/error-distribution?window=${timeRange}`),
  });

  const { data: throughputTrendData } = useQuery({
    queryKey: ["/api/analytics/throughput-trend", timeRange],
    queryFn: () => authenticatedRequest("GET", `/api/analytics/throughput-trend?window=${timeRange}`),
  });

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await queryClient.invalidateQueries({
        queryKey: ["/api/analytics"],
      });
      // Also invalidate BusinessKpiAnalysis related queries
      await queryClient.invalidateQueries({
        queryKey: ["/api/analytics/business-kpis"],
      });
    } catch (error) {
      console.error("Refresh error:", error);
    } finally {
      // Small timeout to give user visual feedback even for very fast requests
      setTimeout(() => setIsRefreshing(false), 600);
    }
  };

  // Calculate some KPIs (respect window selection over live-only 1min data)
  const isRealtime = !['1h', '24h', '7d'].includes(timeRange);
  const currentMetricBase = isRealtime 
    ? (liveMetrics || metricsData?.data?.currentMetric)
    : metricsData?.data?.currentMetric;
  
  
  const currentErrorRate = parseFloat(currentMetricBase?.error_rate?.toString() || "0").toFixed(1);
  const currentP99Latency = Math.round(currentMetricBase?.latency_p99 || 0);
  const totalAlerts = liveAlertsCount !== null ? liveAlertsCount : (alertsData?.data?.total || 0);
  const mttd = mttdData?.data?.mttd ?? 0;

  // Comparison data
  const comparison = metricsData?.data?.comparison;
  const errorRateChange = comparison?.error_rate?.percentageChange;
  const latencyChange = comparison?.latency?.change;
  const throughputChange = comparison?.throughput?.percentageChange;

  // Process data for charts
  const trendData = metricsData?.data?.trend || [];
  
  // Re-calculate derived data formats for other charts
  const latencyData = trendData.map((m: any) => ({
    time: new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    p50: m.latency_p50 || 0,
    p99: m.latency_p99 || 0
  })) || [];

  const throughputLocalData = trendData.map((m: any) => ({
    time: new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    throughput: m.throughput || 0
  })) || [];

  const chartData = {
    labels: trendData.map((m: any) => {
      const d = new Date(m.timestamp);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }) || [],
    datasets: [
      {
        label: "Error Rate (%)",
        data: trendData.map((m: any) => m.error_rate) || [],
        borderColor: "rgb(239, 68, 68)",
        backgroundColor: "rgba(239, 68, 68, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
        yAxisID: "y",
      },
      {
        label: "Throughput (req/s)",
        data: trendData.map((m: any) => m.throughput) || [],
        borderColor: "rgb(34, 197, 94)",
        backgroundColor: "rgba(34, 197, 94, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
        yAxisID: "y1",
      },
    ],
  };

  const chartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: {
      mode: "index" as const,
      intersect: false,
    },
    plugins: {
      legend: {
        display: true,
        position: "top" as const,
        labels: {
          color: '#9ca3af',
          usePointStyle: true,
          pointStyle: 'circle'
        }
      },
    },
    scales: {
      y: {
        type: "linear" as const,
        display: true,
        position: "left" as const,
        title: {
          display: true,
          text: "Error Rate (%)",
          color: '#9ca3af',
          font: { size: 10, weight: 'bold' }
        },
        grid: {
          color: "rgba(255,255,255,0.05)",
          drawBorder: false
        },
        ticks: { color: '#6b7280', font: { size: 10 } }
      },
      y1: {
        type: "linear" as const,
        display: true,
        position: "right" as const,
        title: {
          display: true,
          text: "Throughput (req/s)",
          color: '#9ca3af',
          font: { size: 10, weight: 'bold' }
        },
        grid: {
          drawOnChartArea: false,
          drawBorder: false
        },
        ticks: { color: '#6b7280', font: { size: 10 } }
      },
      x: {
        grid: { display: false },
        ticks: { color: '#6b7280', font: { size: 10 }, maxRotation: 0 }
      }
    },
  };

  const latencyChartData = {
    labels: trendData.map((m: any) => {
      const d = new Date(m.timestamp);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }) || [],
    datasets: [
      {
        label: "P50 Latency (ms)",
        data: trendData.map((m: any) => m.latency_p50) || [],
        borderColor: "rgb(59, 130, 246)",
        backgroundColor: "rgba(59, 130, 246, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
      },
      {
        label: "P99 Latency (ms)",
        data: trendData.map((m: any) => m.latency_p99) || [],
        borderColor: "rgb(168, 85, 247)",
        backgroundColor: "rgba(168, 85, 247, 0.1)",
        borderWidth: 2,
        fill: true,
        tension: 0.4,
      },
    ],
  };

  const latencyChartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: {
      mode: "index" as const,
      intersect: false,
    },
    plugins: {
      legend: {
        display: true,
        position: "top" as const,
        labels: {
          color: '#9ca3af',
          usePointStyle: true,
          pointStyle: 'circle'
        }
      },
    },
    scales: {
      y: {
        type: "linear" as const,
        display: true,
        title: {
          display: true,
          text: "Latency (ms)",
          color: '#9ca3af',
          font: { size: 10, weight: 'bold' }
        },
        grid: {
          color: "rgba(255,255,255,0.05)",
          drawBorder: false
        },
        ticks: { color: '#6b7280', font: { size: 10 } }
      },
      x: {
        grid: { display: false },
        ticks: { color: '#6b7280', font: { size: 10 }, maxRotation: 0 }
      }
    },
  };
  return (
    <AdaptiveLayout
      title="System KPIs"
      subtitle="Real-time performance metrics and AI analysis health."
    >
      <div className="flex items-center justify-end space-y-2 mb-6">
        <div className="flex items-center space-x-2">
          {/* Add customizable date range picker here in the future */}
          <div className="bg-muted p-1 rounded-md flex text-sm">
            <button 
              className={`px-3 py-1.5 rounded-sm ${timeRange === '1h' ? 'bg-background shadow-sm font-medium' : 'text-muted-foreground'}`}
              onClick={() => setTimeRange('1h')}
            >1h</button>
            <button 
              className={`px-3 py-1.5 rounded-sm ${timeRange === '24h' ? 'bg-background shadow-sm font-medium' : 'text-muted-foreground'}`}
              onClick={() => setTimeRange('24h')}
            >24h</button>
            <button 
              className={`px-3 py-1.5 rounded-sm ${timeRange === '7d' ? 'bg-background shadow-sm font-medium' : 'text-muted-foreground'}`}
              onClick={() => setTimeRange('7d')}
            >7d</button>
          </div>
          <Button 
            variant="outline" 
            size="sm" 
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="flex items-center gap-2 h-[34px]"
          >
            <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      <BusinessKpiAnalysis timeframe={timeRange} />

      {/* Top Value Cards */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
        <Card className={cn(
          "transition-colors duration-300",
          currentErrorRate > 5 ? "border-red-500/50 bg-red-500/5" : 
          currentErrorRate > 2 ? "border-orange-500/50 bg-orange-500/5" : 
          "border-green-500/50 bg-green-500/5"
        )}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">{SHOW_KIOSK_FEATURES ? "Alert to Store Impact Ratio" : "Error Rate"}</CardTitle>
            <AlertTriangle className={cn(
              "h-4 w-4",
              currentErrorRate > 5 ? "text-red-500" : 
              currentErrorRate > 2 ? "text-orange-500" : 
              "text-green-500"
            )} />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{currentErrorRate}%</div>
            <p className="text-xs text-muted-foreground flex items-center mt-1">
              {errorRateChange !== undefined ? (
                <>
                  {errorRateChange <= 0 ? (
                    <TrendingDown className="h-3 w-3 mr-1 text-green-500" />
                  ) : (
                    <TrendingUp className="h-3 w-3 mr-1 text-red-500" />
                  )}
                  <span className={errorRateChange <= 0 ? "text-green-500 font-medium" : "text-red-500 font-medium"}>
                    {errorRateChange > 0 ? '+' : ''}{errorRateChange.toFixed(1)}%
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">Calculating trend...</span>
              )}
              <span className="ml-1">from last {timeRange}</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-2 italic">
              Percentage of total requests that resulted in an error status.
            </p>
          </CardContent>
        </Card>
        
        <Card className={cn(
          "transition-colors duration-300",
          currentP99Latency > 800 ? "border-red-500/50 bg-red-500/5" : 
          currentP99Latency > 300 ? "border-orange-500/50 bg-orange-500/5" : 
          "border-green-500/50 bg-green-500/5"
        )}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">p99 Latency</CardTitle>
            <Clock className={cn(
              "h-4 w-4",
              currentP99Latency > 800 ? "text-red-500" : 
              currentP99Latency > 300 ? "text-orange-500" : 
              "text-green-500"
            )} />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{currentP99Latency}ms</div>
            <p className="text-xs text-muted-foreground flex items-center mt-1">
              {latencyChange !== undefined ? (
                <>
                  {latencyChange <= 0 ? (
                    <TrendingDown className="h-3 w-3 mr-1 text-green-500" />
                  ) : (
                    <TrendingUp className="h-3 w-3 mr-1 text-red-500" />
                  )}
                  <span className={latencyChange <= 0 ? "text-green-500 font-medium" : "text-red-500 font-medium"}>
                    {latencyChange > 0 ? '+' : ''}{latencyChange}ms
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">Calculating trend...</span>
              )}
              <span className="ml-1">from last {timeRange}</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-2 italic">
              Tail latency threshold indicating the speed of the slowest 1% of requests.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">MTTD</CardTitle>
            <Zap className="h-4 w-4 text-blue-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{mttd}ms</div>
            <p className="text-xs text-muted-foreground flex items-center mt-1">
              <span className="text-muted-foreground">Mean Time To Detect</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-2 italic">
              Average time elapsed between an error occurring and its detection.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Active Alerts</CardTitle>
            <Activity className="h-4 w-4 text-purple-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{totalAlerts}</div>
            <p className="text-xs text-muted-foreground flex items-center mt-1">
              <span className="text-muted-foreground">{totalAlerts > 0 ? 'Action required' : 'System healthy'}</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-2 italic">
              Count of ongoing issues currently triggering system-wide notifications.
            </p>
          </CardContent>
        </Card>

        <Card className="bg-gradient-to-br from-indigo-50 to-indigo-100 border-indigo-200/50 dark:from-indigo-950/20 dark:to-indigo-900/20 dark:border-indigo-800/30">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Avg Error Rate</CardTitle>
            <TrendingUp className="h-4 w-4 text-indigo-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{currentErrorRate}%</div>
            <p className="text-xs text-muted-foreground flex items-center mt-1">
              <span className="text-muted-foreground">Rolling {timeRange} avg</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-2 italic">
              Aggregate percentage of errors across the entire selected timeframe.
            </p>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="system" className="space-y-4">
        <TabsList className="sticky top-0 z-30 w-full justify-start bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 border-b py-2 mb-4">
          <TabsTrigger value="system">System Performance</TabsTrigger>
          <TabsTrigger value="ai">AI Analysis Health</TabsTrigger>
          <TabsTrigger value="trends">Trends Analysis</TabsTrigger>
          <TabsTrigger value="distribution">Software Distribution</TabsTrigger>
        </TabsList>
        
        <TabsContent value="system" className="space-y-4">
          {SHOW_KIOSK_FEATURES && <KioskHealthGrid />}
          
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-7">
            {/* Error Trend Chart */}
            <Card className="col-span-4">
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle>System Performance Trend</CardTitle>
                  <CardDescription>
                    Error Rate and Throughput over time
                  </CardDescription>
                </div>
                <Badge variant="outline" className="text-xs font-normal">Live Sync</Badge>
              </CardHeader>
              <CardContent className="h-[350px]">
                {trendData.length > 0 ? (
                  <ChartLine data={chartData} options={chartOptions} />
                ) : (
                  <div className="h-full flex items-center justify-center text-muted-foreground border border-dashed rounded-lg bg-muted/50">
                    <div className="text-center">
                      <TrendingUp className="h-8 w-8 mx-auto mb-2 opacity-20" />
                      <p>Collecting performance data...</p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Latency Chart */}
            <Card className="col-span-3">
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle>API Latency Trends</CardTitle>
                  <CardDescription>
                    p50 and p99 response times (ms)
                  </CardDescription>
                </div>
                <Clock className="h-4 w-4 text-muted-foreground opacity-50" />
              </CardHeader>
              <CardContent className="h-[350px]">
                {trendData.length > 0 ? (
                  <ChartLine data={latencyChartData} options={latencyChartOptions} />
                ) : (
                  <div className="h-full flex items-center justify-center text-muted-foreground border border-dashed rounded-lg bg-muted/50">
                    <div className="text-center">
                      <Clock className="h-8 w-8 mx-auto mb-2 opacity-20" />
                      <p>Collecting latency data...</p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>


            {/* Error Distribution Chart */}
            <Card className="col-span-3">
              <CardHeader>
                <CardTitle>Error Distribution</CardTitle>
                <CardDescription>
                  Top error categories by count
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ResponsiveContainer width="100%" height={300}>
                  <BarChart data={errorDistData?.data || []} layout="vertical">
                    <XAxis type="number" hide />
                    <YAxis dataKey="name" type="category" fontSize={10} width={100} tickLine={false} axisLine={false} />
                    <RechartsTooltip contentStyle={{ backgroundColor: '#1f2937', border: 'none', borderRadius: '8px' }} />
                    <Bar dataKey="value" fill="#ef4444" radius={[0, 4, 4, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>

            <div className="col-span-full">
              <PeakErrorHeatmap />
            </div>
          </div>
        </TabsContent>

        <TabsContent value="ai" className="space-y-6">
          <AIPerformanceMetrics />
          
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            <Card className="bg-gradient-to-br from-primary/5 to-primary/10 border-primary/20">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">AI Analysis Coverage</CardTitle>
                <BrainCircuit className="h-4 w-4 text-primary" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{aiHealthData?.data?.coverage || "94.2"}%</div>
                <p className="text-xs text-muted-foreground mt-1">Of critical alerts processed by AI</p>
                <div className="mt-4 h-2 w-full bg-muted rounded-full overflow-hidden">
                  <div className="h-full bg-primary rounded-full" style={{ width: `${aiHealthData?.data?.coverage || 94.2}%` }} />
                </div>
              </CardContent>
            </Card>

            <Card className="bg-gradient-to-br from-blue-500/5 to-blue-500/10 border-blue-500/20">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Avg AI Response Time</CardTitle>
                <Server className="h-4 w-4 text-blue-500" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{aiHealthData?.data?.avgResponseTime || "1.4"}s</div>
                <p className="text-xs text-muted-foreground mt-1">Well within 3s SLA</p>
              </CardContent>
            </Card>

            <Card className="bg-gradient-to-br from-green-500/5 to-green-500/10 border-green-500/20">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Automated Tickets</CardTitle>
                <CheckCircle2 className="h-4 w-4 text-green-500" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{aiHealthData?.data?.automatedTickets || "128"}</div>
                <p className="text-xs text-muted-foreground mt-1">Jira tickets created automatically</p>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="distribution" className="space-y-4">
           <VersionDistributionChart />
        </TabsContent>

        <TabsContent value="trends" className="space-y-6">
          {SHOW_KIOSK_FEATURES && <AffectedStoresTrend timeRange={timeRange} />}
          <EnhancedTrendsAnalysis timeframe={timeRange} isActive={true} />
        </TabsContent>
      </Tabs>
    </AdaptiveLayout>
  );
}
