import React, { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { NoticeBanner, StatusBadge, WidgetShell } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

interface SupplierOption {
  id: number;
  name: string;
  leadTimeDays: number;
}

interface ProductOption {
  sku: string;
  name: string;
  onHand: number;
  reorderPoint: number;
  reorderQuantity: number;
  unitCostCents: number;
  preferredSupplierId: number | null;
}

interface ReorderFormPayload {
  orgId?: string;
  suppliers: SupplierOption[];
  products: ProductOption[];
  draft?: {
    supplierId: number | null;
    notes: string | null;
    items: Array<{ sku: string; quantity: number }>;
  } | null;
}

function ReorderFormApp() {
  const { payload, error, loading, ready, callServerTool, sendMessage } =
    useMcpApp<ReorderFormPayload>({ name: "ReorderForm" });

  const [supplierId, setSupplierId] = useState<string>("");
  const [selectedSku, setSelectedSku] = useState<string>("");
  const [quantity, setQuantity] = useState<number>(25);
  const [notes, setNotes] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ tone: "info" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!payload) return;
    if (!supplierId && payload.draft?.supplierId) {
      setSupplierId(String(payload.draft.supplierId));
    } else if (!supplierId && payload.suppliers.length > 0) {
      setSupplierId(String(payload.suppliers[0].id));
    }
    if (!selectedSku && payload.products.length > 0) {
      const firstLow = payload.products.find((p) => p.onHand <= p.reorderPoint) ?? payload.products[0];
      setSelectedSku(firstLow.sku);
      setQuantity(firstLow.reorderQuantity);
    }
    if (!notes && payload.draft?.notes) {
      setNotes(payload.draft.notes);
    }
  }, [payload, supplierId, selectedSku, notes]);

  async function handleAddDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSku || quantity <= 0) return;
    setSubmitting(true);
    setStatusMsg(null);
    try {
      await callServerTool("add_to_po_draft", {
        supplierId: supplierId ? Number(supplierId) : undefined,
        notes: notes || undefined,
        items: [{ sku: selectedSku, quantity }],
      });
      setStatusMsg({ tone: "info", text: `Saved ${quantity} x ${selectedSku} to PO draft.` });
    } catch (err) {
      setStatusMsg({ tone: "error", text: err instanceof Error ? err.message : "Failed to save draft." });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <WidgetShell
      title="Reorder & PO Form"
      subtitle="Build a purchase order"
      orgId={payload?.orgId}
      badge={<StatusBadge tone="info" label={`${payload?.draft?.items.length ?? 0} draft lines`} />}
      loading={loading}
      error={error}
      footer={
        <button
          type="button"
          className="btn-secondary"
          disabled={!ready}
          onClick={() => sendMessage("Submit my current purchase-order draft")}
        >
          Ask AI to Submit Draft
        </button>
      }
    >
      <div className="section">
        {statusMsg && <NoticeBanner tone={statusMsg.tone} message={statusMsg.text} />}
        <form className="form-grid" onSubmit={handleAddDraft}>
          <label className="field">
            <span>Supplier</span>
            <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              {(payload?.suppliers ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.leadTimeDays}d lead)
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Product SKU</span>
            <select
              value={selectedSku}
              onChange={(e) => {
                const sku = e.target.value;
                setSelectedSku(sku);
                const prod = payload?.products.find((p) => p.sku === sku);
                if (prod) setQuantity(prod.reorderQuantity);
              }}
            >
              {(payload?.products ?? []).map((p) => (
                <option key={p.sku} value={p.sku}>
                  {p.sku} — {p.name} (on hand: {p.onHand})
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Quantity</span>
            <input
              type="number"
              min={1}
              max={10000}
              value={quantity}
              onChange={(e) => setQuantity(Number(e.target.value))}
            />
          </label>
          <label className="field">
            <span>PO Notes</span>
            <input
              type="text"
              placeholder="Delivery instructions or reference…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
          <button type="submit" className="btn-primary" disabled={!ready || submitting}>
            {submitting ? "Saving…" : "Add Line to PO Draft"}
          </button>
        </form>
      </div>
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderFormApp />
  </StrictMode>,
);
