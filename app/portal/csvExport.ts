import { isLaundryLoopApp } from "./offline";

export type CsvCell = string | number | boolean | null | undefined;

export function encodeCsv(rows: CsvCell[][]) {
  const escape = (cell: CsvCell) => {
    if (cell == null) return "";
    const value = typeof cell === "string" && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(cell) ? "'" + cell : String(cell);
    return '"' + value.replaceAll('"', '""') + '"';
  };
  return "\uFEFF" + rows.map((row) => row.map(escape).join(",")).join("\r\n") + "\r\n";
}

export function downloadCsv(filename: string, rows: CsvCell[][]) {
  const csv = encodeCsv(rows);
  const native = (window as Window & { LaundryLoopNative?: { saveCsvExport?: (name: string, content: string) => void } }).LaundryLoopNative;
  if (native?.saveCsvExport) {
    native.saveCsvExport(filename, csv);
    return true;
  }
  if (isLaundryLoopApp()) return false;
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
