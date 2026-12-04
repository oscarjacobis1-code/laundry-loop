export type SalesRange = { start: string; end: string };

export function guyanaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Guyana", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

export function shiftDate(date: string, days: number) {
  const utc = new Date(date + "T00:00:00Z");
  utc.setUTCDate(utc.getUTCDate() + days);
  return utc.toISOString().slice(0, 10);
}

export function salesBounds(range: SalesRange) {
  return {
    start: range.start + "T00:00:00-04:00",
    end: shiftDate(range.end, 1) + "T00:00:00-04:00",
  };
}

export function transactionTime(order: { original_transaction_at?: string | null; created_at: string }) {
  return order.original_transaction_at || order.created_at;
}

export function inSalesRange(order: Parameters<typeof transactionTime>[0], range: SalesRange) {
  const bounds = salesBounds(range);
  const time = Date.parse(transactionTime(order));
  return time >= Date.parse(bounds.start) && time < Date.parse(bounds.end);
}
