"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import BusinessTrends from "./BusinessTrends";
import DailyClose from "./DailyClose";
import { downloadCsv, type CsvCell } from "./csvExport";
import { createPortalSupabase } from "./supabase";
import { forgetPortalSession } from "./supabase";
import { watchPrivilegedSession } from "./privilegedSession";
import {
  cacheOrders,
  cacheProfile,
  cacheServices,
  cacheStaffDirectory,
  isLaundryLoopApp,
  provisionOfflineCredential,
  queueOfflineAttendance,
  readCachedOrders,
  readCachedServices,
  readCachedStaffDirectory,
  readOrdersSnapshot,
  readQueuedOfflineOrders,
  readQueuedOfflineAttendance,
  removeQueuedOfflineAttendance,
  verifyOfflineCredential,
} from "./offline";
import { guyanaToday, shiftDate, salesBounds, inSalesRange, transactionTime, type SalesRange } from "./operations";
import "./portal.css";

type PortalKind = "admin" | "staff";
type Role = "staff" | "manager" | "admin";
type Profile = { user_id: string; display_name: string; role: Role; active?: boolean; email?: string; last_sign_in_at?: string | null };
type StaffDirectoryEntry = { user_id: string; display_name: string; role: "staff" | "manager" };
type Service = { id: string; name: string; category: string; rate: number; unit: string; active: boolean };
type Payment = { method?: string; status?: string; reference?: string; discount?: number };
type OrderItem = { service_id?: string; label: string; category?: string; rate: number; unit: string; qty: number; total: number };
type Order = {
  id: string; tracking_code: string; customer_name: string; customer_phone: string; items: OrderItem[];
  weight_summary: string; subtotal?: number; discount?: number; total: number; status: string; notes: string;
  order_type: string; scheduled_date?: string | null; scale_photo_path?: string | null; payment: Payment; created_at: string;
  entry_source?: string; original_transaction_at?: string | null; paper_reference?: string | null;
};
type Attendance = { id:string; staff_user_id:string; check_in_at:string; check_out_at:string|null };
type AccessSession = { id:string; staff_user_id:string; login_at:string; logout_at:string|null; last_activity_at:string };
type Inventory = {
  item_id: string; item_name: string; unit: string; on_hand: number; reorder_level: number;
  average_daily_usage_30: number; estimated_days_remaining: number | null; recommendation: string;
};
type Alert = { id: string; requester_email: string; created_at: string; resolved_at: string | null };
type PackageRecord = { record_id:string; order_id:string; plan_name:string; plan_kind:"standard"|"monthly"; tracking_code:string; customer_name:string; customer_phone:string; package_status:string; payment_status:string; payment_method:string; included_pounds:number; extra_pounds:number; credit_balance:number; starts_at:string|null; ends_at:string|null; created_at:string };
type SupportTicket = { id: string; created_by: string; category: string; description: string; order_code: string | null; screenshot_path: string | null; status: "open" | "in_progress" | "resolved"; created_at: string };
type View = "orders" | "pos" | "paper" | "inventory" | "operations" | "support" | "content" | "services" | "team" | "security";
type DiscountMode = "amount" | "percent";
type PosState = { name: string; phone: string; notes: string; paymentMethod: "Cash" | "MMG"; paymentStatus: string; paymentReference: string; discountMode: DiscountMode; discountValue: string };
type SiteContent = {
  id: boolean; business_name: string; tagline: string; hero_eyebrow: string; hero_title: string; hero_emphasis: string;
  hero_description: string; address: string; directions: string; maps_url: string; phone: string; mmg_number: string;
  mmg_name: string; estimate_disclaimer: string;
  loop_credit_options: Array<{ id: string; credits: number; pounds: number; price: number }>;
};

