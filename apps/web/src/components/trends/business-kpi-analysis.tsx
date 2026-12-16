import { SHOW_KIOSK_FEATURES } from "@/lib/features";
import React, { Suspense, lazy } from "react";
import { Loader2 } from "lucide-react";

// Lazy load individual real-time KPI components
const KpiStores = lazy(() => import("@/components/trends/kpi-stores"));
const KpiKiosks = lazy(() => import("@/components/trends/kpi-kiosks"));
const KpiErrors = lazy(() => import("@/components/trends/kpi-errors"));
const KpiResolutions = lazy(() => import("@/components/trends/kpi-resolutions"));
const KpiAiAnalysis = lazy(() => import("@/components/trends/kpi-ai-analysis"));

interface BusinessKpiAnalysisProps {
  timeframe: string;
}

const LoadingCard = () => (
  <div className="flex justify-center items-center h-[120px] border rounded-xl bg-card">
    <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
  </div>
);

const BusinessKpiAnalysis: React.FC<BusinessKpiAnalysisProps> = ({ timeframe }) => {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4 mb-6">
      {SHOW_KIOSK_FEATURES && (
        <>
          <Suspense fallback={<LoadingCard />}>
            <KpiStores timeframe={timeframe} />
          </Suspense>
          <Suspense fallback={<LoadingCard />}>
            <KpiKiosks timeframe={timeframe} />
          </Suspense>
        </>
      )}
      <Suspense fallback={<LoadingCard />}>
        <KpiErrors timeframe={timeframe} />
      </Suspense>
      <Suspense fallback={<LoadingCard />}>
        <KpiResolutions timeframe={timeframe} />
      </Suspense>
      <Suspense fallback={<LoadingCard />}>
        <KpiAiAnalysis timeframe={timeframe} />
      </Suspense>
    </div>
  );
};

export default BusinessKpiAnalysis;
