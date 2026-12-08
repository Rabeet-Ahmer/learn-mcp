import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StatusBadge, WidgetShell } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

interface CategoryStat {
  category: string;
  skuCount: number;
  totalUnits: number;
  valueCents: number;
  lowStockCount: number;
}

interface KpiDashboardPayload {
  orgId?: string;
  totalSkus: number;
  lowStockCount: number;
  outOfStockCount: number;
  totalOnHandUnits: number;
  totalInventoryValueCents: number;
  openPoCount: number;
  openPoValueCents: number;
  draftItemCount?: number;
  byCategory: CategoryStat[];
}

function KpiDashboardApp() {
  const { payload, error, loading, ready, sendMessage } =
    useMcpApp<KpiDashboardPayload>({ name: "InventoryKpiDashboard" });

  const categories = payload?.byCategory ?? [];
  const maxVal = Math.max(1, ...categories.map((c) => c.valueCents));
  const lowCount = payload?.lowStockCount ?? 0;
  const outCount = payload?.outOfStockCount ?? 0;

  return (
    <WidgetShell
      title="Inventory KPI Dashboard"
      subtitle="Live stock & purchasing health"
      orgId={payload?.orgId}
      badge={
        <StatusBadge
          tone={outCount > 0 ? "danger" : lowCount > 0 ? "warning" : "success"}
          label={outCount > 0 ? `${outCount} out of stock` : `${lowCount} low stock`}
        />
      }
      loading={loading}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="btn-secondary"
            disabled={!ready}
            onClick={() => sendMessage("Show all low-stock items in the stock table")}
          >
            Inspect Low Stock
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={!ready}
            onClick={() => sendMessage("Open the reorder form")}
          >
            Build Reorder
          </button>
        </>
      }
    >
      <div className="section">
        <div className="kpi-grid">
          <div className="kpi-card good">
            <div className="kpi-label">Inventory Value</div>
            <div className="kpi-value">
              ${((payload?.totalInventoryValueCents ?? 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div className="kpi-hint">{payload?.totalOnHandUnits ?? 0} total units</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Active SKUs</div>
            <div className="kpi-value">{payload?.totalSkus ?? 0}</div>
            <div className="kpi-hint">{categories.length} categories</div>
          </div>
          <div className={`kpi-card ${outCount > 0 ? "bad" : lowCount > 0 ? "warn" : "good"}`}>
            <div className="kpi-label">Low / Out of Stock</div>
            <div className="kpi-value">
              {lowCount} / {outCount}
            </div>
            <div className="kpi-hint">Needs reorder review</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Open Purchase Orders</div>
            <div className="kpi-value">{payload?.openPoCount ?? 0}</div>
            <div className="kpi-hint">
              ${((payload?.openPoValueCents ?? 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} committed
            </div>
          </div>
        </div>
      </div>

      <div className="section">
        <h2>Inventory Value by Category</h2>
        {categories.map((cat) => (
          <div key={cat.category} className="bar-row">
            <div className="bar-name">
              <strong>{cat.category}</strong>
              <span className="subline"> · {cat.skuCount} SKUs</span>
            </div>
            <div className="bar-track">
              <div
                className="bar-fill"
                style={{ width: `${Math.max(4, Math.round((cat.valueCents / maxVal) * 100))}%` }}
              />
            </div>
            <div className="num">
              ${(cat.valueCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
          </div>
        ))}
      </div>
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiDashboardApp />
  </StrictMode>,
);
