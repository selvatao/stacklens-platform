import { Switch, Route } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useQuery } from "@tanstack/react-query";
import { authManager } from "./lib/auth";
import { useEffect } from "react";
import { ThemeProvider } from "@/components/theme-provider";
import { LayoutProvider } from "@/contexts/layout-context";
import { SettingsProvider } from "@/contexts/settings-context";
import { FirebaseAuthWrapper } from "@/components/firebase-auth-wrapper";

// Pages
import Dashboard from "@/pages/dashboard";
import Upload from "@/pages/upload";
import AllErrors from "@/pages/all-errors";
import AnalysisHistory from "@/pages/analysis-history";
import AIAnalysis from "@/pages/ai-analysis";
import EnhancedAIAnalysis from "@/pages/enhanced-ai-analysis";
import AIEnhancedDashboard from "@/pages/ai-enhanced-dashboard";
import Realtime from "@/pages/realtime";
import KPIDashboard from "@/pages/kpi-dashboard";
import Reports from "@/pages/reports";
import Settings from "@/pages/settings";
import Profile from "@/pages/profile";
import Admin from "@/pages/admin";
import StoreKioskManagement from "@/pages/store-kiosk-management";
import FleetPage from "@/pages/fleet";
import KioskDetailPage from "@/pages/kiosk-detail";
import IncidentsPage from "@/pages/incidents";
import PlaybooksPage from "@/pages/playbooks";
import KnowledgePage from "@/pages/knowledge";
import KioskAnalyticsPage from "@/pages/kiosk-analytics";
import POSScenariosPage from "@/pages/pos-scenarios";
import TrainingUpload from "@/pages/training-upload";
import IntegrationSync from "@/pages/integration-sync";
import AIResponseQuality from "@/pages/ai-response-quality";
import Login from "@/pages/login";
import PredictiveInsights from "@/pages/predictive-insights";
import NotFound from "@/pages/not-found";

function Router() {
  const { data: user, isLoading, refetch } = useQuery({
    queryKey: ["/api/auth/me"],
    queryFn: () => authManager.getCurrentUser(),
    retry: false,
    staleTime: 0, // Always check for fresh auth state
    gcTime: 0, // Don't cache auth state
    refetchOnWindowFocus: true, // Refetch when window gains focus
    refetchOnMount: true, // Always refetch on mount
  });

  useEffect(() => {
    // Theme is now managed by ThemeProvider component
    // Removed manual classList.add("dark") to allow theme persistence
  }, []);

  // Debug logging
  useEffect(() => {
    console.log("🔍 Auth Query State:", { user, isLoading, hasUser: !!user });
  }, [user, isLoading]);

  if (isLoading) {
    console.log("🔍 Showing loading screen - auth query is loading");
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="flex items-center space-x-2">
          <div className="w-4 h-4 bg-primary rounded-full animate-pulse"></div>
          <div className="w-4 h-4 bg-primary rounded-full animate-pulse delay-100"></div>
          <div className="w-4 h-4 bg-primary rounded-full animate-pulse delay-200"></div>
        </div>
      </div>
    );
  }

  if (!user) {
    console.log("🔍 Showing login screen - no user found");
    return <Login />;
  }

  console.log("🔍 Showing main app - user authenticated:", user.username);

  return (
    <Switch>
      <Route path="/" component={Dashboard} />
      <Route path="/dashboard" component={Dashboard} />
      <Route path="/login" component={() => {
        // Redirect to dashboard if user tries to access login page while authenticated
        window.location.href = "/dashboard";
        return null;
      }} />
      <Route path="/realtime" component={Realtime} />
      <Route path="/predictive-insights" component={PredictiveInsights} />
      <Route path="/kpi-dashboard" component={KPIDashboard} />
      <Route path="/ai-dashboard" component={AIEnhancedDashboard} />
      <Route path="/upload" component={Upload} />
      <Route path="/all-errors" component={AllErrors} />
      <Route path="/analysis-history" component={AnalysisHistory} />
      <Route path="/ai-analysis" component={AIAnalysis} />
      <Route path="/enhanced-ai-analysis" component={EnhancedAIAnalysis} />
      <Route path="/reports" component={Reports} />
      <Route path="/pos-scenarios" component={POSScenariosPage} />
      <Route path="/training-upload" component={TrainingUpload} />
      <Route path="/integration-sync" component={IntegrationSync} />
      <Route path="/ai-response-quality" component={AIResponseQuality} />
      <Route path="/settings" component={Settings} />
      <Route path="/profile" component={Profile} />
      <Route path="/admin" component={Admin} />
      <Route path="/store-kiosk-management" component={StoreKioskManagement} />
      <Route path="/fleet" component={FleetPage} />
      <Route path="/fleet/:id" component={KioskDetailPage} />
      <Route path="/incidents" component={IncidentsPage} />
      <Route path="/playbooks" component={PlaybooksPage} />
      <Route path="/knowledge" component={KnowledgePage} />
      <Route path="/kiosk-analytics" component={KioskAnalyticsPage} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider defaultTheme="dark" storageKey="stacklens-ui-theme">
        <LayoutProvider>
          <SettingsProvider>
            <TooltipProvider>
              <FirebaseAuthWrapper>
                <Toaster />
                <Router />
              </FirebaseAuthWrapper>
            </TooltipProvider>
          </SettingsProvider>
        </LayoutProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
