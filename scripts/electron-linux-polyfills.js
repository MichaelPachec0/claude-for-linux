
// --- Electron API polyfills for the macOS bundle on nixpkgs Electron (Linux) ---
// The macOS bundle is built against Anthropic's own Electron, and Anthropic's Linux
// build ships a newer Electron than nixpkgs' electron_44. Some calls the bundle
// makes without a feature check do not exist here, and they throw at runtime.
// Fill them in on Linux only, and only when missing, so a newer Electron's real
// implementation always wins.
;(function () {
  if (process.platform !== "linux") return;
  try {
    const { app, BrowserWindow } = require("electron");
    // 18.35363.0: a "browser-window-focus" listener runs
    //   u.app.isActive() ? onActive() : onFocus()
    // which throws "u.app.isActive is not a function" on every window focus
    // (and reports it to Sentry). "Active" on macOS means the app owns the
    // foreground; the Linux equivalent is that one of our windows has focus.
    // An Electron bump does not remove the need for this: probed 2026-12-04,
    // typeof app.isActive is "undefined" on Linux in nixpkgs electron_44
    // (44.9.3), electron_45 (45.2.1) AND Anthropic's own Linux Electron from
    // the claude-desktop .deb (45.4.1). It appears to exist only in their
    // macOS Electron, so the official Linux build is expected to hit the
    // same throw once it ships this code.
    if (typeof app.isActive !== "function") {
      app.isActive = () => BrowserWindow.getFocusedWindow() !== null;
    }
  } catch (e) {
    console.error("[linux-polyfills] failed:", e && e.message);
  }
})();