const statuses = ["Received", "Washing", "Drying", "Ready for Pick-Up", "Picked Up (Archived)", "Cancelled/Refunded"];
const canReadTabletSnapshot = (profile: Profile | null, portal: PortalKind) => portal === "staff" && profile?.role === "manager" && isLaundryLoopApp();
const isSale = (order: Order) => order.status !== "Cancelled/Refunded" && order.payment?.status?.toLowerCase() === "paid";
const paymentStatuses = ["Pay at Pickup", "Pending Confirmation", "Paid", "Refunded"];
const orderColumns = "id,tracking_code,customer_name,customer_phone,items,weight_summary,subtotal,discount,total,status,notes,order_type,scheduled_date,scale_photo_path,payment,created_at,entry_source,original_transaction_at,paper_reference";
const emptyPos: PosState = { name: "", phone: "", notes: "", paymentMethod: "Cash", paymentStatus: "Pay at Pickup", paymentReference: "", discountMode: "amount", discountValue: "" };
const money = (value: number | string | null | undefined) => `GYD ${Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const phoneDigits = (value: string) => {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 7) return `592${digits}`;
  if (digits.length === 8 && digits.startsWith("0")) return `592${digits.slice(1)}`;
  return digits;
};
const validPhone = (value: string) => /^\d{10,15}$/.test(phoneDigits(value));
const dateTime = (value: string) => new Date(value).toLocaleString("en-GY", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Guyana" });

type FunctionResult = {
  ok?: boolean;
  code?: string;
  error?: string;
  message?: string;
  session?: { access_token: string; refresh_token: string };
  user_id?: string;
  support_admin?: boolean;
  support_for_display_name?: string;
};

const codedMessage = (code: string, message: string) => `[${code}] ${message}`;

async function functionFailure(
  data: unknown,
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
) {
  let payload = (data && typeof data === "object" ? data : null) as FunctionResult | null;
  const maybeError = error as { message?: string; context?: Response } | null;
  if ((!payload?.code && !payload?.error) && maybeError?.context) {
    try {
      payload = await maybeError.context.clone().json() as FunctionResult;
    } catch {
      // Fall through to the connector error/fallback.
    }
  }
  return codedMessage(
    payload?.code || fallbackCode,
    payload?.error || payload?.message || maybeError?.message || fallbackMessage,
  );
}

export default function Portal({ portal, serviceSuspended = false }: { portal: PortalKind; serviceSuspended?: boolean }) {
  const supabase = useMemo(() => createPortalSupabase(portal), [portal]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [attendancePassword, setAttendancePassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [recoveryRequested, setRecoveryRequested] = useState(false);
  const [busy, setBusy] = useState(() => !(portal === "staff" && isLaundryLoopApp()));
  const [message, setMessage] = useState("");
  const [view, setView] = useState<View>("orders");
  const [operationsTab, setOperationsTab] = useState<"sales" | "trends" | "close">("sales");
  const [ticketForm, setTicketForm] = useState({ category: "Printing", description: "", orderCode: "" });
  const [ticketScreenshot, setTicketScreenshot] = useState<File | null>(null);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [ticketImageUrls, setTicketImageUrls] = useState<Record<string, string>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [orders, setOrders] = useState<Order[]>(() => portal === "staff" && isLaundryLoopApp() ? readCachedOrders() as unknown as Order[] : []);
  const [completedSearch, setCompletedSearch] = useState("");
  const [services, setServices] = useState<Service[]>(() => portal === "staff" && isLaundryLoopApp() ? readCachedServices() as Service[] : []);
  const [serviceForm, setServiceForm] = useState({ name: "", category: "", rate: "", unit: "lb", active: true });
  const [inventory, setInventory] = useState<Inventory[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [team, setTeam] = useState<Profile[]>([]);
  const [staffForm, setStaffForm] = useState({ displayName: "", email: "", role: "staff" as Role, password: "" });
  const [staffPasswordTarget, setStaffPasswordTarget] = useState<Profile | null>(null);
  const [staffPassword, setStaffPassword] = useState("");
  const [salesPreset, setSalesPreset] = useState("");
  const [customSalesRange, setCustomSalesRange] = useState<SalesRange | null>(null);
  const [salesReport, setSalesReport] = useState<{ key: string; rows: Order[]; returningPhones: string[]; cached: boolean } | null>(null);
  const [salesError, setSalesError] = useState("");
  const [salesRefresh, setSalesRefresh] = useState(0);
  const businessToday = guyanaToday();
  const period = profile?.role === "staff" ? "today" : salesPreset || "last30";
  const yesterday = shiftDate(businessToday, -1);
  const salesStart = period === "custom" ? customSalesRange?.start || "" : period === "last30" ? shiftDate(businessToday, -29) : period === "yesterday" ? yesterday : businessToday;
  const salesEnd = period === "custom" ? customSalesRange?.end || "" : period === "yesterday" ? yesterday : businessToday;
  const reportKey = salesStart + "/" + salesEnd;
  const report = salesReport?.key === reportKey ? salesReport : null;
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("Active");
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [pos, setPos] = useState(emptyPos);
  const [posItems, setPosItems] = useState<Array<{ service_id: string; qty: number }>>([{ service_id: "", qty: 1 }]);
  const [inventoryForm, setInventoryForm] = useState({ itemId: "", type: "restock", quantity: "", unitCost: "", note: "" });
  const [inventoryItemForm, setInventoryItemForm] = useState({ name: "", unit: "", reorderLevel: "", openingStock: "" });
  const [identity, setIdentity] = useState("");
  const [staffDirectory, setStaffDirectory] = useState<StaffDirectoryEntry[]>(() => portal === "staff" ? readCachedStaffDirectory() : []);
  const [attendanceMode, setAttendanceMode] = useState<"in"|"out">("in");
  const [attendance, setAttendance] = useState<Attendance[]>([]);
  const [accessSessions, setAccessSessions] = useState<AccessSession[]>([]);
  const [paper, setPaper] = useState({ originalAt:"", reference:"", name:"", phone:"", notes:"", paymentMethod:"Cash", paymentStatus:"Pay at Pickup" });
  const [paperItems, setPaperItems] = useState<Array<{service_id:string;qty:number}>>([{service_id:"",qty:1}]);
  const [orderAction, setOrderAction] = useState<{ order: Order; type: "cancel" | "refund" } | null>(null);
  const [orderActionReason, setOrderActionReason] = useState("");
  const [posMessage, setPosMessage] = useState("");
  const [printMode, setPrintMode] = useState<"receipt" | "tag">("receipt");
  const [siteContent, setSiteContent] = useState<SiteContent | null>(null);
  const [subscriptions, setSubscriptions] = useState<PackageRecord[]>([]);
  const [subscriptionFilter, setSubscriptionFilter] = useState("Pending");
  const [editOrder, setEditOrder] = useState<Order | null>(null);
  const [editItems, setEditItems] = useState<Array<{ service_id: string; qty: number }>>([]);
  const [editNotes, setEditNotes] = useState("");
  const [editStandardWeight, setEditStandardWeight] = useState("");

  const paidSales = report?.rows.filter(isSale) ?? [];
  const salesTotal = paidSales.reduce((total, order) => total + Number(order.total || 0), 0);
  const customerSales = new Map<string, number>();
  for (const order of paidSales) {
    const phone = phoneDigits(order.customer_phone || "");
    if (phone) customerSales.set(phone, (customerSales.get(phone) ?? 0) + 1);
  }
  const returning = new Set(report?.returningPhones);
  const repeatCustomers = [...customerSales].filter(([phone, count]) => count > 1 || returning.has(phone)).length;
  const searchText = completedSearch.trim().toLowerCase();
  const matchingTransactions = report?.rows.filter((order) => [order.customer_name, order.customer_phone, order.tracking_code].some((value) => value?.toLowerCase().includes(searchText))) ?? [];
  const tabletSnapshot = view === "operations" && canReadTabletSnapshot(profile, portal) ? readOrdersSnapshot() : { orders: [], savedAt: null };

  function exportOrders(label: "sales" | "tablet-backup", rows: Record<string, unknown>[]) {
    const table: CsvCell[][] = [[
      "Order code", "Transaction date", "Recorded at", "Customer", "Phone", "Services", "Weight",
      "Subtotal (GYD)", "Discount (GYD)", "Express", "Express fee (GYD)", "Total (GYD)", "Order status",
      "Payment method", "Payment status", "Payment reference", "Cash received (GYD)", "Change due (GYD)",
      "Order type", "Scheduled date", "Entry source", "Paper reference", "Notes", "Pending sync", "Tablet copy saved at",
    ]];
    const pending = label === "tablet-backup" ? readQueuedOfflineOrders() : [];
    const ordersByCode = new Map(rows.map((row) => [String(row.tracking_code), row]));
    const pendingCodes = new Set(pending.map((order) => order.trackingCode));
    for (const order of pending) ordersByCode.set(order.trackingCode, order.localOrder);
    const cell = (value: unknown): CsvCell =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
    for (const [code, row] of ordersByCode) {
      const payment = row.payment as Record<string, unknown> | null;
      const services = (Array.isArray(row.items) ? row.items : []).map((item) =>
        `${item.label ?? ""}${item.qty == null ? "" : ` × ${item.qty} ${item.unit ?? ""}`}`.trim(),
      ).join("; ");
      table.push([
        code, cell(row.original_transaction_at ?? row.created_at), cell(row.created_at), cell(row.customer_name),
        cell(row.customer_phone), services, cell(row.weight_summary), cell(row.subtotal), cell(row.discount),
        cell(row.express ?? payment?.express), cell(row.express_fee), cell(row.total), cell(row.status),
        cell(payment?.method), cell(payment?.status), cell(payment?.reference), cell(payment?.cash_received),
        cell(payment?.change_due), cell(row.order_type), cell(row.scheduled_date), cell(row.entry_source),
        cell(row.paper_reference), cell(row.notes),
        label === "tablet-backup" ? pendingCodes.has(code) : null,
        label === "tablet-backup" ? tabletSnapshot.savedAt : null,
      ]);
    }
    const period = label === "sales" ? `${salesStart}-to-${salesEnd}` : businessToday;
    if (!downloadCsv(`Laundry-Loop-${label}-${period}.csv`, table)) {
      setMessage("Use the updated POS app for tablet CSV exports. For sales reports, you can also use the portal in Chrome.");
    }
  }

  const isAdmin = profile?.role === "admin";
  const canManageServices = profile?.role === "manager" || isAdmin;

  const loadStaffDirectory = useCallback(async () => {
    if (!navigator.onLine) {
      const cached = readCachedStaffDirectory();
      if (cached.length) {
        setStaffDirectory(cached);
        setMessage("Offline mode: using the saved staff list.");
      } else {
        setMessage("Connect once so this tablet can save the authorized staff list.");
      }
      return;
    }
    const { data, error } = await supabase.functions.invoke("staff-login-directory", { body: { action: "list" } });
    if (error) {
      const cached = readCachedStaffDirectory();
      if (cached.length) {
        setStaffDirectory(cached);
        setMessage(navigator.onLine ? "Live staff list could not be loaded. Using the saved tablet list." : "Offline mode: using the saved staff list.");
      } else {
        setMessage("Staff list could not be loaded. Connect once so this tablet can save the authorized staff list.");
      }
      return;
    }
    const staff = ((data as { staff?: StaffDirectoryEntry[] } | null)?.staff) ?? [];
    setStaffDirectory(staff);
    cacheStaffDirectory(staff);
    if (identity && !staff.some((member) => member.user_id === identity)) {
      setIdentity("");
      setEmail("");
    }
  }, [identity, supabase]);

  const loadDashboard = useCallback(async () => {
    const [orderResult, serviceResult, inventoryResult, subscriptionResult] = await Promise.all([
      supabase.from("orders").select(orderColumns).order("created_at", { ascending: false }).limit(500),
      supabase.from("service_catalog").select("id,name,category,rate,unit,active").order("category").order("name"),
      supabase.rpc("staff_inventory_summary"),
      supabase.rpc("staff_package_summary"),
    ]);
    if (orderResult.error && !orderResult.data) setMessage(orderResult.error.message);
    const loadedOrders = (orderResult.data as Order[]) ?? [];
    const loadedServices = (serviceResult.data as Service[]) ?? [];
    if (orderResult.data) {
      setOrders(loadedOrders);
      if (portal === "staff") cacheOrders(loadedOrders as unknown as Record<string, unknown>[]);
    } else if (portal === "staff" && isLaundryLoopApp()) {
      setOrders(readCachedOrders() as unknown as Order[]);
    }
    if (serviceResult.data) {
      setServices(loadedServices);
      if (portal === "staff") cacheServices(loadedServices);
    } else if (portal === "staff" && isLaundryLoopApp()) {
      setServices(readCachedServices() as Service[]);
    }
    const firstActive = loadedServices.find((service) => service.active);
    const defaultPosService = loadedServices.find((service) => service.active && service.name.trim().toLowerCase() === "regular laundry") ?? firstActive;
    if (defaultPosService) {
      setPosItems((rows) => rows.map((row, index) => index === 0 && !row.service_id ? { ...row, service_id: defaultPosService.id } : row));
      setPaperItems((rows) => rows.map((row, index) => index === 0 && !row.service_id ? { ...row, service_id: defaultPosService.id } : row));
    }
    setInventory((inventoryResult.data as Inventory[]) ?? []);
    setSalesRefresh((count) => count + 1);
    setSubscriptions((subscriptionResult.data as PackageRecord[]) ?? []);
  }, [supabase]);

  useEffect(() => {
    if (!profile || view !== "operations" || (profile.role !== "staff" && operationsTab !== "sales") || !salesStart || !salesEnd || salesStart > salesEnd) return;

    const controller = new AbortController();
    const range = { start: salesStart, end: salesEnd };
    const bounds = salesBounds(range);
    const key = salesStart + "/" + salesEnd;

    async function loadSalesReport() {
      setSalesError("");
      try {
        if (!navigator.onLine) throw new Error("Offline");
        const rows: Order[] = [];
        for (let start = 0; ; start += 500) {
          const { data, error } = await supabase.from("orders").select(orderColumns)
            .or(`and(original_transaction_at.gte.${bounds.start},original_transaction_at.lt.${bounds.end}),and(original_transaction_at.is.null,created_at.gte.${bounds.start},created_at.lt.${bounds.end})`)
            .order("id").range(start, start + 499).abortSignal(controller.signal);
          if (error) throw error;
          rows.push(...(data as Order[]));
          if (data.length < 500) break;
        }
        const phones = profile?.role === "staff" ? [] : [...new Set(rows.filter(isSale).map((order) => order.customer_phone).filter(Boolean))];
        const returningPhones = new Set<string>();
        for (let index = 0; index < phones.length; index += 50) {
          for (let start = 0; ; start += 500) {
            const { data, error } = await supabase.from("orders").select("customer_phone")
              .in("customer_phone", phones.slice(index, index + 50))
              .neq("status", "Cancelled/Refunded").eq("payment->>status", "Paid")
              .or(`original_transaction_at.lt.${bounds.start},and(original_transaction_at.is.null,created_at.lt.${bounds.start})`)
              .order("id").range(start, start + 499).abortSignal(controller.signal);
            if (error) throw error;
            for (const order of data) returningPhones.add(phoneDigits(order.customer_phone));
            if (data.length < 500) break;
          }
        }
        if (!controller.signal.aborted) {
          rows.sort((left, right) => Date.parse(transactionTime(right)) - Date.parse(transactionTime(left)));
          setSalesReport({ key, rows, returningPhones: [...returningPhones], cached: false });
        }
      } catch {
        if (controller.signal.aborted) return;
        if (portal === "staff" && isLaundryLoopApp()) {
          const local = new Map(orders.map((order) => [order.tracking_code, order]));
          for (const item of readQueuedOfflineOrders()) local.set(item.trackingCode, item.localOrder as Order);
          setSalesReport({ key, rows: [...local.values()].filter((order) => inSalesRange(order, range)), returningPhones: [], cached: true });
        } else {
          setSalesReport(null);
          setSalesError("Could not load sales for this period. Refresh to try again.");
        }
      }
    }

    void loadSalesReport();
    const refreshSales = () => setSalesRefresh((count) => count + 1);
    window.addEventListener("online", refreshSales);
    window.addEventListener("offline", refreshSales);
    return () => {
      controller.abort();
      window.removeEventListener("online", refreshSales);
      window.removeEventListener("offline", refreshSales);
    };
  }, [operationsTab, orders, portal, profile, salesEnd, salesRefresh, salesStart, supabase, view]);

  useEffect(() => {
    if (!profile || view !== "operations" || (profile.role !== "staff" && operationsTab !== "sales") || !navigator.onLine) return;
    let refreshTimer: number | null = null;
    const channel = supabase
      .channel("laundry-loop-operations-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => {
        if (refreshTimer !== null) window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => void loadDashboard(), 250);
      })
      .subscribe();
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      void supabase.removeChannel(channel);
    };
  }, [loadDashboard, operationsTab, profile, supabase, view]);

  const loadTickets = useCallback(async () => {
    const { data, error } = await supabase.from("staff_support_tickets")
      .select("id,created_by,category,description,order_code,screenshot_path,status,created_at")
      .order("created_at", { ascending: false }).limit(100);
    if (error) setMessage(`Tickets could not be loaded: ${error.message}`);
    else setTickets((data as SupportTicket[]) ?? []);
  }, [supabase]);

  useEffect(() => {
    if (!profile || view !== "support" || !navigator.onLine) return;
    const timer = window.setTimeout(() => void loadTickets(), 0);
    return () => window.clearTimeout(timer);
  }, [profile, view, loadTickets]);

  async function attachScreenshot(ticketId: string, file: File): Promise<string | null> {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024 || file.size === 0) {
      return "Choose a PNG, JPEG or WebP image under 5 MB.";
    }
    if (!profile || !navigator.onLine) return "Connect to the internet before uploading a screenshot.";
    const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
    const path = `${profile.user_id}/${ticketId}/${crypto.randomUUID()}.${extension}`;
    const { error: uploadError } = await supabase.storage.from("staff-ticket-screenshots")
      .upload(path, file, { contentType: file.type, upsert: false });
    if (uploadError) return uploadError.message;
    const { error: saveError } = await supabase.from("staff_support_tickets")
      .update({ screenshot_path: path }).eq("id", ticketId);
    return saveError?.message ?? null;
  }

  async function openTicketScreenshot(ticket: SupportTicket) {
    if (!ticket.screenshot_path) return;
    const { data, error } = await supabase.storage.from("staff-ticket-screenshots")
      .createSignedUrl(ticket.screenshot_path, 60);
    if (error) setMessage(`Screenshot could not be opened: ${error.message}`);
    else setTicketImageUrls(current => ({ ...current, [ticket.id]: data.signedUrl }));
  }

  async function submitTicket(event: FormEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (!navigator.onLine) { setMessage("Connect to the internet before submitting a support ticket."); return; }
    setBusy(true); setMessage("");
    const { data, error } = await supabase.from("staff_support_tickets")
      .insert({ category: ticketForm.category, description: ticketForm.description.trim(), order_code: ticketForm.orderCode.trim().toUpperCase() || null })
      .select("id").single();
    if (error) setMessage(`Ticket was not submitted: ${error.message}`);
    else {
      setTicketForm({ category: "Printing", description: "", orderCode: "" });
      const attachmentError = ticketScreenshot ? await attachScreenshot(data.id, ticketScreenshot) : null;
      setTicketScreenshot(null);
      const fileInput = form.querySelector<HTMLInputElement>('input[type="file"]');
      if (fileInput) fileInput.value = "";
      setMessage(attachmentError
        ? `Ticket ${data.id.slice(0, 8).toUpperCase()} submitted, but the screenshot failed: ${attachmentError}. Add it from the ticket below.`
        : `Ticket ${data.id.slice(0, 8).toUpperCase()} submitted. The administrator can see it now.`);
      await loadTickets();
    }
    setBusy(false);
  }

  async function updateTicketStatus(id: string, status: SupportTicket["status"]) {
    const { error } = await supabase.from("staff_support_tickets").update({ status }).eq("id", id);
    if (error) setMessage(`Ticket could not be updated: ${error.message}`);
    else await loadTickets();
  }

  const loadAdmin = useCallback(async () => {
    const weekStart = new Date(); weekStart.setDate(weekStart.getDate()-7);
    const [alertResult, teamResult, attendanceResult, accessResult, contentResult] = await Promise.all([
      supabase.from("staff_security_alerts").select("id,requester_email,created_at,resolved_at").order("created_at", { ascending: false }).limit(100),
      supabase.functions.invoke("admin-staff-access", { body: { action: "list" } }),
      supabase.from("staff_attendance").select("id,staff_user_id,check_in_at,check_out_at").gte("check_in_at",weekStart.toISOString()).order("check_in_at",{ascending:false}),
      supabase.from("staff_access_sessions").select("id,staff_user_id,login_at,logout_at,last_activity_at").gte("login_at",weekStart.toISOString()).order("login_at",{ascending:false}),
      supabase.from("site_content").select("id,business_name,tagline,hero_eyebrow,hero_title,hero_emphasis,hero_description,address,directions,maps_url,phone,mmg_number,mmg_name,estimate_disclaimer,loop_credit_options").eq("id",true).single(),
    ]);
    setAlerts((alertResult.data as Alert[]) ?? []);
    if (teamResult.error) setMessage(`Staff accounts could not be loaded: ${teamResult.error.message}`);
    setTeam(((teamResult.data as { team?: Profile[] } | null)?.team) ?? []);
    setAttendance((attendanceResult.data as Attendance[]) ?? []);
    setAccessSessions((accessResult.data as AccessSession[]) ?? []);
    if (!contentResult.error) setSiteContent(contentResult.data as SiteContent);
  }, [supabase]);

  const validateRole = useCallback(async (userId: string) => {
    const { data, error } = await supabase.from("staff_profiles").select("user_id,display_name,role,active").eq("user_id", userId).eq("active", true).maybeSingle();
    if (error) {
      setMessage(codedMessage("LL-AUTH-008", "We could not verify this account right now. Check the connection and try again."));
      setProfile(null);
      return false;
    }
    if (!data) {
      await supabase.auth.signOut({ scope: "local" });
      setMessage(codedMessage("LL-AUTH-006", "This account is not authorized for Laundry Loop operations."));
      setProfile(null);
      return false;
    }

    let snapNestSupport = false;
    if (portal === "staff" && data.role === "admin") {
      const { data: authData } = await supabase.auth.getUser();
      snapNestSupport = authData.user?.email?.trim().toLowerCase() === "snapnestsolutions@gmail.com";
    }

    const allowed = portal === "admin"
      ? data.role === "admin"
      : data.role === "staff" || data.role === "manager" || snapNestSupport;

    if (!allowed) {
      await supabase.auth.signOut({ scope: "local" });
      setMessage(codedMessage(
        "LL-AUTH-009",
        portal === "admin" ? "Staff accounts must sign in at /staff." : "Administrator accounts must sign in at /admin unless using authorized SnapNest support access.",
      ));
      setProfile(null);
      return false;
    }

    setProfile(data as Profile);
    cacheProfile(portal, data as Profile);
    setMessage("");
    if (portal === "staff" && data.role !== "admin") {
      let sessionId=sessionStorage.getItem("ll-access-session");
      if(!sessionId){sessionId=crypto.randomUUID();sessionStorage.setItem("ll-access-session",sessionId);}
      const { error: accessError } = await supabase.rpc("staff_access_login",{p_session_id:sessionId});
      if (accessError) setMessage(codedMessage("LL-SES-001", "Signed in, but the access audit session could not be recorded."));
    }
    await loadDashboard();
    if (data.role === "admin") await loadAdmin();
    return true;
  }, [portal, loadAdmin, loadDashboard, supabase]);

  useEffect(() => {
    if (portal !== "staff") return;
    const timer = window.setTimeout(() => void loadStaffDirectory(), 0);
    return () => window.clearTimeout(timer);
  }, [loadStaffDirectory, portal]);

  useEffect(() => {
    if (portal !== "staff" || !isLaundryLoopApp() || !navigator.onLine) return;
    void supabase.from("service_catalog")
      .select("id,name,category,rate,unit,active")
      .eq("active", true)
      .order("category")
      .order("name")
      .then(({ data }) => {
        if (!data) return;
        const liveServices = data as Service[];
        cacheServices(liveServices);
        setServices(liveServices);
      });
  }, [portal, supabase]);

  useEffect(() => {
    const { data: listener } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setRecovery(true);
      if (event === "SIGNED_OUT") setProfile(null);
    });

    if (portal === "staff" && isLaundryLoopApp()) {
      // The counter app starts unblocked; do not perform cloud session validation here.
      // Staff authentication is explicit: online login when connected, saved verifier when offline.
      return () => listener.subscription.unsubscribe();
    }

    void supabase.auth.getSession().then(async ({ data }) => {
      if (data.session) await validateRole(data.session.user.id);
      setBusy(false);
    });
    return () => listener.subscription.unsubscribe();
  }, [portal, supabase, validateRole]);

  useEffect(()=>{
    if(!profile||portal!=="staff")return;
    const timer=window.setInterval(()=>{const id=sessionStorage.getItem("ll-access-session");if(id)void supabase.rpc("staff_access_heartbeat",{p_session_id:id});},300000);
    return()=>window.clearInterval(timer);
  },[profile,portal,supabase]);

  useEffect(() => {
    if (!profile || portal !== "staff" || !navigator.onLine) return;
    const syncAttendance = async () => {
      const queued = readQueuedOfflineAttendance().filter((item) => item.userId === profile.user_id);
      for (const item of queued) {
        const { error } = await supabase.rpc("staff_sync_attendance_event", {
          p_event_id: item.eventId,
          p_mode: item.mode,
          p_occurred_at: item.occurredAt,
        });
        if (!error) removeQueuedOfflineAttendance(item.eventId);
        else {
          setMessage(codedMessage("LL-OFF-004", `An offline attendance record could not sync: ${error.message}`));
          break;
        }
      }
    };
    void syncAttendance();
    const online = () => void syncAttendance();
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [profile, portal, supabase]);

  const endPrivilegedSession = useCallback(async (notice = "") => {
    const sessionId = sessionStorage.getItem("ll-access-session");
    sessionStorage.removeItem("ll-access-session");
    setPassword("");
    setAttendancePassword("");
    setNewPassword("");
    setEmail("");
    setSelectedOrder(null);
    setEditOrder(null);
    setOrderAction(null);
    setView("orders");
    setProfile(null);
    setMessage(notice);
    setBusy(true);
    if (sessionId && navigator.onLine) {
      void Promise.resolve(supabase.rpc("staff_access_logout", { p_session_id: sessionId })).catch(() => undefined);
    }
    try {
      if (!navigator.onLine) forgetPortalSession(portal);
      await supabase.auth.signOut({ scope: "local" });
    } catch {
      // Losing the network must not keep a privileged session open on the tablet.
    } finally {
      forgetPortalSession(portal);
      setBusy(false);
    }
  }, [portal, supabase]);

  useEffect(() => {
    if (!profile || profile.role === "staff") return;
    return watchPrivilegedSession(() => {
      void endPrivilegedSession("You were signed out after one minute away from the app.");
    });
  }, [endPrivilegedSession, profile]);

  useEffect(()=>{
    if(!profile)return;
    const idleMs=20*60*1000;
    let timer:number;
    const expire=async()=>{
      if (profile.role !== "staff") {
        await endPrivilegedSession("You were signed out after 20 minutes of inactivity.");
        return;
      }
      const sessionId=sessionStorage.getItem("ll-access-session");
      if(sessionId)await supabase.rpc("staff_access_logout",{p_session_id:sessionId});
      sessionStorage.removeItem("ll-access-session");
      await supabase.auth.signOut({scope:"local"});
      setPassword("");setAttendancePassword("");setEmail("");setProfile(null);setMessage("You were signed out after 20 minutes of inactivity.");
    };
    const reset=()=>{window.clearTimeout(timer);timer=window.setTimeout(()=>void expire(),idleMs);};
    ["pointerdown","keydown","touchstart","scroll"].forEach(event=>window.addEventListener(event,reset,{passive:true}));
    reset();
    return()=>{window.clearTimeout(timer);["pointerdown","keydown","touchstart","scroll"].forEach(event=>window.removeEventListener(event,reset));};
  },[endPrivilegedSession,profile,supabase]);

  const filteredOrders = useMemo(() => orders.filter((order) => {
    const q = search.toLowerCase().trim();
    const matchesSearch = !q || order.tracking_code.toLowerCase().includes(q) || order.customer_name.toLowerCase().includes(q) || order.customer_phone.includes(q);
    const matchesStatus = statusFilter === "All" || (statusFilter === "Active" ? !["Picked Up (Archived)", "Cancelled/Refunded"].includes(order.status) : order.status === statusFilter);
    return matchesSearch && matchesStatus;
  }), [orders, search, statusFilter]);

  const posSubtotal = useMemo(() => posItems.reduce((sum, row) => {
    const service = services.find((item) => item.id === row.service_id); return sum + (service ? Number(service.rate) * Number(row.qty || 0) : 0);
  }, 0), [posItems, services]);
  const posDiscount = useMemo(() => {
    if (profile?.role === "staff") return 0;
    const entered = Math.max(0, Number(pos.discountValue || 0));
    const calculated = pos.discountMode === "percent" ? posSubtotal * Math.min(entered, 100) / 100 : entered;
    return Math.min(posSubtotal, Math.round(calculated * 100) / 100);
  }, [pos.discountMode, pos.discountValue, posSubtotal, profile?.role]);
  const posTotal = Math.max(0, posSubtotal - posDiscount);

  function openOfflineStaffSession(member: StaffDirectoryEntry, notice: string) {
    setProfile({ ...member, active: true });
    setServices(readCachedServices() as Service[]);
    setOrders(readCachedOrders() as unknown as Order[]);
    setPassword("");
    setView("orders");
    setMessage(codedMessage("LL-OFF-002", notice));
  }

  async function signIn(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    if (portal === "staff") {
      if (!identity) {
        setMessage(codedMessage("LL-AUTH-000", "Choose your name first."));
        setBusy(false);
        return;
      }
      if (!navigator.onLine) {
        const validOffline = await verifyOfflineCredential(identity, password);
        const member = staffDirectory.find((item) => item.user_id === identity) ?? readCachedStaffDirectory().find((item) => item.user_id === identity);
        if (!validOffline || !member) {
          setMessage(codedMessage("LL-OFF-001", "Offline sign-in is not available for this account on this tablet yet. Connect to the internet and sign in once first."));
        } else {
          openOfflineStaffSession(member, "Signed in offline. Showing the last orders and services saved on this tablet. New offline orders will sync when internet returns.");
        }
        setBusy(false);
        return;
      }
      const enteredPassword = password;
      // Android/WebView can report navigator.onLine=true even when the internet is unreachable.
      // Give the live login only a short chance, then fall back to the provisioned local credential.
      const loginAttempt = supabase.functions.invoke("staff-login-directory", {
        body: {
          action: "login",
          user_id: identity,
          password,
        },
      });
      const timeout = new Promise<{ data: null; error: Error }>((resolve) =>
        window.setTimeout(() => resolve({ data: null, error: new Error("LL_NETWORK_TIMEOUT") }), 3500),
      );
      const { data, error } = await Promise.race([loginAttempt, timeout]);
      if ((error as Error | null)?.message === "LL_NETWORK_TIMEOUT") {
        const validOffline = await verifyOfflineCredential(identity, enteredPassword);
        const member = staffDirectory.find((item) => item.user_id === identity) ?? readCachedStaffDirectory().find((item) => item.user_id === identity);
        if (validOffline && member) {
          openOfflineStaffSession(member, "Internet is unavailable. Showing the last orders and services saved on this tablet.");
        } else {
          setMessage(codedMessage("LL-OFF-001", "Internet is unavailable and offline sign-in has not been set up for this account on this tablet yet."));
        }
        setBusy(false);
        return;
      }
      const payload = data as FunctionResult | null;
      const connectorError = error as { message?: string; context?: Response } | null;
      const networkFailure = Boolean(error && !connectorError?.context);
      if (networkFailure) {
        const validOffline = await verifyOfflineCredential(identity, enteredPassword);
        const member = staffDirectory.find((item) => item.user_id === identity) ?? readCachedStaffDirectory().find((item) => item.user_id === identity);
        if (validOffline && member) {
          openOfflineStaffSession(member, "Live sign-in could not reach the server. Showing the last orders and services saved on this tablet.");
        } else {
          setMessage(codedMessage("LL-OFF-001", "The server could not be reached and offline sign-in has not been set up for this account on this tablet yet."));
        }
        setBusy(false);
        return;
      }
      if (error || !payload?.session || !payload.user_id || payload.ok === false) {
        setMessage(await functionFailure(data, error, "LL-AUTH-500", "Sign-in could not be completed."));
      } else {
        const { error: sessionError } = await supabase.auth.setSession(payload.session);
        if (sessionError) {
          setMessage(codedMessage("LL-AUTH-004", "Sign-in succeeded, but the secure session could not be started."));
        } else {
          setPassword("");
          const valid = await validateRole(payload.user_id);
          if (valid && !payload.support_admin) await provisionOfflineCredential(payload.user_id, enteredPassword);
          if (valid && payload.support_admin) {
            setMessage(codedMessage("LL-SUP-001", `SnapNest support access opened for ${payload.support_for_display_name || "the selected staff account"}.`));
          }
        }
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error) {
        setMessage(codedMessage("LL-AUTH-010", "Email or password is incorrect."));
      } else if (data.user) {
        setPassword("");
        await validateRole(data.user.id);
      }
    }
    setBusy(false);
  }

  async function forgotPassword() {
    if (portal === "staff") {
      if (!identity) {
        setMessage(codedMessage("LL-REC-000", "Choose your name first, then select Forgot password."));
        return;
      }
      setBusy(true); setMessage("");
      const { data, error } = await supabase.functions.invoke("staff-login-directory", {
        body: { action: "recovery", user_id: identity, redirect_to: `${window.location.origin}/staff` },
      });
      if (error || (data as FunctionResult | null)?.ok === false) {
        setMessage(await functionFailure(data, error, "LL-REC-001", "The recovery email could not be sent right now."));
      } else {
        setRecoveryRequested(true);
        window.setTimeout(()=>setRecoveryRequested(false),60000);
        setMessage("If this account is authorized, a password reset email is on its way.");
      }
      setBusy(false);
      return;
    }
    if (!email.trim()) {
      setMessage(codedMessage("LL-REC-000", "Enter your email first, then select Forgot password."));
      return;
    }
    setBusy(true); setMessage("");
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: `${window.location.origin}/${portal}` });
    if (error) {
      setMessage(codedMessage(
        error.status === 429 ? "LL-REC-002" : "LL-REC-001",
        error.status === 429
          ? "A recovery email was requested too recently. Wait about 60 seconds, then use only the newest link."
          : "The recovery email could not be sent right now.",
      ));
    } else {
      setRecoveryRequested(true);
      window.setTimeout(()=>setRecoveryRequested(false),60000);
      setMessage("If this account is authorized, a password reset email is on its way. Use only the newest link; each link works once.");
    }
    setBusy(false);
  }

  async function attendanceAction(event:FormEvent){
    event.preventDefault(); setBusy(true); setMessage("");
    if (!identity) {
      setMessage(codedMessage("LL-ATT-000", "Choose your name first."));
      setBusy(false);
      return;
    }
    const member = staffDirectory.find((item) => item.user_id === identity) ?? readCachedStaffDirectory().find((item) => item.user_id === identity);
    if (!navigator.onLine) {
      const validOffline = await verifyOfflineCredential(identity, attendancePassword);
      if (!validOffline || !member) {
        setMessage(codedMessage("LL-OFF-003", "Offline attendance is not available for this account on this tablet yet. Connect and authenticate once first."));
      } else {
        const eventRecord = queueOfflineAttendance(identity, attendanceMode);
        setMessage(`${member.display_name} checked ${attendanceMode} offline at ${new Date(eventRecord.occurredAt).toLocaleTimeString()}. It will sync automatically after the account signs in online.`);
      }
      setAttendancePassword(""); setBusy(false);
      return;
    }
    const enteredAttendancePassword = attendancePassword;
    const { data, error } = await supabase.functions.invoke("staff-login-directory", {
      body: {
        action: "attendance",
        user_id: identity,
        password: attendancePassword,
        mode: attendanceMode,
      },
    });
    const payload = data as FunctionResult | null;
    if (error || payload?.ok === false) {
      setMessage(await functionFailure(data, error, "LL-ATT-500", "The attendance request could not be completed."));
    } else {
      await provisionOfflineCredential(identity, enteredAttendancePassword);
      setMessage(`${member?.display_name || "Staff"} checked ${attendanceMode} at ${new Date().toLocaleTimeString()}.`);
    }
    setAttendancePassword(""); setBusy(false);
  }

  async function signOut(){
    if (profile?.role !== "staff") {
      await endPrivilegedSession();
      return;
    }
    const sessionId=sessionStorage.getItem("ll-access-session");
    sessionStorage.removeItem("ll-access-session");
    setPassword(""); setAttendancePassword(""); setNewPassword(""); setEmail(""); setProfile(null);

    // Keep the regular staff sign-in flow available while finishing the access audit.
    if(sessionId && navigator.onLine) void supabase.rpc("staff_access_logout",{p_session_id:sessionId});
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (newPassword.length < 10) { setMessage("Use at least 10 characters for the new password."); return; }
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) setMessage(error.message); else { setRecovery(false); setNewPassword(""); setMessage("Password updated. You can continue securely."); }
  }

  async function patchOrder(order: Order, patch: { status?: string; paymentStatus?: string; discount?: number; notes?: string }) {
    setBusy(true); setMessage("");
    const { error } = await supabase.rpc("staff_update_order", {
      p_order_id: order.id, p_status: patch.status ?? null, p_payment_status: patch.paymentStatus ?? null,
      p_discount_gyd: patch.discount ?? null, p_notes: patch.notes ?? null,
    });
    if (error) setMessage(error.message); else await loadDashboard();
    setBusy(false);
  }

  function openEditOrder(order: Order) {
    setEditOrder(order);
    setEditNotes(order.notes || "");
    if (order.order_type === "Standard Package") {
      const explicitWeight = /^\d+(?:\.\d+)? lb$/i.test(order.weight_summary || "") ? Number((order.weight_summary || "").split(" ")[0]) : null;
      const overage = order.items?.find((item) => item.label === "Package overage");
      const inferred = explicitWeight ?? (overage ? 20 + Number(overage.qty || 0) : 20);
      setEditStandardWeight(String(inferred));
      setEditItems([]);
    } else {
      setEditStandardWeight("");
      setEditItems((order.items || [])
        .filter((item) => item.label !== "Package overage")
        .map((item) => ({
          service_id: item.service_id || services.find((service) => service.name === item.label)?.id || "",
          qty: Number(item.qty || 1),
        })));
    }
    setSelectedOrder(null);
  }

  async function saveEditedOrder(event: FormEvent) {
    event.preventDefault();
    if (!editOrder) return;
    setBusy(true); setMessage("");

    let payloadItems: Array<{ label: string; qty: number }> | null = null;
    let standardWeight: number | null = null;

    if (editOrder.order_type === "Standard Package") {
      standardWeight = Number(editStandardWeight);
      if (!Number.isFinite(standardWeight) || standardWeight <= 0 || standardWeight > 500) {
        setMessage("Enter a valid actual package weight.");
        setBusy(false);
        return;
      }
    } else if (editOrder.order_type !== "Monthly Package") {
      const rows = editItems
        .map((row) => ({ service: services.find((service) => service.id === row.service_id), qty: Number(row.qty) }))
        .filter((row) => row.service && row.qty > 0);
      if (!rows.length) {
        setMessage("Keep at least one service on the order.");
        setBusy(false);
        return;
      }
      payloadItems = rows.map((row) => ({ label: row.service!.name, qty: row.qty }));
    }

    const { data, error } = await supabase.rpc("staff_edit_order", {
      p_order_id: editOrder.id,
      p_items: payloadItems,
      p_notes: editNotes.trim(),
      p_standard_actual_weight: standardWeight,
    });

    if (error) {
      setMessage(`Order could not be edited: ${error.message}`);
    } else {
      const updated = data as Order;
      setEditOrder(null);
      setOrders((current) => current.map((order) => order.id === updated.id ? updated : order));
      setSelectedOrder(updated);
      setMessage(`Order ${updated.tracking_code} updated.`);
      await loadDashboard();
    }
    setBusy(false);
  }

  async function submitPos(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage(""); setPosMessage("");
    if (pos.name.trim().length < 2) { setPosMessage("Enter the customer's full name."); setBusy(false); return; }
    if (!validPhone(pos.phone)) { setPosMessage("Enter a valid 7-digit Guyana number or a full international number."); setBusy(false); return; }
    const items = posItems.map((row) => ({ service: services.find((item) => item.id === row.service_id), qty: Number(row.qty) })).filter((row) => row.service && row.qty > 0);
    if (!items.length) { setPosMessage("Choose at least one laundry service and enter a quantity."); setBusy(false); return; }
    if (pos.paymentMethod === "MMG" && !pos.paymentReference.trim()) { setPosMessage("Enter the MMG transaction reference so the payment can be verified."); setBusy(false); return; }
    const enteredDiscount = Number(pos.discountValue || 0);
    if (profile?.role !== "staff" && (!Number.isFinite(enteredDiscount) || enteredDiscount < 0 || (pos.discountMode === "percent" && enteredDiscount > 100) || posDiscount > posSubtotal)) {
      setPosMessage(pos.discountMode === "percent" ? "Enter a percentage from 0 to 100." : "The discount cannot exceed the subtotal."); setBusy(false); return;
    }
    const { data, error } = await supabase.rpc("staff_create_order", {
      p_name: pos.name.trim(), p_phone: phoneDigits(pos.phone),
      p_items: items.map((row) => ({ label: row.service!.name, qty: row.qty })), p_notes: pos.notes.trim(),
      p_payment: { method: pos.paymentMethod, status: pos.paymentStatus, reference: pos.paymentReference.trim() || null },
      p_discount_gyd: profile?.role === "staff" ? 0 : posDiscount,
    });
    if (error) setPosMessage(`The order was not saved: ${error.message}`);
    else {
      const firstActive = services.find((service) => service.active);
      const defaultPosService = services.find((service) => service.active && service.name.trim().toLowerCase() === "regular laundry") ?? firstActive;
      const saved = data as Order;
      setPos(emptyPos); setPosItems([{ service_id: defaultPosService?.id ?? "", qty: 1 }]);
      // The order is already committed by staff_create_order. Show the receipt immediately
      // and refresh the heavier dashboard queries in the background.
      setOrders(current => [saved, ...current.filter(order => order.id !== saved.id)]);
      setSelectedOrder(saved); setView("orders"); setMessage(`Order ${saved.tracking_code} created. Receipt is ready to print.`);
      void loadDashboard();
    }
    setBusy(false);
  }

  async function submitPaper(event:FormEvent){
    event.preventDefault();setBusy(true);setMessage("");
    if(!validPhone(paper.phone)){setMessage("Enter a valid 7-digit Guyana number or a full international number.");setBusy(false);return;}
    const items=paperItems.map(row=>({service:services.find(s=>s.id===row.service_id),qty:Number(row.qty)})).filter(row=>row.service&&row.qty>0);
    if(!items.length){setMessage("Add at least one laundry service.");setBusy(false);return;}
    const {data,error}=await supabase.rpc("staff_create_recovered_order",{p_name:paper.name.trim(),p_phone:phoneDigits(paper.phone),p_items:items.map(row=>({label:row.service!.name,qty:row.qty})),p_notes:paper.notes.trim(),p_payment:{method:paper.paymentMethod,status:paper.paymentStatus},p_original_transaction_at:new Date(paper.originalAt).toISOString(),p_paper_reference:paper.reference.trim()});
    if(error)setMessage(error.message);else{setPaper({originalAt:"",reference:"",name:"",phone:"",notes:"",paymentMethod:"Cash",paymentStatus:"Pay at Pickup"});setPaperItems([{service_id:services[0]?.id??"",qty:1}]);await loadDashboard();setSelectedOrder(data as Order);setView("orders");setMessage("Paper order entered. Original and entry times were both preserved.");}setBusy(false);
  }

  async function submitInventory(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    const { error } = await supabase.rpc("staff_record_inventory_movement", {
      p_inventory_item_id: inventoryForm.itemId, p_movement_type: inventoryForm.type,
      p_quantity: Number(inventoryForm.quantity), p_unit_cost: inventoryForm.unitCost ? Number(inventoryForm.unitCost) : null, p_note: inventoryForm.note,
    });
    if (error) setMessage(error.message); else { setInventoryForm({ itemId: "", type: "restock", quantity: "", unitCost: "", note: "" }); await loadDashboard(); setMessage("Inventory movement recorded."); }
    setBusy(false);
  }

  async function createInventoryItem(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    const reorderLevel = Number(inventoryItemForm.reorderLevel || 0);
    const openingStock = Number(inventoryItemForm.openingStock || 0);
    if (inventoryItemForm.name.trim().length < 2 || !inventoryItemForm.unit.trim()) { setMessage("Enter an item name and unit."); setBusy(false); return; }
    if (!Number.isFinite(reorderLevel) || reorderLevel < 0 || !Number.isFinite(openingStock) || openingStock < 0) { setMessage("Reorder level and opening stock cannot be negative."); setBusy(false); return; }
    const { data, error } = await supabase.rpc("staff_create_inventory_item", {
      p_name: inventoryItemForm.name.trim(), p_unit: inventoryItemForm.unit.trim(), p_reorder_level: reorderLevel, p_opening_stock: openingStock,
    });
    if (error) setMessage(`Inventory item was not added: ${error.message}`);
    else { setInventoryItemForm({ name: "", unit: "", reorderLevel: "", openingStock: "" }); await loadDashboard(); setMessage(`${String((data as {item?:{name?:string}})?.item?.name || "New inventory item")} added successfully.`); }
    setBusy(false);
  }

  async function openPhoto(order: Order) {
    if (!order.scale_photo_path) return;
    const { data, error } = await supabase.storage.from("scale-photos").createSignedUrl(order.scale_photo_path, 300);
    if (error) setMessage(error.message); else setPhotoUrl(data.signedUrl);
  }

  async function resolveAlert(id: string) { const { error } = await supabase.rpc("resolve_staff_security_alert", { p_alert_id: id }); if (error) setMessage(error.message); else await loadAdmin(); }
  async function createService(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setMessage("");
    const name = serviceForm.name.trim();
    const category = serviceForm.category.trim();
    const unit = serviceForm.unit.trim();
    const rate = Number(serviceForm.rate);
    if (name.length < 2 || category.length < 2 || !unit) {
      setMessage("Enter a service name, category and pricing unit."); setBusy(false); return;
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      setMessage("Enter a service rate greater than zero."); setBusy(false); return;
    }
    const { error } = await supabase.from("service_catalog").insert({ name, category, rate, unit, active: serviceForm.active });
    if (error) setMessage(`Service was not added: ${error.message}`);
    else {
      setServiceForm({ name: "", category, rate: "", unit, active: true });
      await loadDashboard();
      setMessage(`${name} was added to Services & pricing.`);
    }
    setBusy(false);
  }

  async function updateService(service: Service) {
    const name = service.name.trim();
    const category = service.category.trim();
    const unit = service.unit.trim();
    const rate = Number(service.rate);
    if (name.length < 2 || category.length < 2 || !unit || !Number.isFinite(rate) || rate <= 0) {
      setMessage("Each service needs a name, category, unit and rate greater than zero."); return;
    }
    setBusy(true); setMessage("");
    const { error } = await supabase.from("service_catalog").update({ name, category, rate, unit, active: service.active }).eq("id", service.id);
    if (error) setMessage(`Service was not updated: ${error.message}`);
    else { await loadDashboard(); setMessage(`${name} was updated.`); }
    setBusy(false);
  }
  async function edgeFunctionErrorMessage(error: unknown, fallback: string) {
    return functionFailure(null, error, "LL-SYS-500", fallback);
  }

  async function createStaff(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setMessage("");
    const { error } = await supabase.functions.invoke("admin-staff-access", {
      body: {
        action: "create",
        display_name: staffForm.displayName.trim(),
        email: staffForm.email.trim(),
        role: staffForm.role,
        password: staffForm.password,
      },
    });
    if (error) setMessage(`Staff account was not created: ${await edgeFunctionErrorMessage(error, "Please check the email and try again.")}`);
    else {
      setStaffForm({ displayName: "", email: "", role: "staff", password: "" });
      await loadAdmin();
      setMessage("Staff login created and activated.");
    }
    setBusy(false);
  }

  async function updateTeam(member: Profile) {
    setBusy(true); setMessage("");
    const { error } = await supabase.functions.invoke("admin-staff-access", {
      body: {
        action: "update",
        user_id: member.user_id,
        display_name: member.display_name,
        role: member.role,
        active: member.active !== false,
      },
    });
    if (error) setMessage(error.message);
    else { await loadAdmin(); setMessage("Team access updated."); }
    setBusy(false);
  }

  async function setTeamPassword(event: FormEvent) {
    event.preventDefault();
    if (!staffPasswordTarget) return;
    setBusy(true); setMessage("");
    const { error } = await supabase.functions.invoke("admin-staff-access", {
      body: { action: "set_password", user_id: staffPasswordTarget.user_id, password: staffPassword },
    });
    if (error) setMessage(error.message);
    else {
      setMessage(`Password updated for ${staffPasswordTarget.display_name}.`);
      setStaffPasswordTarget(null);
      setStaffPassword("");
    }
    setBusy(false);
  }

  async function updateSiteContent(event: FormEvent) {
    event.preventDefault();
    if (!siteContent?.id || !profile) return;
    setBusy(true); setMessage("");
    const values: Partial<SiteContent> = { ...siteContent };
    delete values.id;
    delete values.loop_credit_options;
    const [{ error }, { error: creditError }] = await Promise.all([
      supabase.from("site_content").update({ ...values, updated_by: profile.user_id }).eq("id", true),
      supabase.rpc("admin_update_loop_credit_options", { p_options: siteContent.loop_credit_options }),
    ]);
    if (error || creditError) setMessage(`Website content was not saved: ${(error || creditError)?.message}`);
    else { await loadAdmin(); setMessage("Website content published. Refresh the public homepage to see it."); }
    setBusy(false);
  }

  function whatsapp(order: Order) {
    const phone = phoneDigits(order.customer_phone);
    const isSubscription = order.order_type === "Monthly Package";
    const copy = isSubscription && order.payment?.status === "Paid"
      ? `Welcome to The Laundry Loop, ${order.customer_name}! Your monthly subscription is now active. You can log in to see your weekly pounds and remaining subscription days. Thank you for choosing The Laundry Loop.`
      : isSubscription
        ? `Thank you for choosing The Laundry Loop. Your subscription request ${order.tracking_code} is being processed. We will message you as soon as payment is verified and your subscription is active.`
        : `Laundry Loop update: order ${order.tracking_code} is ${order.status}. Total ${money(order.total)}. Thank you.`;
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(copy)}`, "_blank", "noopener,noreferrer");
  }

  function whatsappSubscription(item: PackageRecord) {
    const active = item.package_status === "Active" || item.package_status === "Purchased";
    const copy = item.plan_kind === "standard"
      ? active
        ? `Your Laundry Loop Standard Package ${item.tracking_code} is confirmed. It includes 20 lbs, with additional weight charged at GYD 200/lb.`
        : `Thank you for choosing The Laundry Loop. Your Standard Package request ${item.tracking_code} is being processed and will be confirmed after payment verification.`
      : active
        ? `Welcome to The Laundry Loop, ${item.customer_name}! Your monthly subscription is active. You have ${Number(item.included_pounds) + Number(item.extra_pounds)} lbs available each week. Thank you for choosing The Laundry Loop.`
        : `Thank you for choosing The Laundry Loop. Your subscription request ${item.tracking_code} is being processed. We will message you as soon as payment is verified and your subscription is active.`;
    window.open(`https://wa.me/${phoneDigits(item.customer_phone)}?text=${encodeURIComponent(copy)}`, "_blank", "noopener,noreferrer");
  }

  function printOrder(mode: "receipt" | "tag") {
    setPrintMode(mode);
    window.setTimeout(() => window.print(), 0);
  }

  async function confirmOrderAction(event: FormEvent) {
    event.preventDefault();
    if (!orderAction || !orderActionReason.trim()) return;
    const actionLabel = orderAction.type === "refund" ? "Refunded" : "Cancelled";
    const auditNote = `${orderAction.order.notes ? `${orderAction.order.notes}\n\n` : ""}${actionLabel} by ${profile?.display_name || "authorized user"} on ${new Date().toLocaleString()}. Reason: ${orderActionReason.trim()}`;
    await patchOrder(orderAction.order, {
      status: "Cancelled/Refunded",
      paymentStatus: orderAction.type === "refund" ? "Refunded" : undefined,
      notes: auditNote,
    });
    setOrderAction(null); setOrderActionReason("");
  }
  function showView(next: View) { setView(next); setMenuOpen(false); setMessage(""); }

  if (busy && !profile) return <main className="portal-shell">
