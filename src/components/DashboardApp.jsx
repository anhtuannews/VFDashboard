import React, { useState, Suspense } from "react";
import { useStore } from "@nanostores/react";
import { vehicleStore } from "../stores/vehicleStore";
import DashboardController from "./DashboardController";
import AuthGate from "./AuthGate";
import VehicleHeader from "./VehicleHeader";
import CarStatus from "./CarStatus";
import ChargingHistory from "./ChargingHistory";
import { EnvironmentCard, MapCard } from "./ControlGrid";
import DigitalTwin from "./DigitalTwin";
import SystemHealth from "./SystemHealth";
import MobileNav from "./MobileNav";
import ErrorBoundary from "./ErrorBoundary";

// Lazy load heavy drawers — only fetched when opened
const ChargingHistoryDrawer = React.lazy(
  () => import("./ChargingHistoryDrawer"),
);
const TelemetryDrawer = React.lazy(() => import("./TelemetryDrawer"));

// Electron detection (stable after mount)
const isElectron =
  typeof window !== "undefined" && !!window.electronAPI;
const isMacElectron =
  isElectron && window.electronAPI?.platform === "darwin";

export default function DashboardApp({ vin: initialVin }) {
  const { isInitialized, vin } = useStore(vehicleStore);
  const [activeTab, setActiveTab] = useState("vehicle");
  const [isChargingDrawerOpen, setIsChargingDrawerOpen] = useState(false);
  const [isTelemetryDrawerOpen, setIsTelemetryDrawerOpen] = useState(false);

  const handleOpenCharging = () => {
    setIsChargingDrawerOpen(true);
  };

  const handleOpenTelemetry = () => {
    setIsTelemetryDrawerOpen(true);
  };

  // --- Layout classes: Electron = viewport-locked grid, Web = responsive ---

  // --- Layout classes: Electron = viewport-locked (same grid as web desktop), Web = responsive ---
  // Electron mirrors the md: (desktop) layout from web but locks to viewport height.
  // Web keeps full responsive behavior (mobile tabs + desktop scrollable grid).

  // Outer container: Electron = fixed viewport, Web = static with page scroll
  // macOS Electron: top padding moved to <header> so the header itself becomes the drag zone
  const containerClass = isElectron
    ? "fixed inset-0 w-full h-[100dvh] px-4 pt-2 pb-4 grid grid-rows-[auto_1fr] gap-2 overflow-hidden animate-in fade-in duration-700"
    : "fixed inset-0 w-full h-[100dvh] z-0 md:static md:min-h-[100dvh] md:h-auto md:max-w-7xl md:min-w-[1280px] md:mx-auto p-4 md:pt-2 pb-28 md:pb-2 animate-in fade-in duration-700 flex flex-col md:grid md:grid-rows-[auto_1fr] md:gap-2 overflow-hidden md:overflow-visible";

  // Main grid: same 12-col ratio (3-6-3) as web desktop
  // Electron: no overflow-hidden here — container is the only clip boundary (preserves card shadows)
  const mainClass = isElectron
    ? "flex-1 grid grid-cols-12 gap-3 min-h-0"
    : "flex-1 flex flex-col md:grid md:grid-cols-12 md:grid-rows-[1fr] gap-4 md:gap-3 min-h-0";

  // Left column (col-span-3): Energy + Vehicle Status
  // Electron: no overflow-hidden — cards have their own overflow control; column allows shadow to show
  const leftColClass = isElectron
    ? "col-span-3 flex flex-col gap-3 min-h-0"
    : `md:col-span-3 flex flex-col gap-4 md:gap-2 ${activeTab === "energy_env" || activeTab === "status" ? "flex-1 min-h-0" : "hidden md:flex"}`;

  // Energy section — fixed height in Electron, scrollable on mobile web
  const energySectionClass = isElectron
    ? "flex-shrink-0"
    : `${activeTab === "energy_env" ? "flex-1 flex flex-col min-h-0 overflow-y-auto md:overflow-visible scrollbar-none" : "hidden md:block"}`;

  // Vehicle Status section — fills remaining height in Electron
  const statusSectionClass = isElectron
    ? "flex-1 flex flex-col min-h-0"
    : `${activeTab === "status" ? "flex-1 block" : "hidden md:flex md:flex-1 md:flex-col"}`;

  // Center column (col-span-6): Digital Twin
  const centerColClass = isElectron
    ? "col-span-6 relative bg-gray-800/10 rounded-3xl border border-white/5 shadow-2xl backdrop-blur-sm overflow-hidden"
    : `md:col-span-6 relative bg-gray-800/10 rounded-3xl border border-white/5 shadow-2xl backdrop-blur-sm overflow-hidden md:block flex-1 ${activeTab === "vehicle" ? "flex flex-col" : "hidden md:block"}`;

  // Right column (col-span-3): Environment + Location
  const rightColClass = isElectron
    ? "col-span-3 flex flex-col gap-3 min-h-0"
    : `md:col-span-3 flex flex-col ${activeTab === "location" ? "gap-0 md:gap-2 flex-1" : "gap-2 hidden md:flex"}`;

  // Location section — flex-1 to fill remaining height in right column
  const locationSectionClass = isElectron
    ? "flex-1 flex flex-col min-h-0"
    : `${activeTab === "location" ? "flex-1 block" : "hidden md:flex md:flex-1 md:flex-col"}`;

  return (
    <>
      {/* Render DashboardController once — persists across loading→initialized transition.
          This prevents the double data-fetch that caused the loading flash. */}
      <DashboardController vin={initialVin} />

      {!isInitialized || !vin ? (
        <AuthGate />
      ) : (
        <div className={containerClass}>
          <header className={`flex-shrink-0 relative z-[60] ${isMacElectron ? "pt-[36px]" : ""}`}>
            <VehicleHeader
              onOpenCharging={handleOpenCharging}
              onOpenTelemetry={handleOpenTelemetry}
            />
          </header>

          <main className={mainClass}>
            {/* LEFT COLUMN: Energy (Top) + Vehicle Status (Bottom) */}
            <div className={leftColClass}>
              {/* Tab 2: Energy — scrollable on mobile (CarStatus + ChargingHistory) */}
              <div className={energySectionClass}>
                <div className="flex-shrink-0">
                  <ErrorBoundary>
                    <CarStatus />
                  </ErrorBoundary>
                </div>
                {/* Mobile only: inline charging history below energy */}
                {!isElectron && activeTab === "energy_env" && (
                  <div className="md:hidden mt-4 bg-white rounded-3xl p-4 shadow-sm border border-gray-100">
                    <ErrorBoundary>
                      <ChargingHistory inline />
                    </ErrorBoundary>
                  </div>
                )}
              </div>
              {/* Tab 3: Vehicle Status */}
              <div className={statusSectionClass}>
                <ErrorBoundary>
                  <SystemHealth onOpenTelemetry={handleOpenTelemetry} />
                </ErrorBoundary>
              </div>
            </div>

            {/* CENTER COLUMN: Digital Twin */}
            <div className={centerColClass}>
              <ErrorBoundary>
                <DigitalTwin />
              </ErrorBoundary>
            </div>

            {/* RIGHT COLUMN: Environment (Top) + Location (Bottom) */}
            <div className={rightColClass}>
              {/* Environment */}
              <div className={isElectron ? "flex-shrink-0" : "hidden md:block"}>
                <ErrorBoundary>
                  <EnvironmentCard />
                </ErrorBoundary>
              </div>
              {/* Tab 4: Location */}
              <div className={locationSectionClass}>
                <ErrorBoundary>
                  <MapCard />
                </ErrorBoundary>
              </div>
            </div>
          </main>

          {/* MobileNav: only for web (hidden in Electron) */}
          {!isElectron && (
            <MobileNav
              activeTab={activeTab}
              onTabChange={setActiveTab}
              onScan={handleOpenTelemetry}
            />
          )}

          <Suspense fallback={null}>
            {isChargingDrawerOpen && (
              <ChargingHistoryDrawer
                isOpen={isChargingDrawerOpen}
                onClose={() => setIsChargingDrawerOpen(false)}
              />
            )}
            {isTelemetryDrawerOpen && (
              <TelemetryDrawer
                isOpen={isTelemetryDrawerOpen}
                onClose={() => setIsTelemetryDrawerOpen(false)}
              />
            )}
          </Suspense>
        </div>
      )}
    </>
  );
}
