import React, { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { StatusBadge, WidgetShell } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

interface StockItem {
  id: number;
  sku: string;
  name: string;
  category: string;
  unitCostCents: number;
  reorderPoint: number;
  reorderQuantity: number;
  onHand: number;
  isLowStock: boolean;
  preferredSupplierId: number | null;
  preferredSupplierName: string | null;
}

interface StockTablePayload {
  orgId?: string;
  items: StockItem[];
  total: number;
  lowStockOnly?: boolean;
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function StockTableApp() {
  const { payload, error, loading, ready, callServerTool, sendMessage } =
    useMcpApp<StockTablePayload>({ name: "StockTable" });
  const [filter, setFilter] = useState("");
  const [onlyLow, setOnlyLow] = useState(false);
  const [busySku, setBusySku] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const rows = useMemo(() => {
    const items = payload?.items ?? [];
    return items.filter((item) => {
      if (onlyLow && !item.isLowStock) return false;
      if (!filter.trim()) return true;
      const q = filter.trim().toLowerCase();
      return (
        item.sku.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
      );
    });
  }, [payload?.items, filter, onlyLow]);

  async function handleQuickDraft(item: StockItem) {
    setBusySku(item.sku);
    setActionMsg(null);
    try {
      await callServerTool("add_to_po_draft", {
        supplierId: item.preferredSupplierId ?? undefined,
        items: [{ sku: item.sku, quantity: item.reorderQuantity }],
      });
      setActionMsg(`Added ${item.reorderQuantity} × ${item.sku} to your PO draft.`);
    } catch (err) {
      setActionMsg(err instanceof Error ? err.message : "Failed to add to PO draft.");
    } finally {
      setBusySku(null);
    }
  }

  return (
    <WidgetShell
      title="Stock Levels"
      subtitle={`${payload?.total ?? rows.length} SKUs`}
      orgId={payload?.orgId}
      badge={
        <StatusBadge
          tone={rows.some((r) => r.isLowStock) ? "warning" : "success"}
          label={`${rows.filter((r) => r.isLowStock).length} low stock`}
        />
      }
      loading={loading}
      error={error}
      footer={
        <button
          type="button"
          className="btn-secondary"
          disabled={!ready}
          onClick={() => sendMessage("Show my current purchase-order draft")}
        >
          View PO Draft
        </button>
      }
    >
      <div className="section">
        <div className="toolbar">
          <input
            type="search"
            className="input"
            placeholder="Filter by SKU, name, or category…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={onlyLow}
              onChange={(e) => setOnlyLow(e.target.checked)}
            />
            Low stock only
          </label>
        </div>
        {actionMsg && <div className="notice">{actionMsg}</div>}
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU / Product</th>
              <th>Category</th>
              <th className="num">On Hand</th>
              <th className="num">Reorder Pt</th>
              <th className="num">Unit Cost</th>
              <th>Supplier</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => (
              <tr key={item.sku} className={item.isLowStock ? "row-alert" : ""}>
                <td>
                  <code>{item.sku}</code>
                  <div className="subline">{item.name}</div>
                </td>
                <td>{item.category}</td>
                <td className="num">
                  <strong>{item.onHand}</strong>{" "}
                  {item.onHand === 0 ? (
                    <StatusBadge tone="danger" label="Out" />
                  ) : item.isLowStock ? (
                    <StatusBadge tone="warning" label="Low" />
                  ) : null}
                </td>
                <td className="num">{item.reorderPoint}</td>
                <td className="num">{formatUsd(item.unitCostCents)}</td>
                <td>{item.preferredSupplierName ?? "—"}</td>
                <td>
                  <button
                    type="button"
                    className="btn-small"
                    disabled={!ready || busySku === item.sku}
                    onClick={() => handleQuickDraft(item)}
                  >
                    {busySku === item.sku ? "Adding…" : `+${item.reorderQuantity} Draft`}
                  </button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="empty-cell">No matching products found.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTableApp />
  </StrictMode>,
);