<section className="login-card">
<p>Loading secure portal…</p>
</section>
</main>;
  if (recovery) return <main className="portal-shell">
<section className="login-card">
<p className="eyebrow">Secure account recovery</p>
<h1>Choose a new password</h1>
<form onSubmit={savePassword}>
<label>New password<input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={10} required />
</label>
<button type="submit">Update password</button>
</form>{message && <p className="notice">{message}</p>}</section>
</main>;
  if (!profile && portal === "staff") return <main className="portal-shell staff-entry">
<div className="logo-watermark" aria-hidden="true"/>
<section className="staff-welcome">
<p className="eyebrow">Secure staff portal</p><h1>Welcome to The Laundry Loop</h1><p className="muted">Who are you?</p>
<div className="identity-grid">
{staffDirectory.map((member) => <button type="button" key={member.user_id} className={identity===member.user_id?"identity active":"identity"} onClick={()=>{setIdentity(member.user_id);setEmail("");setMessage("");}}>
<strong>{member.display_name}</strong><small>{member.role === "manager" ? "Supervisor" : "Staff"}</small>
</button>)}
{!staffDirectory.length && <p className="muted">No active staff or supervisors are available.</p>}
</div>
<div className="staff-entry-grid">
<section className="login-card compact"><p className="eyebrow">Attendance</p><h2>Check in or out</h2><p className="muted">Use your own password so the correct work time is recorded.</p>
<div className="segmented"><button type="button" className={attendanceMode==="in"?"active":""} onClick={()=>setAttendanceMode("in")}>Check in</button><button type="button" className={attendanceMode==="out"?"active":""} onClick={()=>setAttendanceMode("out")}>Check out</button></div>
<form onSubmit={attendanceAction}><label>Password<input type="password" autoComplete="current-password" value={attendancePassword} onChange={e=>setAttendancePassword(e.target.value)} disabled={!identity} required/></label><button disabled={busy||!identity}>Confirm {attendanceMode}</button></form></section>
<section className="login-card compact"><p className="eyebrow">System access</p><h2>{identity?`Welcome, ${staffDirectory.find((member) => member.user_id === identity)?.display_name || "Staff"}`:"Choose your name"}</h2><p className="muted">Sign in to take and manage orders.</p>
<form onSubmit={signIn}><label>Password<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} disabled={!identity} required/></label><button disabled={busy||!identity}>Sign in</button></form>
<button className="text-button" type="button" onClick={forgotPassword} disabled={busy || recoveryRequested || !identity}>{recoveryRequested?"Try again in 60 seconds":"Forgot password?"}</button></section>
</div>{message&&<p className="notice" role="status">{message}</p>}<Link className="admin-route-note" href="/admin">Administrator sign in</Link>
</section></main>;
  if (!profile) return <main className="portal-shell staff-entry admin-entry">
