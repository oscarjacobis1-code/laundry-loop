"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { downloadCsv } from "./csvExport";
import { shiftDate } from "./operations";

type Grain = "completed_month" | "completed_week" | "two_months" | "three_months" | "month";
type Period = {
  starts_on: string;
  ends_on: string;
  data_from: string | null;
  orders: number | null;
  paid_orders: number | null;
  paid_sales: number | null;
  average_paid_sale: number | null;
  ready_count: number;
  median_ready_hours: number | null;
  eligible_count: number;
  returned_count: number;
  return_rate: number | null;
};
type Report = {
  as_of: string;
  coverage_start: string | null;
  periods: Period[];
  comparison: { current: Period; previous: Period };
};

const number = new Intl.NumberFormat("en-GY", { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat("en-GY", { day: "numeric", month: "short", timeZone: "UTC" });
const month = new Intl.DateTimeFormat("en-GY", { month: "short", year: "2-digit", timeZone: "UTC" });
const labelDate = (value: string) => date.format(new Date(value + "T00:00:00Z"));

const metrics = [
  { label: "Paid sales", key: "paid_sales", format: (n: number) => "GYD " + number.format(n), deltaUnit: "%" },
  { label: "Orders", key: "orders", format: (n: number) => number.format(n), deltaUnit: "%" },
  { label: "30-day return rate", key: "return_rate", format: (n: number) => number.format(n) + "%", deltaUnit: " pp" },
  { label: "Median turnaround", key: "median_ready_hours", format: (n: number) => number.format(n) + " h", deltaUnit: " h" },
] as const;

function changeLabel(current: Period | undefined, previous: Period | undefined, metric: typeof metrics[number]) {
  if (!current || !previous) return "Comparison unavailable";
  const value = current[metric.key];
  const before = previous[metric.key];
  if (value == null || before == null || previous.data_from !== previous.starts_on || current.data_from !== current.starts_on) return "Comparison unavailable";
  const previousValue = `Previous: ${metric.format(before)}`;
  if (metric.deltaUnit === "%" && before === 0) return value === 0 ? `No change · ${previousValue}` : previousValue;
  const change = metric.deltaUnit === "%" ? (value - before) / before * 100 : value - before;
  const rounded = Math.round(change * 10) / 10;
  if (rounded === 0) return `No change · ${previousValue}`;
  const direction = metric.key === "median_ready_hours" ? (rounded > 0 ? "slower" : "faster") : (rounded > 0 ? "higher" : "lower");
  const unit = metric.deltaUnit === " pp" ? " percentage points" : metric.deltaUnit;
  return `${number.format(Math.abs(rounded))}${unit} ${direction} · ${previousValue}`;
}

function downloadTrends(report: Report, grain: Grain, latestCohort?: Period, previousCohort?: Period) {
  const retentionComparison = { latest_mature_cohort: latestCohort, prior_mature_cohort: previousCohort };
  const name = `Laundry-Loop-business-trends-${grain.replaceAll("_", "-")}-${report.as_of}`;
  const columns: Array<keyof Period> = [
    "starts_on", "ends_on", "data_from", "orders", "paid_orders", "paid_sales", "average_paid_sale",
    "eligible_count", "returned_count", "return_rate", "ready_count", "median_ready_hours",
  ];
  const rows = [
    ["series", "grouping", "as_of_guyana", ...columns],
    ...report.periods.map((entry) => ["trend", grain, report.as_of, ...columns.map((column) => entry[column])]),
    ...Object.entries(report.comparison).map(([series, entry]) => [series, grain, report.as_of, ...columns.map((column) => entry[column])]),
    ...Object.entries(retentionComparison).flatMap(([series, entry]) => entry ? [[series, grain, report.as_of, ...columns.map((column) => entry[column])]] : []),
  ];
  return downloadCsv(name + ".csv", rows);
}

export default function BusinessTrends({ supabase }: { supabase: SupabaseClient }) {
  const [grain, setGrain] = useState<Grain>("completed_month");
  const grouped = grain === "two_months" || grain === "three_months";
  const weekly = grain === "completed_week";
  const periodLabel = weekly ? "week" : "month";
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ grain: Grain; attempt: number; report: Report | null } | null>(null);
  const [exportError, setExportError] = useState(false);
  const currentResult = result?.grain === grain && result.attempt === attempt ? result : null;
  const report = currentResult?.report;
  const matureCohorts = report?.periods.filter((period) => period.ends_on < shiftDate(report.as_of, -30)) ?? [];
  const latestCohort = matureCohorts.at(-1);
  const previousCohort = matureCohorts.at(-2);

  useEffect(() => {
    const controller = new AbortController();
    void supabase.rpc("staff_business_trends", { p_grain: grain }).abortSignal(controller.signal).then(({ data, error }) => {
      if (!controller.signal.aborted) setResult({ grain, attempt, report: error ? null : data as Report });
    }, () => {
      if (!controller.signal.aborted) setResult({ grain, attempt, report: null });
    });
    return () => controller.abort();
  }, [attempt, grain, supabase]);

  return (
    <section className="business-trends" aria-labelledby="business-trends-title">
      <div className="panel trend-toolbar">
        <div><h2 id="business-trends-title">Business trends</h2>{report?.coverage_start && <p className="muted">Order history starts {report.coverage_start} · Guyana time</p>}</div>
        <div className="trend-actions">
          <label>Trend view <select value={grain} onChange={(event) => { setGrain(event.target.value as Grain); setExportError(false); }}>
            <option value="completed_month">Month by month · last 3 completed months</option>
            <option value="two_months">Combined · last 2 completed months</option>
            <option value="three_months">Combined · last 3 completed months</option>
            <option value="completed_week">Week by week · last 12 completed weeks</option>
            <option value="month">This month so far</option>
          </select></label>
          <button type="button" disabled={!report} onClick={() => { if (report) setExportError(!downloadTrends(report, grain, latestCohort, previousCohort)); }}>Export trends</button>
        </div>
      </div>
      {exportError && <p className="notice" role="alert">Open the portal in Chrome or update the POS app to save this export.</p>}
      {!currentResult && <p className="panel trend-toolbar" role="status">Loading business trends…</p>}
      {currentResult && !report && <div className="panel trend-toolbar"><p role="alert">Could not load business trends.</p><button type="button" onClick={() => setAttempt((count) => count + 1)}>Retry</button></div>}
      {report && <>
        <p className="muted trend-comparison">
          <strong>{grain === "month" ? "Month to date" : grouped ? "Combined period" : `Last completed ${periodLabel}`}</strong> {labelDate(report.comparison.current.starts_on)}–{labelDate(report.comparison.current.ends_on)}.
          {report.comparison.previous.data_from === report.comparison.previous.starts_on
            ? <> <strong>Previous period</strong> {labelDate(report.comparison.previous.starts_on)}–{labelDate(report.comparison.previous.ends_on)}.</>
            : <> Earlier records don’t cover the full comparison period.</>}
          {grain === "month" && <> Today’s totals are in progress.</>}
        </p>
        <div className="trend-grid">
          {metrics.map((metric) => {
            const isRetention = metric.key === "return_rate";
            const current = isRetention && !grouped ? latestCohort : report.comparison.current;
            const previous = isRetention && !grouped ? previousCohort : report.comparison.previous;
            const latest = current?.[metric.key];
            const scale = Math.max(1, ...report.periods.map((entry) => entry[metric.key] ?? 0));
            return <article className="panel trend-card" key={metric.key}>
              <h3>{metric.label}</h3>
              <strong>{latest == null ? "—" : metric.format(latest)}</strong>
              <p className="muted">{grouped && previous?.data_from !== previous?.starts_on ? "Combined total for available records" : changeLabel(current, previous, metric)}</p>
              {isRetention && current && <p className="muted">{labelDate(current.starts_on)}–{labelDate(current.ends_on)} · {current.eligible_count} eligible</p>}
              {!grouped && <ul className="trend-chart" aria-label={metric.label + " by " + periodLabel}>
                {report.periods.map((entry) => {
                  const value = entry[metric.key];
                  const label = weekly ? labelDate(entry.starts_on) : month.format(new Date(entry.starts_on + "T00:00:00Z"));
                  return <li key={entry.starts_on} aria-label={`${label}: ${value == null ? "Unavailable" : metric.format(value)}`} title={`${label} · ${value == null ? "Unavailable" : metric.format(value)}`}>
                    <span className="trend-column" aria-hidden="true"><span style={{ height: value == null ? 0 : `max(2px, ${value / scale * 100}%)` }} /></span>
                    <small aria-hidden="true">{label}</small>
                  </li>;
                })}
              </ul>}
            </article>;
          })}
        </div>
        <details className="panel trend-detail">
          <summary>{grouped ? "View combined figures" : `View figures by ${periodLabel}`}</summary>
          <div className="table-wrap"><table>
            <thead><tr><th>Period</th><th>Paid sales</th><th>Orders</th><th>Average paid sale</th><th>30-day return rate</th><th>Median turnaround</th></tr></thead>
            <tbody>{report.periods.map((row) => <tr key={row.starts_on}>
              <th scope="row">{labelDate(row.starts_on)}–{labelDate(row.ends_on)}{row.data_from && row.data_from !== row.starts_on && <small>Data from {labelDate(row.data_from)}</small>}</th>
              <td>{row.paid_sales == null ? "—" : metrics[0].format(row.paid_sales)}</td>
              <td>{row.orders ?? "—"}</td>
              <td>{row.average_paid_sale == null ? "—" : metrics[0].format(row.average_paid_sale)}</td>
              <td>{row.return_rate == null ? "—" : metrics[2].format(row.return_rate)}{row.eligible_count > 0 && <small>{row.returned_count} of {row.eligible_count} eligible</small>}</td>
              <td>{row.median_ready_hours == null ? "—" : metrics[3].format(row.median_ready_hours)}{row.ready_count > 0 && <small>{row.ready_count} with a ready time</small>}</td>
            </tr>)}</tbody>
          </table></div>
        </details>
        <details className="panel trend-detail">
          <summary>How these figures are calculated</summary>
          <ul>
            <li>Paid sales use the order’s transaction date and current payment status. Cancelled and refunded orders are excluded.</li>
            <li>The return rate uses each customer’s first order in the available history. Customers have 30 full days to place a second order before they enter the calculation.</li>
            <li>Turnaround uses the recorded order time and first Ready for Pick-Up timestamp. Promised ready times are unavailable in the recorded orders, so on-time performance cannot be calculated.</li>
          </ul>
        </details>
      </>}
    </section>
  );
}
