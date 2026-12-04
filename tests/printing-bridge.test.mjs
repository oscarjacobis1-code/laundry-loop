import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const bridge = readFileSync("app/portal/AndroidPrintBridge.tsx", "utf8");
const layout = readFileSync("app/layout.tsx", "utf8");
const portal = readFileSync("app/portal/Portal.tsx", "utf8");
const servicesPolicy = readFileSync("supabase/migrations/20260913151035_manager_service_management.sql", "utf8");
const mainActivity = readFileSync("android-print-bridge/app/src/main/java/com/laundryloop/printbridge/MainActivity.kt", "utf8");
const manifest = readFileSync("android-print-bridge/app/src/main/AndroidManifest.xml", "utf8");

test("root layout mounts direct printing without the redundant service gate", () => {
  assert.match(layout, /AndroidPrintBridge/);
  assert.doesNotMatch(layout, /SupervisorServiceGate/);
});

test("Android receipt taps are captured before React can enter browser PDF printing", () => {
  assert.match(bridge, /document\.addEventListener\("click", onClick, true\)/);
  assert.match(bridge, /stopImmediatePropagation/);
  assert.match(bridge, /window\.print = \(\) =>/);
  assert.match(bridge, /window\.__LAUNDRY_DIRECT_PRINT_READY__ = true/);
});

test("direct bridge prefers the in-app native interface and keeps Chrome printer-app fallback", () => {
  assert.match(bridge, /LaundryLoopNative/);
  assert.match(bridge, /JSON\.stringify/);
  assert.match(bridge, /params\.set\("order", meta\.order\)/);
  assert.match(bridge, /params\.set\("payment", meta\.payment\)/);
  assert.match(bridge, /payment_status", meta\.paymentStatus/);
  assert.match(bridge, /\^refunded\$/);
  assert.match(bridge, /suppress_drawer/);
  assert.match(bridge, /intent:\/\/print/);
  assert.match(bridge, /package=\$\{packageName\}/);
  assert.match(bridge, /browser_fallback_url/);
});

test("service management still requires manager or administrator access", () => {
  assert.match(portal, /const canManageServices = profile\?\.role === "manager" \|\| isAdmin/);
  assert.match(portal, /view === "services" && canManageServices/);
  assert.match(servicesPolicy, /with check \(\(select private\.can_manage_services\(\)\)\)/);
});

test("Android app keeps printer activity internal and blocks cleartext and backups", () => {
  assert.match(manifest, /android:name="\.MainActivity"[\s\S]*android:exported="false"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.doesNotMatch(manifest, /android:scheme="laundryloop-print"/);
  assert.doesNotMatch(manifest, /BIND_PRINT_SERVICE/);
});

test("Android app sanitizes, styles and protects drawer pulses", () => {
  assert.match(mainActivity, /sanitizeReceipt/);
  assert.match(mainActivity, /Charsets\.US_ASCII/);
  assert.match(mainActivity, /MAX_INPUT_CHARS/);
  assert.match(mainActivity, /suppressDrawer/);
  assert.match(mainActivity, /payment == "cash"/);
  assert.match(mainActivity, /paymentStatus != "refunded"/);
  assert.match(mainActivity, /!wasPrinted\(order\)/);
  assert.match(mainActivity, /writeStyledReceipt/);
  assert.match(mainActivity, /byteArrayOf\(0x1D, 0x21, 0x10\)/);
  assert.match(mainActivity, /byteArrayOf\(0x1B, 0x4D, 0x00\)/);
  assert.doesNotMatch(mainActivity, /getQueryParameter\("drawer"\)/);
});
