// Interactive login: opens a real Chrome window on tienda.mercadona.es, the user signs in
// themselves (password + reCAPTCHA never pass through this code), and we copy the
// resulting token pair out of the page's localStorage ("MO-user").

import path from "node:path";
import { BASE, HOME, parseSessionBlob, saveSession } from "./api.js";

export async function interactiveLogin({ timeoutMs = 5 * 60 * 1000, log = console.error } = {}) {
  let chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    throw new Error("playwright-core is not installed; run `npm install` in the mercadona-mcp folder.");
  }
  const profileDir = path.join(HOME, "chrome-profile");
  const channel = process.env.MERCADONA_BROWSER_CHANNEL || "chrome";
  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(profileDir, {
      channel,
      headless: false,
      viewport: null,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  } catch (e) {
    throw new Error(`Could not start ${channel} (${e.message}). Install Google Chrome or set MERCADONA_BROWSER_CHANNEL (e.g. msedge).`);
  }
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    log("A Chrome window is open on tienda.mercadona.es — sign in there (Identifícate). Waiting…");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let blob = null;
      for (const p of ctx.pages()) {
        try {
          if (!p.url().startsWith(BASE)) continue;
          blob = await p.evaluate(() => localStorage.getItem("MO-user"));
          if (blob) break;
        } catch {}
      }
      if (blob) {
        const session = parseSessionBlob(blob);
        saveSession(session);
        log("Logged in. Session saved.");
        return session;
      }
      if (!ctx.pages().length) throw new Error("Browser window was closed before login finished.");
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error("Timed out waiting for login.");
  } finally {
    await ctx.close().catch(() => {});
  }
}
