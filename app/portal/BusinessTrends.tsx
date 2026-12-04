"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { downloadCsv } from "./csvExport";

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
type Report = { as_of: string; coverage_start: string | null; periods: Period[] };

const number = new Intl.NumberFormat("en-GY", { maximumFractionDigits: 2 });
const fullMonth = new Intl.DateTimeFormat("en-GY", { month: "long", year: "numeric", timeZone: "UTC" });
const shortMonth = new Intl.DateTimeFormat("en-GY", { month: "short", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("en-GY", { day: "numeric", month: "short", timeZone: "UTC" });
const utcDate = (day: string) => new Date(day + "T00:00:00Z");
const currency = (value: number) => "GYD " + number.format(value);

const metrics = [
  { label: "Paid sales", key: "paid_sales", format: currency },
  { label: "Orders", key: "orders", format: (value: number) => number.format(value) },
  { label: "Average paid sale", key: "average_paid_sale", format: currency },
  { label: "Customers who returned within 30 days", key: "return_rate", format: (value: number) => number.format(value) + "%" },
  { label: "Typical turnaround (median)", key: "median_ready_hours", format: (value: number) => number.format(value) + " h" },
] as const;

function periodNote(period: Period, asOf: string) {
  if (!period.data_from) return "No recorded data";
  const notes = [];
  if (period.data_from > period.starts_on) notes.push("Records start " + shortDate.format(utcDate(period.data_from)));
  if (period.starts_on.slice(0, 7) === asOf.slice(0, 7)) notes.push("In progress through " + shortDate.format(utcDate(period.ends_on)));
  return notes.join(" · ");
}

function metricValue(period: Period, metric: typeof metrics[number]) {
  const value = period[metric.key];
  if (value === null) return "—";
  return metric.format(value);
}

function metricNote(period: Period, metric: typeof metrics[number]) {
  if (metric.key === "return_rate") {
    return period.eligible_count ? `${period.returned_count} of ${period.eligible_count} eligible customers` : "No customers with 30 days of follow-up";
  }
  if (metric.key === "median_ready_hours" && period.ready_count) return `${period.ready_count} orders with a ready time`;
  return "";
}

function exportMonths(report: Report) {
  const columns: (keyof Period)[] = [
    "starts_on", "ends_on", "data_from", "paid_sales", "orders", "paid_orders", "average_paid_sale",
    "eligible_count", "returned_count", "return_rate", "ready_count", "median_ready_hours",
  ];
  return downloadCsv(`Laundry-Loop-business-trends-${report.as_of}.csv`, [
    ["month", ...columns],
    ...report.periods.map((period) => [fullMonth.format(utcDate(period.starts_on)), ...columns.map((column) => period[column])]),
  ]);
}

export default function BusinessTrends({ supabase }: { supabase: SupabaseClient }) {
  const [selection, setSelection] = useState<string[] | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; report: Report | null; calendar: Report | null } | null>(null);
  const [exportError, setExportError] = useState(false);
  const requestKey = JSON.stringify([selection, attempt]);
  const current = result?.key === requestKey ? result : null;
  const report = current?.report;
  const calendar = result?.calendar;
  const chosen = selection ?? calendar?.periods.map((period) => period.starts_on) ?? [];
  const coverageStart = calendar?.coverage_start;
  const firstYear = Number(coverageStart?.slice(0, 4));
  const latestYear = Number(calendar?.as_of.slice(0, 4));
  const visibleYear = year ?? Number(chosen.at(-1)?.slice(0, 4) || latestYear);

  useEffect(() => {
    if (selection?.length === 0) return;
    const controller = new AbortController();
    void supabase.rpc("staff_business_trends_months", { p_months: selection }).abortSignal(controller.signal).then(({ data, error }) => {
      if (controller.signal.aborted) return;
      const report = error ? null : data as Report;
      setResult((previous) => ({ key: requestKey, report, calendar: report ?? previous?.calendar ?? null }));
    }, () => {
      if (!controller.signal.aborted) setResult((previous) => ({ key: requestKey, report: null, calendar: previous?.calendar ?? null }));
    });
    return () => controller.abort();
  }, [requestKey, selection, supabase]);

  function toggleMonth(value: string) {
    setYear(visibleYear);
    setSelection(chosen.includes(value) ? chosen.filter((month) => month !== value) : [...chosen, value].sort());
    setExportError(false);
  }

  const displayedPeriods = report?.periods ?? [];
  const single = displayedPeriods.length === 1 ? displayedPeriods[0] : null;

  return (
    <section className="business-trends" aria-labelledby="business-trends-title">
      <div className="panel trend-toolbar">
        <div><h2 id="business-trends-title">Business trends</h2><p className="muted">Choose one month to view it, or add months to compare side by side.</p></div>
        <button type="button" disabled={!displayedPeriods.length} onClick={() => { if (report) setExportError(!exportMonths(report)); }}>Export selected months</button>
      </div>
      {calendar && coverageStart && <div className="panel month-picker">
        <fieldset>
          <legend>Select months</legend>
          <label>Year <select value={visibleYear} onChange={(event) => setYear(Number(event.target.value))}>
            {Array.from({ length: latestYear - firstYear + 1 }, (_, index) => latestYear - index).map((item) =>
              <option key={item} value={item}>{item}</option>)}
          </select></label>
          <div className="month-picker-grid">
            {Array.from({ length: 12 }, (_, index) => `${visibleYear}-${String(index + 1).padStart(2, "0")}-01`).map((month) => {
              const available = month.slice(0, 7) >= coverageStart.slice(0, 7) && month.slice(0, 7) <= calendar.as_of.slice(0, 7);
              return <button type="button" className="secondary" key={month} disabled={!available} aria-pressed={chosen.includes(month)}
                aria-label={fullMonth.format(utcDate(month))} onClick={() => toggleMonth(month)}>{shortMonth.format(utcDate(month))}</button>;
            })}
          </div>
        </fieldset>
        {chosen.length > 0 && <div className="month-selection">
          <p className="muted">Selected {chosen.map((month) => fullMonth.format(utcDate(month))).join(", ")}</p>
          <button type="button" className="secondary" onClick={() => { setYear(visibleYear); setSelection([]); setExportError(false); }}>Clear selection</button>
        </div>}
      </div>}
      {exportError && <p className="notice" role="alert">Use Chrome or the updated POS app to save this CSV.</p>}
      {selection?.length === 0 && <p className="panel trend-toolbar" role="status">Select a month to see its figures.</p>}
      {selection?.length !== 0 && !current && <p className="panel trend-toolbar" role="status">Loading selected months…</p>}
      {current && !report && <div className="panel trend-toolbar"><p role="alert">Could not load the selected months.</p><button type="button" onClick={() => setAttempt((count) => count + 1)}>Retry</button></div>}
      {report && !report.coverage_start && <p className="panel trend-toolbar">No orders have been recorded yet.</p>}
      {single && report && <>
        <div className="month-report-heading">
          <h3>{fullMonth.format(utcDate(single.starts_on))}</h3>
          {periodNote(single, report.as_of) && <p className="muted">{periodNote(single, report.as_of)}</p>}
        </div>
        <div className="trend-grid">{metrics.map((metric) => <article key={metric.key} className="panel trend-card">
          <h3>{metric.label}</h3>
          <strong>{metricValue(single, metric)}</strong>
          {metricNote(single, metric) && <p className="muted">{metricNote(single, metric)}</p>}
        </article>)}</div>
      </>}
      {report && displayedPeriods.length > 1 && <div className="panel trend-detail">
        <div className="table-wrap"><table>
          <caption>Selected months side by side</caption>
          <thead><tr><th scope="col">Measure</th>{displayedPeriods.map((period) => <th scope="col" key={period.starts_on}>
            {fullMonth.format(utcDate(period.starts_on))}
            {periodNote(period, report.as_of) && <small>{periodNote(period, report.as_of)}</small>}
          </th>)}</tr></thead>
          <tbody>{metrics.map((metric) => <tr key={metric.key}>
            <th scope="row">{metric.label}</th>
            {displayedPeriods.map((period) => <td key={period.starts_on}>{metricValue(period, metric)}
              {metricNote(period, metric) && <small>{metricNote(period, metric)}</small>}
            </td>)}
          </tr>)}</tbody>
        </table></div>
      </div>}
      {displayedPeriods.length > 0 && <details className="panel trend-detail">
        <summary>How figures are calculated</summary>
        <ul>
          <li>Paid sales use the order date and current payment status. Cancelled and refunded orders are excluded.</li>
          <li>The return rate counts customers whose first recorded order was in that month and who had 30 days to order again.</li>
          <li>Turnaround measures the time from an order to its first Ready for Pick-Up status. The median is the middle result.</li>
        </ul>
      </details>}
    </section>
  );
}
