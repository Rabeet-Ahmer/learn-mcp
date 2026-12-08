import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  NoticeBanner,
  StatusBadge,
  WidgetShell,
} from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

interface PlanSummary {
  id: "free" | "pro" | "team";
  name: string;
  monthlyPrice: string;
  monthlyLimit: number;
}

interface PlanUsageData {
  orgId: string;
  planId: "free" | "pro" | "team";
  planName: string;
  monthlyPrice: string;
  status: string;
  month: string;
  usedUnits: number;
  monthlyLimit: number;
  remainingUnits: number;
  canUpgrade: boolean;
  upgradeUrl?: string;
  availablePlans?: PlanSummary[];
  message?: string;
}

function PlanUsageApp() {
  const { payload, error, loading, ready, callServerTool, openLink } =
    useMcpApp<PlanUsageData>({ name: "PlanUsage" });
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const usedUnits = payload?.usedUnits ?? 0;
  const monthlyLimit = payload?.monthlyLimit ?? 100;
  const remainingUnits = payload?.remainingUnits ?? 0;
  const pct =
    monthlyLimit > 0
      ? Math.min(100, Math.round((usedUnits / monthlyLimit) * 100))
      : 100;
  const barClass =
    pct >= 100
      ? "plan-usage-bar-fill is-full"
      : pct >= 80
        ? "plan-usage-bar-fill is-warning"
        : "plan-usage-bar-fill";

  const activeUpgradeUrl = checkoutUrl ?? payload?.upgradeUrl ?? null;

  async function handleStartUpgrade(planId: "pro" | "team") {
    setBusyPlan(planId);
    setActionError(null);
    try {
      const result = await callServerTool("upgrade_plan", { planId });
      const sc = result?.structuredContent as
        | { upgradeUrl?: string; message?: string }
        | undefined;
      if (sc?.upgradeUrl) {
        setCheckoutUrl(sc.upgradeUrl);
        await openLink(sc.upgradeUrl);
      } else if (result?.isError) {
        const text = result.content?.find((c: { type?: string; text?: string }) => c.type === "text")?.text;
        setActionError(text ?? "Could not start upgrade.");
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to start Stripe Checkout.",
      );
    } finally {
      setBusyPlan(null);
    }
  }

  return (
    <WidgetShell
      title={`${payload?.planName ?? "Plan"} Plan`}
      subtitle={payload ? `${payload.monthlyPrice} · ${payload.month}` : "Loading plan…"}
      orgId={payload?.orgId}
      badge={payload ? <StatusBadge status={payload.status} /> : undefined}
      loading={loading}
      loadingText="Loading company plan and usage…"
      error={error}
    >
      <div className="plan-meta-row">
        <span>
          <strong>{usedUnits.toLocaleString()}</strong> of{" "}
          <strong>{monthlyLimit.toLocaleString()}</strong> monthly units used
        </span>
        <span className="muted">{pct}%</span>
      </div>

      <div
        className="plan-usage-bar-track"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={barClass} style={{ width: `${pct}%` }} />
      </div>

      <p className="muted">
        {remainingUnits.toLocaleString()} unit(s) remaining this month.
      </p>

      {pct >= 100 && (
        <NoticeBanner
          tone="error"
          title="Monthly limit reached"
          message="Upgrade your company plan on Stripe to continue running tools."
        />
      )}

      {actionError && <NoticeBanner tone="error" message={actionError} />}

      {ready && activeUpgradeUrl && (
        <div className="plan-actions">
          <button
            type="button"
            className="btn primary"
            onClick={() => void openLink(activeUpgradeUrl)}
          >
            Open Stripe Checkout ↗
          </button>
        </div>
      )}

      {ready && !activeUpgradeUrl && payload?.canUpgrade && payload.planId !== "team" && (
        <div className="plan-actions">
          {payload.planId === "free" && (
            <button
              type="button"
              className="btn primary"
              disabled={busyPlan !== null}
              onClick={() => void handleStartUpgrade("pro")}
            >
              {busyPlan === "pro" ? "Creating Checkout…" : "Upgrade to Pro ($29/mo)"}
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={busyPlan !== null}
            onClick={() => void handleStartUpgrade("team")}
          >
            {busyPlan === "team" ? "Creating Checkout…" : "Upgrade to Team ($99/mo)"}
          </button>
        </div>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsageApp />
  </StrictMode>,
);
