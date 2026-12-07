import React from "react";

export interface WidgetShellProps {
  title: string;
  subtitle?: string;
  orgId?: string;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  loading?: boolean;
  loadingText?: string;
  error?: string | null;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export function WidgetShell({
  title,
  subtitle,
  orgId,
  badge,
  actions,
  loading = false,
  loadingText = "Loading…",
  error = null,
  footer,
  children,
}: WidgetShellProps) {
  if (loading) {
    return <div className="loading">{loadingText}</div>;
  }
  if (error) {
    return (
      <div className="section">
        <div className="notice error" role="alert">
          {error}
        </div>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h1>{title}</h1>
          <div className="meta">
            {orgId ? `Company ${orgId}` : "Stockroom"}
            {subtitle ? ` · ${subtitle}` : ""}
          </div>
        </div>
        {(badge || actions) && (
          <div className="header-actions">
            {badge}
            {actions}
          </div>
        )}
      </div>
      {children}
      {footer && <div className="footer">{footer}</div>}
    </div>
  );
}

export interface KpiItem {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "default" | "good" | "warn" | "bad";
}

export function KpiCard({ label, value, hint, tone = "default" }: KpiItem) {
  return (
    <div className={`kpi-card ${tone === "default" ? "" : tone}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {hint && <div className="kpi-hint">{hint}</div>}
    </div>
  );
}

export function KpiGrid({ items, ariaLabel = "Key metrics" }: { items: KpiItem[]; ariaLabel?: string }) {
  return (
    <div className="kpi-grid" aria-label={ariaLabel}>
      {items.map((item) => (
        <KpiCard key={item.label} {...item} />
      ))}
    </div>
  );
}

export interface TableColumn<T> {
  key: string;
  header: string;
  align?: "left" | "right";
  render: (row: T) => React.ReactNode;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  ariaLabel,
  emptyMessage = "No matching records found.",
}: {
  columns: Array<TableColumn<T>>;
  rows: T[];
  rowKey: (row: T, index: number) => string;
  ariaLabel: string;
  emptyMessage?: string;
}) {
  if (rows.length === 0) {
    return <div className="empty">{emptyMessage}</div>;
  }

  return (
    <div className="table-wrap">
      <table aria-label={ariaLabel}>
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} className={col.align === "right" ? "num" : undefined}>
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={rowKey(row, idx)}>
              {columns.map((col) => (
                <td key={col.key} className={col.align === "right" ? "num" : undefined}>
                  {col.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface BarChartRow {
  label: string;
  value: number;
  formattedValue?: string;
}

export function BarChart({
  rows,
  ariaLabel,
  emptyMessage = "No matching rows found.",
}: {
  rows: BarChartRow[];
  ariaLabel: string;
  emptyMessage?: string;
}) {
  if (rows.length === 0) {
    return <div className="empty">{emptyMessage}</div>;
  }

  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="section" role="img" aria-label={ariaLabel}>
      {rows.map((row, idx) => {
        const width = Math.max(2, (row.value / max) * 100);
        return (
          <div className="bar-row" key={`${row.label}-${idx}`}>
            <div className="bar-name" title={row.label}>
              {row.label}
            </div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: `${width}%` }} />
            </div>
            <div className="bar-value">
              {row.formattedValue ?? row.value.toLocaleString()}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const normalized = String(status || "").toLowerCase().replace(/[^a-z0-9_]/g, "");
  return <span className={`badge ${normalized}`}>{String(status).replace(/_/g, " ")}</span>;
}

export function NoticeBanner({
  tone = "info",
  children,
}: {
  tone?: "info" | "warn" | "error" | "ok";
  children: React.ReactNode;
}) {
  return (
    <div className={`notice ${tone}`} role={tone === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}
