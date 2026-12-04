"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readQueuedOfflineOrders, isLaundryLoopApp } from "./offline";
import { guyanaToday } from "./operations";

type Close = {
  revision: number;
  opening_cash: number;
  payouts: number;
  counted_cash: number;
  expected_cash: number;
  event_revision: string;
  closed_at: string;
  closed_by_name: string;
  notes: string;
};
type Report = {
  day: string;
  previous_day: string;
  in_progress: boolean;
  tracking_day: string;
  tracking_started_at: string;
  cash_in: number;
  cash_out: number;
  mmg_net: number;
  other_net: number;
  event_revision: string;
  sales_today: number;
  orders_today: number;
  sales_previous: number;
  orders_previous: number;
  close: Close | null;
};

const number = new Intl.NumberFormat("en-GY", { maximumFractionDigits: 2 });
const money = (value: number) => "GYD " + number.format(value);
const shownDate = (day: string) => new Intl.DateTimeFormat("en-GY", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(day + "T00:00:00Z"));
const shownTime = (stamp: string) => new Intl.DateTimeFormat("en-GY", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Guyana" }).format(new Date(stamp));

function DrawerForm({ report, supabase, refresh }: { report: Report; supabase: SupabaseClient; refresh: () => void }) {
  const close = report.close;
  const [opening, setOpening] = useState(close?.opening_cash.toString() ?? "");
  const [payouts, setPayouts] = useState(close?.payouts.toString() ?? "0");
  const [counted, setCounted] = useState(close?.counted_cash.toString() ?? "");
  const [notes, setNotes] = useState(close?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const expected = Math.round((Number(opening) + report.cash_in - report.cash_out - Number(payouts)) * 100) / 100;
  const variance = Math.round((Number(counted) - expected) * 100) / 100;
  const mismatch = !!close && close.event_revision !== report.event_revision;
  const pending = isLaundryLoopApp() && readQueuedOfflineOrders().length > 0;
  const inputs = [
    { label: "Opening cash (GYD)", value: opening, set: setOpening },
    { label: "Other cash payouts (GYD)", value: payouts, set: setPayouts },
    { label: "Cash counted (GYD)", value: counted, set: setCounted },
  ];

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isLaundryLoopApp() && readQueuedOfflineOrders().length > 0) {
      setError("Sync the tablet’s queued orders before closing.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const { error: failure } = await supabase.rpc("staff_save_daily_close", {
        p_day: report.day, p_opening: Number(opening), p_payouts: Number(payouts),
        p_counted: Number(counted), p_notes: notes, p_revision: close?.revision ?? 0,
        p_event_revision: report.event_revision,
      });
      if (failure) setError(failure.message || "Could not save the closeout.");
      else refresh();
    } catch {
      setError("Could not confirm the save. Refresh totals before trying again.");
    } finally {
      setSaving(false);
    }
  }

  return <form className="panel daily-close-panel" onSubmit={save}>
    <h3>Count the drawer</h3>
    <p className="muted">Sync any queued tablet orders first. Enter other payouts separately from refunds already recorded in the POS.</p>
    {close && <p className="notice" role="status">
      Saved by {close.closed_by_name} · {shownTime(close.closed_at)} · Expected {money(close.expected_cash)} · Counted {money(close.counted_cash)}.
      {mismatch && " Payments changed after this closeout. Review the totals and save a fresh count."}
    </p>}
    {pending && <p className="notice" role="status">This tablet has orders waiting to sync. Sync them and refresh before closing.</p>}
    <div className="daily-close-inputs">{inputs.map((field) => <label key={field.label}>
      {field.label}<input type="number" inputMode="decimal" min="0" max="999999999" step=".01" required
        value={field.value} onChange={(event) => field.set(event.target.value)} />
    </label>)}</div>
    <label>Closing note <input value={notes} maxLength={500} onChange={(event) => setNotes(event.target.value)} /></label>
    <div className="daily-close-results">
      <div><small>Expected cash</small><strong>{opening !== "" && payouts !== "" ? money(expected) : "—"}</strong></div>
      <div><small>Drawer difference</small><strong>{counted === "" || opening === "" || payouts === "" ? "—" : variance === 0 ? "Balanced" : `${money(Math.abs(variance))} ${variance < 0 ? "short" : "over"}`}</strong></div>
    </div>
    {error && <p className="notice" role="alert">{error}</p>}
    <button type="submit" disabled={saving || pending}>{saving ? "Saving…" : close ? "Save revised closeout" : "Save closeout"}</button>
  </form>;
}

