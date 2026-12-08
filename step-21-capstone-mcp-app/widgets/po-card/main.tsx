import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StatusBadge, WidgetShell } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

interface PoItem {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
}

interface PurchaseOrderView {
  poNumber: string;
  supplierName: string;
  status: "draft" | "submitted" | "approved" | "received" | "cancelled";
  notes: string;
  totalCents: number;
  createdAt: string;
  items: PoItem[];
}

interface PoCardPayload {
  orgId?: string;
  purchaseOrders: PurchaseOrderView[];
}

function statusTone(status: PurchaseOrderView["status"]): "info" | "success" | "warning" | "danger" {
  switch (status) {
    case "received":
      return "success";
    case "approved":
      return "info";
    case "cancelled":
      return "danger";
    default:
      return "warning";
  }
}

function PoCardApp() {
  const { payload, error, loading, ready, sendMessage } =
    useMcpApp<PoCardPayload>({ name: "PurchaseOrderCard" });

  const orders = payload?.purchaseOrders ?? [];

  return (
    <WidgetShell
      title="Purchase Orders"
      subtitle={`${orders.length} order(s)`}
      orgId={payload?.orgId}
      loading={loading}
      error={error}
    >
      <div className="section">
        <div className="po-list">
          {orders.map((po) => (
            <div key={po.poNumber} className="po-card">
              <div className="po-head">
                <div>
                  <strong>{po.poNumber}</strong>
                  <div className="po-sub">{po.supplierName}</div>
                </div>
                <div className="po-right">
                  <StatusBadge tone={statusTone(po.status)} label={po.status.toUpperCase()} />
                  <div className="po-total">${(po.totalCents / 100).toFixed(2)}</div>
                </div>
              </div>
              <ul className="po-items">
                {po.items.map((item) => (
                  <li key={item.sku}>
                    <code>{item.sku}</code> · {item.productName} × {item.quantity} ($
                    {(item.lineTotalCents / 100).toFixed(2)})
                  </li>
                ))}
              </ul>
              {po.notes && <div className="po-notes">Note: {po.notes}</div>}
              <div className="po-actions">
                {po.status === "submitted" && (
                  <button
                    type="button"
                    className="btn-small"
                    disabled={!ready}
                    onClick={() => sendMessage(`Approve purchase order ${po.poNumber}`)}
                  >
                    Approve
                  </button>
                )}
                {(po.status === "approved" || po.status === "submitted") && (
                  <button
                    type="button"
                    className="btn-small"
                    disabled={!ready}
                    onClick={() => sendMessage(`Mark purchase order ${po.poNumber} as received`)}
                  >
                    Receive Stock
                  </button>
                )}
              </div>
            </div>
          ))}
          {orders.length === 0 && <div className="empty-cell">No purchase orders found.</div>}
        </div>
      </div>
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCardApp />
  </StrictMode>,
);
