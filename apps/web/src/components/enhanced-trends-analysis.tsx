import { SHOW_KIOSK_FEATURES } from "@/lib/features";
import React, { useState, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Line, Doughnut, Bar } from "react-chartjs-2";
import { authenticatedRequest } from "@/lib/auth";
import { BarChart3, Target, AlertCircle, Activity, TrendingUp, TrendingDown, Clock, Store, MonitorSmartphone, BrainCircuit } from "lucide-react";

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
  ArcElement
} from "chart.js";

// Ensure ChartJS is registered if it isn't already handled globally
ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Title,
  Tooltip,
  Legend,
  ArcElement
);

export const EnhancedTrendsAnalysis: React.FC<{ isActive?: boolean; timeframe?: string }> = ({
  isActive = false,
  timeframe = "30d",
}) => {
  const [trendsData, setTrendsData] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(false);

  const fetchTrendsData = async (selectedTimeframe: string) => {
    setIsLoading(true);
    try {
      const url = `/api/trends/analysis?timeframe=${selectedTimeframe}`;
      const data = await authenticatedRequest("GET", url);
        
      if (!data || (Array.isArray(data.errorIdentificationTrends) && data.errorIdentificationTrends.length === 0)) {
        setTrendsData(null);
      } else {
        setTrendsData(data);
      }
    } catch (error) {
      console.error("💥 Failed to fetch trends data:", error);
      setTrendsData(null);
    }
    setIsLoading(false);
  };

  useEffect(() => {
    if (isActive) {
      fetchTrendsData(timeframe);
    }
  }, [isActive, timeframe]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-96">
        <div className="text-center">
          <Activity className="h-8 w-8 animate-spin mx-auto mb-4" />
          <p>Loading categorized trends analysis...</p>
        </div>
      </div>
    );
  }

  if (!trendsData) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Trends Analysis</CardTitle>
        </CardHeader>
        <CardContent>
          <p>No trends data available for {timeframe}. Please try a different timeframe.</p>
        </CardContent>
      </Card>
    );
  }

  // Memoize chart data based on trendsData to avoid unnecessary re-renders
  const identificationChartData = {
    labels: trendsData.errorIdentificationTrends?.map((item: any) => item.period) || [],
    datasets: [
      {
        label: "ML Detected",
        data: trendsData.errorIdentificationTrends?.map((item: any) => item.detection_methods.ml_detected) || [],
        borderColor: "#3b82f6",
        backgroundColor: "rgba(59,130,246,0.1)",
        fill: true,
        tension: 0.4,
      },
      {
        label: "Pattern Matched",
        data: trendsData.errorIdentificationTrends?.map((item: any) => item.detection_methods.pattern_matched) || [],
        borderColor: "#10b981",
        backgroundColor: "rgba(16,185,129,0.1)",
        fill: true,
        tension: 0.4,
      },
      {
        label: "AI Suggested",
        data: trendsData.errorIdentificationTrends?.map((item: any) => item.detection_methods.ai_suggested) || [],
        borderColor: "#8b5cf6",
        backgroundColor: "rgba(139,92,246,0.1)",
        fill: true,
        tension: 0.4,
      },
      {
        label: "User Reported",
        data: trendsData.errorIdentificationTrends?.map((item: any) => item.detection_methods.user_reported) || [],
        borderColor: "#f59e42",
        backgroundColor: "rgba(245,158,66,0.1)",
        fill: true,
        tension: 0.4,
      },
    ],
  };

  const storeImpactData = {
    labels: trendsData.storeImpactAnalysis?.map((item: any) => `Store ${item.store_id}`) || [],
    datasets: [
      {
        label: "Total Errors",
        data: trendsData.storeImpactAnalysis?.map((item: any) => item.total_errors) || [],
        backgroundColor: "#3b82f6",
      },
      {
        label: "Critical Errors",
        data: trendsData.storeImpactAnalysis?.map((item: any) => item.critical_errors) || [],
        backgroundColor: "#ef4444",
      },
    ]
  };

  const kioskImpactData = {
    labels: trendsData.kioskImpactAnalysis?.map((item: any) => `Kiosk ${item.kiosk_id} (${item.store_id})`) || [],
    datasets: [
      {
        label: "Total Errors",
        data: trendsData.kioskImpactAnalysis?.map((item: any) => item.total_errors) || [],
        backgroundColor: "#10b981",
      },
      {
        label: "Critical Errors",
        data: trendsData.kioskImpactAnalysis?.map((item: any) => item.critical_errors) || [],
        backgroundColor: "#ef4444",
      },
    ]
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex justify-between items-center">
            <div>
              <CardTitle className="flex items-center gap-2">
                <BarChart3 className="h-5 w-5" />
                Advanced Trends Analysis
              </CardTitle>
              <CardDescription>
                Categorized performance over {timeframe}
              </CardDescription>
            </div>
          </div>
        </CardHeader>
      </Card>

      <Tabs defaultValue="ai" className="space-y-4">
        <TabsList className={`grid ${SHOW_KIOSK_FEATURES ? "grid-cols-4" : "grid-cols-3"} w-full md:w-[600px] bg-muted/50 p-1`}>
          <TabsTrigger value="ai" className="data-[state=active]:bg-background">AI & Detection</TabsTrigger>
          {SHOW_KIOSK_FEATURES && <TabsTrigger value="stores" className="data-[state=active]:bg-background">Stores & Kiosks</TabsTrigger>}
          <TabsTrigger value="patterns" className="data-[state=active]:bg-background">Error Patterns</TabsTrigger>
          <TabsTrigger value="resolution" className="data-[state=active]:bg-background">Resolution</TabsTrigger>
        </TabsList>

        <TabsContent value="ai" className="space-y-4 mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <BrainCircuit className="h-5 w-5" />
                Error Identification Methods Over Time
              </CardTitle>
              <CardDescription>
                How errors are being detected and identified across different methods
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="h-80">
                <Line
                  data={identificationChartData}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                      legend: { position: "top" },
                      tooltip: { mode: "index", intersect: false },
                    },
                    scales: {
                      x: { display: true, title: { display: true, text: "Time Period" } },
                      y: { beginAtZero: true, title: { display: true, text: "Number of Errors" } },
                    },
                    interaction: { mode: "nearest", axis: "x", intersect: false },
                  }}
                />
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="stores" className="space-y-4 mt-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Store className="h-4 w-4 text-blue-500" /> Top Affected Stores
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-64">
                  {trendsData.storeImpactAnalysis?.length > 0 ? (
                    <Bar 
                      data={storeImpactData} 
                      options={{ responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom" } } }} 
                    />
                  ) : <div className="h-full flex items-center justify-center text-muted-foreground">No store data</div>}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <MonitorSmartphone className="h-4 w-4 text-green-500" /> Top Affected Kiosks
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-64">
                  {trendsData.kioskImpactAnalysis?.length > 0 ? (
                    <Bar 
                      data={kioskImpactData} 
                      options={{ responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "bottom" } } }} 
                    />
                  ) : <div className="h-full flex items-center justify-center text-muted-foreground">No kiosk data</div>}
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="patterns" className="space-y-4 mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertCircle className="h-5 w-5" />
                Recurring Error Pattern Analysis
              </CardTitle>
              <CardDescription>
                Similar errors found multiple times with resolution statistics
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {trendsData.similarErrorAnalysis?.map((pattern: any, index: number) => (
                  <div key={index} className="p-4 border rounded-lg bg-muted/30">
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                      <div className="md:col-span-2">
                        <h4 className="font-semibold mb-2">{pattern.error_pattern}</h4>
                        <div className="flex items-center gap-4 text-sm text-muted-foreground">
                          <span className="flex items-center gap-1">
                            <Activity className="h-4 w-4" />
                            {pattern.occurrence_count} occurrences
                          </span>
                          <span className="flex items-center gap-1">
                            {pattern.trend_direction === "increasing" ? (
                              <TrendingUp className="h-4 w-4 text-red-500" />
                            ) : pattern.trend_direction === "decreasing" ? (
                              <TrendingDown className="h-4 w-4 text-green-500" />
                            ) : (
                              <Activity className="h-4 w-4 text-blue-500" />
                            )}
                            {pattern.trend_direction}
                          </span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex justify-between text-sm">
                          <span>Resolution Rate:</span>
                          <span className="font-medium">{pattern.resolution_rate.toFixed(1)}%</span>
                        </div>
                        <div className="flex justify-between text-sm">
                          <span>Avg Resolution Time:</span>
                          <span className="font-medium">
                            {pattern.avg_resolution_time_hours?.toFixed(1) || "N/A"}h
                          </span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="text-sm font-medium">Severity Distribution:</div>
                        <div className="grid grid-cols-2 gap-1 text-xs">
                          <span className="text-red-600">Critical: {pattern.severity_distribution.critical}</span>
                          <span className="text-orange-600">High: {pattern.severity_distribution.high}</span>
                          <span className="text-yellow-600">Medium: {pattern.severity_distribution.medium}</span>
                          <span className="text-green-600">Low: {pattern.severity_distribution.low}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="resolution" className="space-y-4 mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Clock className="h-5 w-5" />
                Resolution Time Distribution
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="h-64">
                {trendsData.resolutionTimeAnalysis?.resolution_time_distribution ? (
                  <Doughnut
                    data={{
                      labels: Object.keys(trendsData.resolutionTimeAnalysis.resolution_time_distribution),
                      datasets: [
                        {
                          data: Object.values(trendsData.resolutionTimeAnalysis.resolution_time_distribution),
                          backgroundColor: ["#22c55e", "#3b82f6", "#f59e42", "#ef4444", "#8b5cf6"],
                          borderWidth: 2,
                          borderColor: "#ffffff",
                        },
                      ],
                    }}
                    options={{
                      responsive: true,
                      maintainAspectRatio: false,
                      plugins: {
                        legend: { position: "right" },
                        tooltip: {
                          callbacks: {
                            label: (context) => {
                              const total = trendsData.resolutionTimeAnalysis.total_resolved;
                              const percentage = ((context.parsed / total) * 100).toFixed(1);
                              return `${context.label}: ${context.parsed} errors (${percentage}%)`;
                            },
                          },
                        },
                      },
                    }}
                  />
                ) : <div className="h-full flex items-center justify-center text-muted-foreground">No resolution data</div>}
              </div>
              <div className="mt-4 text-center">
                <div className="text-2xl font-bold">
                  {trendsData.resolutionTimeAnalysis?.average_resolution_time_hours?.toFixed(1) || 0}h
                </div>
                <div className="text-sm text-muted-foreground">Average Resolution Time</div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
};
