export const PRIVILEGED_BACKGROUND_MS = 60_000;

export function watchPrivilegedSession(onExpire: () => void) {
  let backgroundAt: number | null = null;
  let timer: number | undefined;
  let expired = false;
  let blurred = false;
  let nativeBackground = false;

  const expire = () => {
    if (expired) return;
    expired = true;
    window.clearTimeout(timer);
    onExpire();
  };
  const check = () => {
    if (expired) return;
    const now = Date.now();
    if (backgroundAt !== null && now - backgroundAt >= PRIVILEGED_BACKGROUND_MS) {
      expire();
      return;
    }
    const background = document.visibilityState === "hidden" || blurred || nativeBackground;
    window.clearTimeout(timer);
    if (background) {
      backgroundAt ??= now;
      timer = window.setTimeout(check, PRIVILEGED_BACKGROUND_MS - (now - backgroundAt));
    } else {
      backgroundAt = null;
    }
  };
  const onBlur = () => { blurred = true; check(); };
  const onFocus = () => { blurred = false; check(); };
  const onNativeBackground = () => { nativeBackground = true; check(); };
  const onNativeForeground = () => { nativeBackground = false; blurred = false; check(); };
  const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) expire(); };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  window.addEventListener("laundry-pos-background", onNativeBackground);
  window.addEventListener("laundry-pos-foreground", onNativeForeground);
  window.addEventListener("pageshow", onPageShow);
  check();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("laundry-pos-background", onNativeBackground);
    window.removeEventListener("laundry-pos-foreground", onNativeForeground);
    window.removeEventListener("pageshow", onPageShow);
  };
}