<div className="logo-watermark" aria-hidden="true"/>
<section className="staff-welcome admin-welcome">
<h1>Welcome to The Laundry Loop</h1>
<section className="login-card compact admin-login" data-portal={portal}>
<Link className="brand" href="/index.html">The Laundry Loop</Link>
<p className="eyebrow">{portal === "admin" ? "Administrator access" : "Staff access"}</p>
<h1>{portal === "admin" ? "Admin sign in" : "Staff sign in"}</h1>
<p className="muted">Authorized {portal === "admin" ? "administrators" : "team members"} only.</p>
<form onSubmit={signIn}>
<label><span className="field-label">Email address</span><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@business.com" required />
</label>
<label><span className="field-label">Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" required />
</label>
<button type="submit" disabled={busy}>Sign in</button>
</form>
<button className="text-button" type="button" onClick={forgotPassword} disabled={busy || recoveryRequested}>{recoveryRequested ? "Try again in 60 seconds" : "Forgot password?"}</button>{message && <p className="notice" role="status">{message}</p>}</section>
</section></main>;

  const navigation: Array<[View, string, string]> = [
    ["orders", "Orders", String(filteredOrders.length)], ["pos", "New POS order", "+"], ["paper", "Enter paper order", ""], ["inventory", "Inventory", ""], ["operations", "Operations", ""], ["support", "Report an issue", ""],
    ...(canManageServices ? [["services", "Services & pricing", ""]] as Array<[View, string, string]> : []),
    ...(isAdmin ? [["content", "Website content", ""], ["team", "Staff", ""], ["security", "Recovery alerts", String(alerts.filter((a) => !a.resolved_at).length)]] as Array<[View, string, string]> : []),
  ];

  return <main className={`ops-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${menuOpen ? "menu-open" : ""}`}>
    {menuOpen && <button className="sidebar-scrim" type="button" aria-label="Close navigation menu" onClick={() => setMenuOpen(false)}/>}
    <aside className={`ops-sidebar ${menuOpen ? "open" : ""}`} aria-label="Dashboard navigation">
      <button type="button" className="sidebar-toggle" onClick={() => window.matchMedia("(max-width: 980px)").matches ? setMenuOpen(false) : setSidebarCollapsed((collapsed) => !collapsed)} aria-label={menuOpen ? "Close dashboard sidebar" : sidebarCollapsed ? "Expand dashboard sidebar" : "Collapse dashboard sidebar"} aria-expanded={menuOpen || !sidebarCollapsed}>
        <span aria-hidden="true">{sidebarCollapsed ? "›" : "‹"}</span>
      </button>
      <div className="ops-brand">