export default function DailyClose({ supabase }: { supabase: SupabaseClient }) {
  const today = guyanaToday();
  const [day, setDay] = useState(today);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ day: string; attempt: number; report: Report | null } | null>(null);
  const current = result?.day === day && result.attempt === attempt ? result : null;
  const report = current?.report;
  const refresh = () => setAttempt((count) => count + 1);

  useEffect(() => {
    if (!day) return;
    const controller = new AbortController();
    void supabase.rpc("staff_daily_close_report", { p_day: day }).abortSignal(controller.signal).then(({ data, error }) => {
      if (!controller.signal.aborted) setResult({ day, attempt, report: error ? null : data as Report });
    }, () => {
      if (!controller.signal.aborted) setResult({ day, attempt, report: null });
    });
    return () => controller.abort();
  }, [day, attempt, supabase]);

  return <section className="business-trends" aria-labelledby="daily-close-title">
    <div className="panel trend-toolbar">
      <h2 id="daily-close-title">Daily close</h2>
      <label>Business date <input type="date" value={day} max={today} onChange={(event) => setDay(event.target.value)} /></label>
      <button type="button" className="secondary" disabled={!day} onClick={refresh}>Refresh totals</button>
    </div>
    {!day && <p className="panel trend-toolbar">Select a business date.</p>}
    {day && !current && <p className="panel trend-toolbar" role="status">Loading daily close…</p>}
    {current && !report && <p className="notice" role="alert">Could not load daily close. Check your connection and refresh totals.</p>}
    {report && <>
      <div className="panel daily-close-panel">
        <h3>Sales vs. the same weekday last week</h3>
        <p className="muted">Paid orders grouped by order date.{report.in_progress && " Both days are shown through the same time of day."}</p>
        <div className="table-wrap"><table>
          <thead><tr><th scope="col">Measure</th><th scope="col">{shownDate(report.day)}</th><th scope="col">{shownDate(report.previous_day)}</th></tr></thead>
          <tbody>
            <tr><th scope="row">Paid sales</th><td>{money(report.sales_today)}</td><td>{money(report.sales_previous)}</td></tr>
            <tr><th scope="row">Paid orders</th><td>{report.orders_today}</td><td>{report.orders_previous}</td></tr>
          </tbody>
        </table></div>
      </div>
      {report.day >= report.tracking_day && <div className="panel daily-close-panel">
        <h3>Payments recorded on {shownDate(report.day)}</h3>
        <div className="daily-close-results">
          <div><small>Cash in</small><strong>{money(report.cash_in)}</strong></div>
          <div><small>Cash refunds &amp; corrections</small><strong>{money(report.cash_out)}</strong></div>
          <div><small>MMG net</small><strong>{money(report.mmg_net)}</strong></div>
          {report.other_net !== 0 && <div><small>Other payments net</small><strong>{money(report.other_net)}</strong></div>}
        </div>
      </div>}
      {report.day > report.tracking_day
        ? <DrawerForm key={`${report.day}/${report.close?.revision ?? 0}`} report={report} supabase={supabase} refresh={refresh} />
        : <p className="notice">Payment tracking began {shownTime(report.tracking_started_at)}. Drawer closeout is available from the next full business day.</p>}
    </>}
  </section>;
}