<span>LL</span>
<div>
<strong>Laundry Loop</strong>
<small>{isAdmin ? "Administrator" : "Staff workspace"}</small>
</div>
</div>
      <nav>{navigation.map(([key, label, count]) => <button key={key} title={sidebarCollapsed ? label : undefined} aria-label={label} className={view === key ? "active" : ""} onClick={() => showView(key)}>
<span className="nav-label">{label}</span><span className="nav-short" aria-hidden="true">{label === "New POS order" ? "+" : label.charAt(0)}</span>{count && <b>{count}</b>}</button>)}</nav>
      <div className="sidebar-user">
<strong>{profile.display_name}</strong>
<small>{profile.role}</small>
<button title={sidebarCollapsed ? "Sign out" : undefined} aria-label="Sign out" onClick={() => void signOut()}><span className="signout-label">Sign out</span><span className="signout-short" aria-hidden="true">↪</span></button>
</div>
    </aside>
    <section className="ops-main">
      {portal === "admin" && isAdmin && serviceSuspended && (
        <div role="status" className="notice" style={{ margin: "14px 16px", padding: "16px 18px", border: "1px solid #ebca8d", borderRadius: 10, background: "#fff8e9", color: "#4c3518", lineHeight: 1.55 }}>
          <strong>Service temporarily suspended.</strong>{" "}
          The outstanding GYD $61,000 monthly payment covers product development costs and hosting services, including the website and POS. Please contact SnapNest Solutions to arrange restoration.
        </div>
      )}
      <header className="ops-topbar">
<button className="menu-button" onClick={() => { setSidebarCollapsed(false); setMenuOpen(!menuOpen); }} aria-label={menuOpen ? "Close dashboard menu" : "Open dashboard menu"}>☰</button>
<div>
<p className="eyebrow">Laundry operations</p>
<h1>{navigation.find(([key]) => key === view)?.[1]}</h1>
</div>
<div className="top-actions">
<span className="live-dot">Live</span>
<button className="secondary" onClick={() => { void loadDashboard(); if (isAdmin) void loadAdmin(); }}>Refresh</button>
<button className="secondary topbar-signout" onClick={() => void signOut()}>Sign out</button>
</div>
</header>
      {message && <p className="notice" role="status">{message}</p>}

      {view === "support" && <section className="support-layout">
        <form className="panel pos-form" onSubmit={submitTicket}>
          <div className="section-heading"><div><p className="eyebrow">Staff support</p><h2>Report an issue</h2></div><button type="button" className="secondary" data-open-printer-settings>Printer settings</button></div>
          <p className="muted">Tell us what went wrong. A ticket needs internet to submit; for an urgent outage, call your manager.</p>
          <div className="form-grid">
            <label>Issue type<select value={ticketForm.category} onChange={event => setTicketForm({ ...ticketForm, category: event.target.value })}>
              <option>Login</option><option>Orders</option><option>Payments</option><option>Printing</option><option>Other</option>
            </select></label>
            <label>Order code (optional)<input value={ticketForm.orderCode} maxLength={20} pattern="[A-Za-z0-9-]{6,20}" onChange={event => setTicketForm({ ...ticketForm, orderCode: event.target.value })} placeholder="e.g. A26AF423"/></label>
            <label className="wide-field">What happened?<textarea value={ticketForm.description} onChange={event => setTicketForm({ ...ticketForm, description: event.target.value })} minLength={10} maxLength={2000} rows={5} required placeholder="What were you doing, and what error appeared?"/></label>
            <div className="wide-field ticket-upload">
              <span>Screenshot (optional)</span>
              <label className="ticket-file-button">
                <input type="file" accept="image/*" onChange={event => setTicketScreenshot(event.target.files?.[0] ?? null)}/>
                <span>{ticketScreenshot ? "Change screenshot" : "Choose screenshot"}</span>
              </label>
              <small>{ticketScreenshot ? ticketScreenshot.name : "No screenshot selected"}</small>
            </div>
          </div>
          <button className="primary-wide" type="submit" disabled={busy}>Submit ticket</button>
          <p className="muted">PNG, JPEG or WebP, up to 5 MB. Only the reporting staff member and administrators can open the attachment.</p>
        </form>
        <div className="panel"><div className="section-heading"><div><p className="eyebrow">{isAdmin ? "All staff reports" : "Your reports"}</p><h2>Tickets</h2></div></div>
          {tickets.length === 0 && <p className="muted">No tickets yet.</p>}
          <div className="support-list">{tickets.map(ticket => <article className="support-ticket" key={ticket.id}>
            <div><strong>{ticket.category} · {ticket.id.slice(0, 8).toUpperCase()}</strong><small>{dateTime(ticket.created_at)}{ticket.order_code ? ` · Order ${ticket.order_code}` : ""}</small></div>
            <p>{ticket.description}</p>
            {ticket.screenshot_path && <div className="support-attachment"><button type="button" className="secondary" onClick={() => void openTicketScreenshot(ticket)}>View screenshot</button>{ticketImageUrls[ticket.id] && <a href={ticketImageUrls[ticket.id]} target="_blank" rel="noopener noreferrer">Open image</a>}</div>}
            {!ticket.screenshot_path && ticket.created_by === profile.user_id && <label>Add screenshot<input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={async event => {
              const file = event.target.files?.[0]; if (!file) return;
              setBusy(true);
              const error = await attachScreenshot(ticket.id, file);
              setMessage(error ? `Screenshot failed: ${error}` : "Screenshot attached to the ticket.");
              if (!error) await loadTickets();
              setBusy(false);
            }}/></label>}
            {isAdmin ? <label>Status<select value={ticket.status} onChange={event => void updateTicketStatus(ticket.id, event.target.value as SupportTicket["status"])}><option value="open">Open</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option></select></label> : <span className="badge">{ticket.status.replace("_", " ")}</span>}
          </article>)}</div>
        </div>
      </section>}

      {view === "orders" && <section>
        <div className="toolbar">
<input aria-label="Search orders" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code, customer or phone…"/>
<select aria-label="Filter orders" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
<option>Active</option>
<option>All</option>{statuses.map((status) => <option key={status}>{status}</option>)}</select>
<button onClick={() => showView("pos")}>+ New order</button>
</div>
        <div className="queue-summary">
<article>
<small>Active queue</small>
<strong>{orders.filter((o) => !["Picked Up (Archived)", "Cancelled/Refunded"].includes(o.status)).length}</strong>
</article>
<article>
<small>Ready for pickup</small>
<strong>{orders.filter((o) => o.status === "Ready for Pick-Up").length}</strong>
</article>
<article>
<small>Pending payment</small>
<strong>{orders.filter((o) => !["Paid", "Refunded"].includes(o.payment?.status || "")).length}</strong>
</article>
<article>
<small>Today&apos;s orders</small>
<strong>{orders.filter((o) => new Date(o.created_at).toDateString() === new Date().toDateString()).length}</strong>
</article>
</div>
        <div className="panel table-panel">
<div className="table-wrap">
<table>
<thead>
<tr>
<th>Code / received</th>
<th>Customer</th>
<th>Laundry / notes</th>
<th>Total</th>
<th>Payment</th>
<th>Status</th>
<th>Actions</th>
</tr>
</thead>
<tbody>{filteredOrders.length ? filteredOrders.map((order) => <tr key={order.id}>
<td>
<strong className="mono">{order.tracking_code}</strong>
<small>{dateTime(order.created_at)}</small>
</td>
<td>
<strong>{order.customer_name}</strong>
<small>{order.customer_phone}</small>
</td>
<td>
<strong>{order.weight_summary || `${order.items?.length || 0} service(s)`}</strong>
<small>{order.notes || order.order_type}</small>
</td>
<td>
<strong>{money(order.total)}</strong>{Number(order.discount) > 0 && <small>{money(order.discount)} discount</small>}</td>
<td>
<span className={`badge pay-${(order.payment?.status || "").toLowerCase().replaceAll(" ", "-")}`}>{order.payment?.status || "Pay at Pickup"}</span>
<select aria-label={`Payment for ${order.tracking_code}`} value={order.payment?.status || "Pay at Pickup"} onChange={(e) => void patchOrder(order, { paymentStatus: e.target.value })}>{paymentStatuses.filter(status=>profile.role!=="staff"||status!=="Refunded").map((status) => <option key={status}>{status}</option>)}</select>
</td>
<td>
<span className={`badge status-${order.status.toLowerCase().replaceAll(" ", "-").replaceAll("/", "-")}`}>{order.status}</span>
<select aria-label={`Status for ${order.tracking_code}`} value={order.status} onChange={(e) => void patchOrder(order, { status: e.target.value })}>{statuses.filter(status=>profile.role!=="staff"||status!=="Cancelled/Refunded").map((status) => <option key={status}>{status}</option>)}</select>
</td>
<td>
<div className="row-actions">
<button className="print-action" onClick={() => setSelectedOrder(order)}>Receipt</button>
<button className="whatsapp-action" onClick={() => whatsapp(order)}>WhatsApp</button>
{!["Picked Up (Archived)","Cancelled/Refunded"].includes(order.status) && <button className="edit-action" onClick={() => openEditOrder(order)}>Edit Order</button>}
{order.scale_photo_path && <button onClick={() => void openPhoto(order)}>Photo</button>}
{profile.role !== "staff" && order.status !== "Cancelled/Refunded" && <button className="danger-action" onClick={() => { setOrderAction({ order, type: order.payment?.status === "Paid" ? "refund" : "cancel" }); setOrderActionReason(""); }}>Cancel / Refund</button>}</div>
</td>
</tr>) : <tr>
<td colSpan={7} className="empty">No matching orders.</td>
</tr>}</tbody>
</table>
</div>
</div>
      </section>}

      {view === "pos" && <section className="split-layout">
<form className="panel pos-form" onSubmit={submitPos}>
<div className="section-heading">
<div>
<p className="eyebrow">Counter order</p>
<h2>Manual POS</h2>
</div>
<span className="badge">Staff authenticated</span>
</div>
<div className="form-grid">
<label>Customer name<input value={pos.name} onChange={(e) => setPos({ ...pos, name: e.target.value })} minLength={2} required />
</label>
<label>WhatsApp / phone<input value={pos.phone} onChange={(e) => setPos({ ...pos, phone: e.target.value })} placeholder="5926001234" inputMode="tel" required />
</label>
</div>
<div className="field-group">
<div className="inline-heading">
<label>Laundry services</label>
<small>Mix and match</small>
</div>{posItems.map((row, index) => <div className="service-row" key={index}>
<select aria-label={`Service ${index + 1}`} value={row.service_id} onChange={(e) => setPosItems(posItems.map((item, i) => i === index ? { ...item, service_id: e.target.value } : item))} required>
<option value="">Choose service</option>{services.filter((service) => service.active).map((service) => <option key={service.id} value={service.id}>{service.name} — {money(service.rate)}/{service.unit}</option>)}</select>
<input aria-label={`Quantity ${index + 1}`} type="number" min="0.5" max="500" step="0.5" value={row.qty} onChange={(e) => setPosItems(posItems.map((item, i) => i === index ? { ...item, qty: Number(e.target.value) } : item))} required/>
<button type="button" className="danger-text" onClick={() => posItems.length > 1 && setPosItems(posItems.filter((_, i) => i !== index))}>×</button>
</div>)}<button type="button" className="secondary add-line" onClick={() => setPosItems([...posItems, { service_id: services.find((s) => s.active)?.id || "", qty: 1 }])}>+ Add another service</button>
</div>
<label>Garment / care notes<textarea value={pos.notes} onChange={(e) => setPos({ ...pos, notes: e.target.value })} placeholder="Item count, stains, special care…" rows={3}/>
</label>
<div className="form-grid">
<label>Payment method<select value={pos.paymentMethod} onChange={(e) => { const method = e.target.value as "Cash" | "MMG"; setPos({ ...pos, paymentMethod: method, paymentStatus: method === "MMG" ? "Pending Confirmation" : "Pay at Pickup", paymentReference: method === "Cash" ? "" : pos.paymentReference }); }}>
<option>Cash</option>
<option>MMG</option>
</select>
</label>
<label>Payment status<select value={pos.paymentStatus} onChange={(e) => setPos({ ...pos, paymentStatus: e.target.value })}>{(pos.paymentMethod === "MMG" ? ["Pending Confirmation", "Paid"] : ["Pay at Pickup", "Paid"]).map((status) => <option key={status}>{status}</option>)}</select>
</label>
</div>
{pos.paymentMethod === "MMG" && <label>MMG transaction reference<input value={pos.paymentReference} onChange={(e) => setPos({ ...pos, paymentReference: e.target.value })} placeholder="Required for verification" maxLength={120} required /></label>}
{profile.role !== "staff" && <fieldset className="discount-box">
<legend>Order discount</legend>
<div className="discount-grid">
<label>Discount type<select value={pos.discountMode} onChange={(e) => setPos({ ...pos, discountMode: e.target.value as DiscountMode, discountValue: "" })}>
<option value="amount">Fixed amount (GYD)</option>
<option value="percent">Percentage (%)</option>
</select></label>
<label>{pos.discountMode === "percent" ? "Percentage" : "Discount amount"}<input type="number" min="0" max={pos.discountMode === "percent" ? 100 : posSubtotal} step={pos.discountMode === "percent" ? "0.1" : "1"} value={pos.discountValue} onChange={(e) => setPos({ ...pos, discountValue: e.target.value })} placeholder={pos.discountMode === "percent" ? "e.g. 10" : "e.g. 500"}/></label>
</div>
<p>Supervisor/administrator only. The final GYD discount is recorded on the receipt and in reports.</p>
</fieldset>}
{posMessage && <p className="form-error" role="alert">{posMessage}</p>}
<button className="primary-wide" type="submit" disabled={busy}>Create order & receipt</button>
</form>
<aside className="panel total-card">
<p className="eyebrow">Order summary</p>
<dl className="pos-total-breakdown"><div><dt>Subtotal</dt><dd>{money(posSubtotal)}</dd></div>{posDiscount > 0 && <div><dt>Discount</dt><dd>− {money(posDiscount)}</dd></div>}<div className="grand-total"><dt>Total</dt><dd>{money(posTotal)}</dd></div></dl>
<p>Prices come from the live service catalog. The receipt opens immediately after the order is saved.</p>
<ul>
<li>Cash and MMG supported</li>
<li>Tracking code generated automatically</li>
<li>Receipt and bag-tag print layout included</li>
</ul>
</aside>
</section>}

      {view === "paper" && <section className="split-layout">
<form className="panel pos-form" onSubmit={submitPaper}><div className="section-heading"><div><p className="eyebrow">Outage recovery</p><h2>Enter a paper order</h2></div><span className="badge">Back-entry</span></div>
<p className="muted">Use this after power or internet returns. The original sale time and the time entered online are stored separately.</p>
<div className="form-grid"><label>Original date & time<input type="datetime-local" value={paper.originalAt} onChange={e=>setPaper({...paper,originalAt:e.target.value})} required/></label><label>Paper receipt/reference<input value={paper.reference} onChange={e=>setPaper({...paper,reference:e.target.value})} placeholder="BOOK-001" required/></label><label>Customer name<input value={paper.name} onChange={e=>setPaper({...paper,name:e.target.value})} required/></label><label>WhatsApp / phone<input value={paper.phone} onChange={e=>setPaper({...paper,phone:e.target.value})} required/></label></div>
<div className="field-group"><label>Laundry services</label>{paperItems.map((row,index)=><div className="service-row" key={index}><select value={row.service_id} onChange={e=>setPaperItems(paperItems.map((item,i)=>i===index?{...item,service_id:e.target.value}:item))} required><option value="">Choose service</option>{services.filter(s=>s.active).map(s=><option key={s.id} value={s.id}>{s.name} — {money(s.rate)}/{s.unit}</option>)}</select><input type="number" min="0.5" step="0.5" value={row.qty} onChange={e=>setPaperItems(paperItems.map((item,i)=>i===index?{...item,qty:Number(e.target.value)}:item))}/><button type="button" className="danger-text" onClick={()=>paperItems.length>1&&setPaperItems(paperItems.filter((_,i)=>i!==index))}>×</button></div>)}<button type="button" className="secondary add-line" onClick={()=>setPaperItems([...paperItems,{service_id:"",qty:1}])}>+ Add another service</button></div>
<label>Notes<textarea value={paper.notes} onChange={e=>setPaper({...paper,notes:e.target.value})} rows={3}/></label><div className="form-grid"><label>Payment method<select value={paper.paymentMethod} onChange={e=>setPaper({...paper,paymentMethod:e.target.value})}><option>Cash</option><option>MMG</option></select></label><label>Payment status<select value={paper.paymentStatus} onChange={e=>setPaper({...paper,paymentStatus:e.target.value})}>{paymentStatuses.slice(0,3).map(s=><option key={s}>{s}</option>)}</select></label></div><button className="primary-wide" disabled={busy}>Save recovered order</button></form>
<aside className="panel total-card"><p className="eyebrow">Failsafe checklist</p><h2>During an outage</h2><ul><li>Keep the tablet and router on the UPS.</li><li>Try the mobile hotspot if internet alone is down.</li><li>If both fail, issue a numbered paper receipt.</li><li>Record customer, phone, service, weight, payment and exact time.</li><li>Back-enter each receipt here once service returns.</li></ul></aside></section>}

      {view === "inventory" && <section>
<form className="panel add-inventory-form" onSubmit={createInventoryItem}>
<div className="section-heading"><div><p className="eyebrow">Staff inventory tool</p><h2>Add inventory item</h2></div><span className="badge">New stock line</span></div>
<p className="muted">Create supplies that are not already listed. Existing names cannot be duplicated.</p>
<div className="add-inventory-grid">
<label>Item name<input value={inventoryItemForm.name} onChange={(e) => setInventoryItemForm({ ...inventoryItemForm, name: e.target.value })} placeholder="e.g. Stain remover" minLength={2} maxLength={80} required/></label>
<label>Unit<input value={inventoryItemForm.unit} onChange={(e) => setInventoryItemForm({ ...inventoryItemForm, unit: e.target.value })} placeholder="litres, kg, each…" maxLength={30} required/></label>
<label>Reorder level<input type="number" min="0" step="0.001" value={inventoryItemForm.reorderLevel} onChange={(e) => setInventoryItemForm({ ...inventoryItemForm, reorderLevel: e.target.value })} placeholder="0"/></label>
<label>Opening stock<input type="number" min="0" step="0.001" value={inventoryItemForm.openingStock} onChange={(e) => setInventoryItemForm({ ...inventoryItemForm, openingStock: e.target.value })} placeholder="0"/></label>
<button disabled={busy}>Add item</button>
</div>
</form>
<div className="inventory-grid">{inventory.map((item) => <article className={`panel stock-card ${Number(item.on_hand) <= Number(item.reorder_level) ? "low" : ""}`} key={item.item_id}>
<div>
<h3>{item.item_name}</h3>
<span>{item.recommendation}</span>
</div>
<strong>{Number(item.on_hand).toLocaleString()} <small>{item.unit}</small>
</strong>
<dl>
<div>
<dt>Reorder level</dt>
<dd>{item.reorder_level}</dd>
</div>
<div>
<dt>30-day daily use</dt>
<dd>{item.average_daily_usage_30}</dd>
</div>
<div>
<dt>Days remaining</dt>
<dd>{item.estimated_days_remaining ?? "—"}</dd>
</div>
</dl>
</article>)}</div>
<form className="panel movement-form" onSubmit={submitInventory}>
<div className="section-heading">
<div>
<p className="eyebrow">Stock movement</p>
<h2>Record inventory</h2>
</div>
</div>
<div className="movement-grid">
<label>Item<select value={inventoryForm.itemId} onChange={(e) => setInventoryForm({ ...inventoryForm, itemId: e.target.value })} required>
<option value="">Choose inventory item</option>{inventory.map((item) => <option key={item.item_id} value={item.item_id}>{item.item_name}</option>)}</select>
</label>
<label>Movement<select value={inventoryForm.type} onChange={(e) => setInventoryForm({ ...inventoryForm, type: e.target.value })}>
<option value="restock">Restock</option>
<option value="usage">Usage</option>
<option value="waste">Waste</option>
<option value="adjustment">Adjustment (+ or −)</option>
</select>
</label>
<label>Quantity<input type="number" step="0.001" value={inventoryForm.quantity} onChange={(e) => setInventoryForm({ ...inventoryForm, quantity: e.target.value })} required />
</label>
<label>Unit cost (optional)<input type="number" min="0" step="0.01" value={inventoryForm.unitCost} onChange={(e) => setInventoryForm({ ...inventoryForm, unitCost: e.target.value })}/>
</label>
<label className="wide">Note<input value={inventoryForm.note} onChange={(e) => setInventoryForm({ ...inventoryForm, note: e.target.value })} placeholder="Supplier, invoice, reason…"/>
</label>
<button type="submit">Record movement</button>
</div>
</form>
</section>}

      {view === "operations" && <section>
{canManageServices && <div className="subscription-filters operations-tabs" role="group" aria-label="Operations views">
  <button type="button" className={operationsTab === "sales" ? "active" : ""} aria-pressed={operationsTab === "sales"} onClick={() => setOperationsTab("sales")}>Sales &amp; backups</button>
  <button type="button" className={operationsTab === "close" ? "active" : ""} aria-pressed={operationsTab === "close"} onClick={() => setOperationsTab("close")}>Daily close</button>
  <button type="button" className={operationsTab === "trends" ? "active" : ""} aria-pressed={operationsTab === "trends"} onClick={() => setOperationsTab("trends")}>Business trends</button>
</div>}
{canManageServices && operationsTab === "trends" ? <BusinessTrends supabase={supabase} /> : canManageServices && operationsTab === "close" ? <DailyClose supabase={supabase} /> : <>
<div className="panel sales-controls">
<div className="section-heading">
<div><h2>Sales</h2><p className="muted">{salesStart === salesEnd ? salesStart : `${salesStart} to ${salesEnd}`}</p></div>
{profile?.role !== "staff" && <label>Sales period <select value={period} onChange={(event) => {
  if (event.target.value === "custom" && !customSalesRange) setCustomSalesRange({ start: businessToday, end: businessToday });
  setSalesPreset(event.target.value);
}}>
<option value="today">Today</option><option value="yesterday">Yesterday</option><option value="last30">Last 30 days</option><option value="custom">Choose dates</option>
</select></label>}
</div>
{period === "custom" && <div className="sales-dates">
<label>Start date <input type="date" value={salesStart} max={businessToday} onChange={(event) => {
  const date = event.target.value;
  setCustomSalesRange({ start: date, end: salesStart === salesEnd || date > salesEnd ? date : salesEnd });
}} /></label>
<label>End date <input type="date" value={salesEnd} min={salesStart} max={businessToday} onChange={(event) => setCustomSalesRange({ start: salesStart, end: event.target.value })} /></label>
</div>}
{salesError && <p role="alert">{salesError}</p>}
{!salesError && !report && <p role="status">{salesStart && salesEnd && salesStart <= salesEnd ? "Loading sales…" : "Choose a valid date range."}</p>}
{report?.cached && <p role="status">Showing saved tablet records. Sales totals may be incomplete.</p>}
</div>
{report && <div className="queue-summary ops-summary">
<article><small>Paid sales</small><strong>{paidSales.length}</strong></article>
<article><small>Sales total</small><strong>{money(salesTotal)}</strong></article>
{profile?.role !== "staff" && <>
<article><small>Average sale</small><strong>{money(paidSales.length ? salesTotal / paidSales.length : 0)}</strong></article>
<article><small>Repeat customers</small><strong>{report.cached ? "—" : repeatCustomers}</strong></article>
</>}
</div>}
{canManageServices && <details className="panel sales-controls">
<summary>Backups and export</summary>
<p>Export the selected period as a CSV file. On the tablet, choose Downloads in the save dialog to find it later under My Files → Downloads.</p>
<button type="button" disabled={!report || report.cached} onClick={() => exportOrders("sales", report?.rows ?? [])}>Export selected period</button>
{portal === "staff" && isLaundryLoopApp() && <div>
<p>{tabletSnapshot.savedAt ? `Tablet copy saved ${dateTime(tabletSnapshot.savedAt)} · ${tabletSnapshot.orders.length} cached orders · ${readQueuedOfflineOrders().length} pending sync` : "No tablet orders have been saved yet."}</p>
<button type="button" disabled={!tabletSnapshot.savedAt && !readQueuedOfflineOrders().length} onClick={() => exportOrders("tablet-backup", tabletSnapshot.orders)}>Export local tablet copy</button>
</div>}
</details>}
<details className="panel completed-orders-panel">
<summary>View transactions{report ? ` (${report.rows.length})` : ""}</summary>
<div className="completed-search">
<input aria-label="Search transactions" value={completedSearch} onChange={(event) => setCompletedSearch(event.target.value)} placeholder="Name, phone number or order code…"/>
{completedSearch && <button type="button" className="secondary" onClick={() => setCompletedSearch("")}>Clear</button>}
</div>
<div className="table-wrap completed-table-wrap">
<table className="completed-orders-table"><thead><tr><th>Code / received</th><th>Customer</th><th>Laundry / notes</th><th>Total</th><th>Payment</th><th>Actions</th></tr></thead>
<tbody>{!report && !salesError ? <tr><td colSpan={6} className="empty">Loading transactions…</td></tr> : matchingTransactions.length ? matchingTransactions.map((order) => <tr key={order.id}>
<td><strong className="mono">{order.tracking_code}</strong><small>{dateTime(transactionTime(order))}</small></td>
<td><strong>{order.customer_name}</strong><small>{order.customer_phone}</small></td>
<td><strong>{order.weight_summary || order.order_type}</strong><small>{order.notes || "No care notes"}</small></td>
<td><strong>{money(order.total)}</strong></td>
<td><span className={`badge pay-${(order.payment?.status || "pending").toLowerCase().replaceAll(" ", "-")}`}>{order.payment?.status || "Pending"}</span><small>{order.payment?.method || "—"}</small></td>
<td><div className="history-actions"><button className="print-action" onClick={() => setSelectedOrder(order)}>Receipt</button><button className="whatsapp-action" onClick={() => whatsapp(order)}>WhatsApp</button></div></td>
</tr>) : <tr><td colSpan={6} className="empty">{completedSearch ? "No transactions match that search." : "No transactions available for this period."}</td></tr>}</tbody></table>
</div>
</details>
<div className="panel subscription-operations">
<div className="section-heading"><div><p className="eyebrow">Packages &amp; subscriptions</p><h2>Package control</h2></div><span className="badge">{subscriptions.filter(item=>item.package_status==="Pending Verification").length} new</span></div>
<div className="subscription-filters" role="group" aria-label="Filter packages and subscriptions">
{["Pending","Active","Inactive","All"].map(filter=><button type="button" key={filter} className={subscriptionFilter===filter?"active":""} onClick={()=>setSubscriptionFilter(filter)}>{filter}</button>)}
</div>
<div className="subscription-list">
{subscriptions.filter(item=>subscriptionFilter==="All"||(subscriptionFilter==="Pending"&&item.package_status==="Pending Verification")||(subscriptionFilter==="Active"&&["Active","Purchased"].includes(item.package_status))||(subscriptionFilter==="Inactive"&&["Expired","Cancelled"].includes(item.package_status))).map(item=><article className="subscription-row" key={item.record_id}>
<div><strong>{item.customer_name}</strong><small>{item.customer_phone} · {item.tracking_code}</small><small>{item.plan_name}</small></div>
<div><span className={`badge subscription-${item.package_status.toLowerCase().replaceAll(" ","-")}`}>{item.package_status}</span><small>{item.payment_method} · {item.payment_status}</small></div>
<div><strong>{Number(item.included_pounds)+Number(item.extra_pounds)} lbs{item.plan_kind==="monthly"?"/week":""}</strong><small>{item.plan_kind==="standard" ? (Number(item.extra_pounds)>0 ? `${Number(item.extra_pounds)} extra lb @ GYD 200/lb` : "20 lb included") : `${item.credit_balance} credits`}</small></div>
<div><strong>{item.ends_at?new Date(item.ends_at).toLocaleDateString("en-GY"):item.plan_kind==="standard"?"One-time package":"Awaiting activation"}</strong><small>{item.starts_at?"Active period":item.plan_kind==="standard"?"Edit order to record actual weight":"Payment must be verified"}</small></div>
<div className="history-actions">
<button className="edit-action" onClick={()=>{const order=orders.find(order=>order.id===item.order_id);if(order)openEditOrder(order);}}>Edit Order</button>
<button className="whatsapp-action" onClick={()=>whatsappSubscription(item)}>WhatsApp</button>
</div>
</article>)}
{subscriptions.filter(item=>subscriptionFilter==="All"||(subscriptionFilter==="Pending"&&item.package_status==="Pending Verification")||(subscriptionFilter==="Active"&&["Active","Purchased"].includes(item.package_status))||(subscriptionFilter==="Inactive"&&["Expired","Cancelled"].includes(item.package_status))).length===0&&<p className="empty">No {subscriptionFilter.toLowerCase()} packages or subscriptions.</p>}
</div>
</div>
</>}
</section>}

      {view === "content" && isAdmin && <section>
{siteContent ? <form className="panel cms-form" onSubmit={updateSiteContent}>
<div className="section-heading"><div><p className="eyebrow">Administrator only</p><h2>Website content</h2></div><span className="badge">Live homepage</span></div>
<p className="muted">Edit customer-facing wording, contact details and payment details. Prices remain under Services &amp; pricing so estimates and POS totals use one source.</p>
<fieldset><legend>Brand &amp; hero</legend><div className="form-grid">
<label>Business name<input value={siteContent.business_name} onChange={e=>setSiteContent({...siteContent,business_name:e.target.value})} minLength={2} maxLength={80} required/></label>
<label>Tagline<input value={siteContent.tagline} onChange={e=>setSiteContent({...siteContent,tagline:e.target.value})} minLength={2} maxLength={120} required/></label>
<label>Hero eyebrow<input value={siteContent.hero_eyebrow} onChange={e=>setSiteContent({...siteContent,hero_eyebrow:e.target.value})} maxLength={120} required/></label>
<label>Hero first line<input value={siteContent.hero_title} onChange={e=>setSiteContent({...siteContent,hero_title:e.target.value})} maxLength={80} required/></label>
<label>Hero emphasized line<input value={siteContent.hero_emphasis} onChange={e=>setSiteContent({...siteContent,hero_emphasis:e.target.value})} maxLength={80} required/></label>
<label className="wide-field">Hero description<textarea value={siteContent.hero_description} onChange={e=>setSiteContent({...siteContent,hero_description:e.target.value})} minLength={10} maxLength={400} rows={3} required/></label>
</div></fieldset>
<fieldset><legend>Location &amp; contact</legend><div className="form-grid">
<label>Address<input value={siteContent.address} onChange={e=>setSiteContent({...siteContent,address:e.target.value})} maxLength={200} required/></label>
<label>Directions<input value={siteContent.directions} onChange={e=>setSiteContent({...siteContent,directions:e.target.value})} maxLength={200} required/></label>
<label>Google Maps share link<input type="url" value={siteContent.maps_url} onChange={e=>setSiteContent({...siteContent,maps_url:e.target.value})} pattern="https://maps\.app\.goo\.gl/.+" required/></label>
<label>Business phone<input value={siteContent.phone} onChange={e=>setSiteContent({...siteContent,phone:e.target.value})} maxLength={30} required/></label>
</div></fieldset>
<fieldset><legend>Payment details &amp; estimate notice</legend><div className="form-grid">
<label>MMG number<input inputMode="numeric" value={siteContent.mmg_number} onChange={e=>setSiteContent({...siteContent,mmg_number:e.target.value.replace(/\D/g,"")})} minLength={7} maxLength={15} required/></label>
<label>MMG account name<input value={siteContent.mmg_name} onChange={e=>setSiteContent({...siteContent,mmg_name:e.target.value})} maxLength={120} required/></label>
<label>Estimate disclaimer<input value={siteContent.estimate_disclaimer} onChange={e=>setSiteContent({...siteContent,estimate_disclaimer:e.target.value})} maxLength={240} required/></label>
</div></fieldset>
<fieldset><legend>Loop Credit top-ups</legend><p className="muted">Customers with an active monthly subscription see these options in My Account.</p><div className="admin-list">
{siteContent.loop_credit_options.map((option,index)=><div className="admin-row credit-option-row" key={option.id}>
<label>Credits<input type="number" min="1" value={option.credits} onChange={e=>setSiteContent({...siteContent,loop_credit_options:siteContent.loop_credit_options.map((item,i)=>i===index?{...item,credits:Number(e.target.value)}:item)})}/></label>
<label>Pounds<input type="number" min="0.5" step="0.5" value={option.pounds} onChange={e=>setSiteContent({...siteContent,loop_credit_options:siteContent.loop_credit_options.map((item,i)=>i===index?{...item,pounds:Number(e.target.value)}:item)})}/></label>
<label>Price (GYD)<input type="number" min="0" step="100" value={option.price} onChange={e=>setSiteContent({...siteContent,loop_credit_options:siteContent.loop_credit_options.map((item,i)=>i===index?{...item,price:Number(e.target.value)}:item)})}/></label>
</div>)}
</div></fieldset>
<button className="primary-wide" disabled={busy}>Publish website content</button>
</form> : <div className="panel"><p>Loading website content…</p></div>}
</section>}

      {view === "services" && canManageServices && <section className="panel">
<div className="section-heading">
<div>
<p className="eyebrow">Manager &amp; administrator</p>
<h2>Services & pricing</h2>
<p className="muted">Add new services or update the catalog used by the website, estimator and POS.</p>
</div>
</div>
<form className="add-service-form" onSubmit={createService}>
<h3>Add a new service</h3>
<div className="add-service-grid">
<label>Service name<input value={serviceForm.name} onChange={(e) => setServiceForm({ ...serviceForm, name: e.target.value })} placeholder="e.g. Suit dry cleaning" required /></label>
<label>Category<input list="service-category-options" value={serviceForm.category} onChange={(e) => setServiceForm({ ...serviceForm, category: e.target.value })} placeholder="e.g. Dry Cleaning" required /></label>
<label>Rate (GYD)<input type="number" min="0.01" step="0.01" value={serviceForm.rate} onChange={(e) => setServiceForm({ ...serviceForm, rate: e.target.value })} placeholder="0" required /></label>
<label>Pricing unit<input list="service-unit-options" value={serviceForm.unit} onChange={(e) => setServiceForm({ ...serviceForm, unit: e.target.value })} placeholder="lb, item or panel" required /></label>
<label className="toggle"><input type="checkbox" checked={serviceForm.active} onChange={(e) => setServiceForm({ ...serviceForm, active: e.target.checked })}/> Active immediately</label>
<button type="submit" disabled={busy}>Add service</button>
</div>
<datalist id="service-category-options">{Array.from(new Set(services.map((service) => service.category))).map((category) => <option key={category} value={category}/>)}</datalist>
<datalist id="service-unit-options">{Array.from(new Set(["lb", "item", "panel", ...services.map((service) => service.unit)])).map((unit) => <option key={unit} value={unit}/>)}</datalist>
</form>
<div className="admin-list">{services.map((service, index) => <div className="admin-row" key={service.id}>
<input aria-label="Service name" value={service.name} onChange={(e) => setServices(services.map((s, i) => i === index ? { ...s, name: e.target.value } : s))}/>
<input aria-label="Category" value={service.category} onChange={(e) => setServices(services.map((s, i) => i === index ? { ...s, category: e.target.value } : s))}/>
<input aria-label="Rate" type="number" min="0" value={service.rate} onChange={(e) => setServices(services.map((s, i) => i === index ? { ...s, rate: Number(e.target.value) } : s))}/>
<input aria-label="Unit" value={service.unit} onChange={(e) => setServices(services.map((s, i) => i === index ? { ...s, unit: e.target.value } : s))}/>
<label className="toggle">
<input type="checkbox" checked={service.active} onChange={(e) => setServices(services.map((s, i) => i === index ? { ...s, active: e.target.checked } : s))}/> Active</label>
<button type="button" disabled={busy} onClick={() => void updateService(service)}>Save</button>
</div>)}</div>
</section>}

      {view === "team" && isAdmin && <section className="panel">
<div className="section-heading">
<div>
<p className="eyebrow">Administrator only</p>
<h2>Staff access</h2>
</div>
</div>
<p className="muted">Create staff logins, assign permissions, reset passwords, or deactivate access without leaving this panel.</p>
<form className="staff-create-card" onSubmit={createStaff}>
<div className="staff-create-grid">
<label>Staff name<input value={staffForm.displayName} onChange={(e) => setStaffForm({ ...staffForm, displayName: e.target.value })} placeholder="e.g. Mary Jones" minLength={2} required /></label>
<label>Email<input type="email" value={staffForm.email} onChange={(e) => setStaffForm({ ...staffForm, email: e.target.value })} placeholder="name@example.com" required /></label>
<label>Role<select value={staffForm.role} onChange={(e) => setStaffForm({ ...staffForm, role: e.target.value as Role })}>
<option value="staff">Staff</option>
<option value="manager">Supervisor</option>
<option value="admin">Administrator</option>
</select></label>
<label>Temporary password<input type="password" value={staffForm.password} onChange={(e) => setStaffForm({ ...staffForm, password: e.target.value })} minLength={10} autoComplete="new-password" placeholder="At least 10 characters" required /></label>
</div>
<button type="submit" disabled={busy}>Add staff login</button>
</form>
<div className="admin-list">{team.map((member, index) => <div className="admin-row team-row" key={member.user_id}>
<div className="team-identity"><strong>{member.display_name}</strong><small>{member.email || "Email unavailable"}</small>{member.last_sign_in_at && <small>Last login {dateTime(member.last_sign_in_at)}</small>}</div>
<input aria-label="Display name" value={member.display_name} onChange={(e) => setTeam(team.map((s, i) => i === index ? { ...s, display_name: e.target.value } : s))}/>
<select aria-label="Role" value={member.role} onChange={(e) => setTeam(team.map((s, i) => i === index ? { ...s, role: e.target.value as Role } : s))}>
<option value="staff">Staff</option>
<option value="manager">Supervisor</option>
<option value="admin">Administrator</option>
</select>
<label className="toggle">
<input type="checkbox" checked={member.active !== false} onChange={(e) => setTeam(team.map((s, i) => i === index ? { ...s, active: e.target.checked } : s))}/> Active</label>
<div className="team-actions"><button type="button" disabled={busy} onClick={() => void updateTeam(member)}>Save access</button><button type="button" className="secondary" onClick={() => { setStaffPasswordTarget(member); setStaffPassword(""); }}>Set password</button></div>
</div>)}</div>
<h3 className="report-heading">Attendance · last 7 days</h3><div className="table-wrap"><table><thead><tr><th>Staff</th><th>Check in</th><th>Check out</th><th>Hours</th></tr></thead><tbody>{attendance.map(row=>{const member=team.find(m=>m.user_id===row.staff_user_id);const hours=row.check_out_at?((new Date(row.check_out_at).getTime()-new Date(row.check_in_at).getTime())/3600000).toFixed(2):"Open";return <tr key={row.id}><td>{member?.display_name||"Staff"}</td><td>{dateTime(row.check_in_at)}</td><td>{row.check_out_at?dateTime(row.check_out_at):"Still checked in"}</td><td>{hours}</td></tr>})}</tbody></table></div>
<h3 className="report-heading">System access · last 7 days</h3><div className="table-wrap"><table><thead><tr><th>Staff</th><th>Login</th><th>Logout</th><th>Last activity</th></tr></thead><tbody>{accessSessions.map(row=>{const member=team.find(m=>m.user_id===row.staff_user_id);return <tr key={row.id}><td>{member?.display_name||"Staff"}</td><td>{dateTime(row.login_at)}</td><td>{row.logout_at?dateTime(row.logout_at):"Active / not signed out"}</td><td>{dateTime(row.last_activity_at)}</td></tr>})}</tbody></table></div>
</section>}

      {staffPasswordTarget && <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Set staff password">
<form className="modal-card action-modal" onSubmit={setTeamPassword}>
<button type="button" className="modal-close" onClick={() => { setStaffPasswordTarget(null); setStaffPassword(""); }}>×</button>
<p className="eyebrow">Administrator only</p>
<h2>Set password</h2>
<p className="muted">Choose a new password for {staffPasswordTarget.display_name}. It takes effect immediately.</p>
<label>New password<input type="password" value={staffPassword} onChange={(e) => setStaffPassword(e.target.value)} minLength={10} autoComplete="new-password" required /></label>
<button type="submit" disabled={busy || staffPassword.length < 10}>Update password</button>
</form>
</div>}

      {view === "security" && isAdmin && <section className="panel">
<div className="section-heading">
<div>
<p className="eyebrow">Administrator only</p>
<h2>Staff recovery alerts</h2>
</div>
<span>{alerts.filter((a) => !a.resolved_at).length} open</span>
</div>{alerts.length ? <div className="table-wrap">
<table>
<thead>
<tr>
<th>Staff email</th>
<th>Requested</th>
<th>Status</th>
<th>
</th>
</tr>
</thead>
<tbody>{alerts.map((alert) => <tr key={alert.id}>
<td>{alert.requester_email}</td>
<td>{dateTime(alert.created_at)}</td>
<td>{alert.resolved_at ? "Resolved" : "Open"}</td>
<td>{!alert.resolved_at && <button onClick={() => void resolveAlert(alert.id)}>Resolve</button>}</td>
</tr>)}</tbody>
</table>
</div> : <p className="empty">No password recovery alerts.</p>}</section>}
    </section>

    {selectedOrder && <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Order receipt">
<div className={`modal-card receipt-modal print-${printMode}`}>
<button className="modal-close" onClick={() => setSelectedOrder(null)}>×</button>
<div id="printable-receipt" className="receipt">
<header>
<strong>Laundry Loop</strong>
<small>Fresh. Folded. Done.</small>
</header>
<h2>{selectedOrder.tracking_code}</h2>
<p>{dateTime(selectedOrder.created_at)}</p>
<div className="receipt-rule"/>
<p>
<strong>{selectedOrder.customer_name}</strong>
<br/>{selectedOrder.customer_phone}</p>{selectedOrder.items?.map((item, index) => <div className="receipt-line" key={index}>
<span>{item.label} × {item.qty} {item.unit}</span>
<strong>{money(item.total)}</strong>
</div>)}<div className="receipt-rule"/>{Number(selectedOrder.discount) > 0 && <div className="receipt-line">
<span>Discount</span>
<strong>− {money(selectedOrder.discount)}</strong>
</div>}<div className="receipt-line receipt-total">
<span>Total</span>
<strong>{money(selectedOrder.total)}</strong>
</div>
<p>Payment: {selectedOrder.payment?.method} · {selectedOrder.payment?.status}</p>
<p>Status: {selectedOrder.status}</p>{selectedOrder.notes && <p>Notes: {selectedOrder.notes}</p>}<footer>Present this order code at pickup.<br/>Thank you for choosing Laundry Loop.</footer>
</div>
<div id="printable-bag-tag" className="bag-tag">
<strong>Laundry Loop</strong>
<span className="bag-code">{selectedOrder.tracking_code}</span>
<span>{selectedOrder.customer_name}</span>
<small>{selectedOrder.customer_phone}</small>
<small>{selectedOrder.weight_summary}</small>
</div>
<div className="modal-actions">
<button className="print-action" onClick={() => printOrder("receipt")}>Print receipt</button>
<button className="print-action" onClick={() => printOrder("tag")}>Print bag tag</button>
<button className="whatsapp-action" onClick={() => whatsapp(selectedOrder)}>WhatsApp</button>
{!["Picked Up (Archived)","Cancelled/Refunded"].includes(selectedOrder.status) && <button className="edit-action" onClick={() => openEditOrder(selectedOrder)}>Edit Order</button>}
{profile.role!=="staff" && selectedOrder.status!=="Cancelled/Refunded" && <button className="danger-action" onClick={() => { setOrderAction({order:selectedOrder,type:selectedOrder.payment?.status==="Paid"?"refund":"cancel"}); setOrderActionReason(""); setSelectedOrder(null); }}>Cancel / Refund</button>}
</div>

</div>
</div>}
    {editOrder && <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Edit order">
<form className="modal-card action-modal edit-order-modal" onSubmit={saveEditedOrder}>
<button type="button" className="modal-close" onClick={() => setEditOrder(null)}>×</button>
<p className="eyebrow">Edit order</p>
<h2>{editOrder.tracking_code}</h2>
<p className="muted">{editOrder.customer_name} · {editOrder.customer_phone}</p>

{editOrder.order_type==="Standard Package" ? <>
<div className="panel package-edit-summary">
<strong>Standard Package · GYD 5,000 includes up to 20 lb</strong>
<small>Additional weight is GYD 200 per lb.</small>
</div>
<label>Actual weight (lb)<input type="number" min="0.5" max="500" step="0.5" value={editStandardWeight} onChange={e=>setEditStandardWeight(e.target.value)} required/></label>
<div className="receipt-line"><span>Package total</span><strong>{money(5000 + Math.max(0,Number(editStandardWeight||0)-20)*200)}</strong></div>
</> : editOrder.order_type==="Monthly Package" ? <p className="notice">The monthly allowance stays attached to the subscription. You can update the notes here; use the package controls for payment and subscription status.</p> : <>
<label>Laundry services</label>
{editItems.map((row,index)=><div className="service-row" key={index}>
<select value={row.service_id} onChange={e=>setEditItems(editItems.map((item,i)=>i===index?{...item,service_id:e.target.value}:item))} required>
<option value="">Choose service</option>{services.filter(service=>service.active&&service.category!=="Package").map(service=><option key={service.id} value={service.id}>{service.name} — {money(service.rate)}/{service.unit}</option>)}
</select>
<input type="number" min="0.5" max="500" step="0.5" value={row.qty} onChange={e=>setEditItems(editItems.map((item,i)=>i===index?{...item,qty:Number(e.target.value)}:item))} required/>
<button type="button" className="danger-text" onClick={()=>editItems.length>1&&setEditItems(editItems.filter((_,i)=>i!==index))}>×</button>
</div>)}
<button type="button" className="secondary add-line" onClick={()=>setEditItems([...editItems,{service_id:services.find(service=>service.active&&service.category!=="Package")?.id||"",qty:1}])}>+ Add another service</button>
</>}

<label>Order notes<textarea value={editNotes} onChange={e=>setEditNotes(e.target.value)} maxLength={1000} rows={4} placeholder="Stains, special care, item count, customer instructions…"/></label>
<button className="primary-wide" disabled={busy}>{busy?"Saving…":"Save Order Changes"}</button>
</form>
</div>}
    {orderAction && <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Cancel or refund order">
<form className="modal-card action-modal" onSubmit={confirmOrderAction}>
<button type="button" className="modal-close" onClick={() => { setOrderAction(null); setOrderActionReason(""); }}>×</button>
<p className="eyebrow">Supervisor approval</p>
<h2>Cancel or refund {orderAction.order.tracking_code}</h2>
<p className="muted">This action is recorded in the order notes and cannot be performed by regular staff.</p>
<div className="segmented action-choice">
<button type="button" className={orderAction.type==="cancel"?"active":""} onClick={()=>setOrderAction({...orderAction,type:"cancel"})}>Cancel only</button>
<button type="button" className={orderAction.type==="refund"?"active":""} onClick={()=>setOrderAction({...orderAction,type:"refund"})}>Cancel &amp; refund</button>
</div>
<label>Reason<textarea value={orderActionReason} onChange={e=>setOrderActionReason(e.target.value)} minLength={3} maxLength={500} rows={4} placeholder="Explain why this order is being cancelled or refunded…" required/></label>
<button className="danger-confirm" disabled={busy || orderActionReason.trim().length<3}>{orderAction.type==="refund"?"Confirm refund":"Confirm cancellation"}</button>
</form>
</div>}
    {photoUrl && <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Scale photo">
<div className="modal-card photo-modal">
<button className="modal-close" onClick={() => setPhotoUrl(null)}>×</button>
<img src={photoUrl} alt="Private order scale photo"/>
<p>This private link expires in five minutes.</p>
</div>
</div>}
  </main>;
}
