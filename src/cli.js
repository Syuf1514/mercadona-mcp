#!/usr/bin/env node
import { clearSession, getConfig, getSession, parseSessionBlob, saveSession, setPostalCode, authRequest } from "./api.js";

const [cmd, ...rest] = process.argv.slice(2);

async function main() {
  switch (cmd) {
    case undefined:
    case "serve": {
      const { serveStdio } = await import("./server.js");
      await serveStdio();
      return;
    }
    case "login": {
      const { interactiveLogin } = await import("./login.js");
      await interactiveLogin();
      const c = await authRequest("GET", "/customers/{uuid}/");
      console.log(`Logged in as ${c.name || ""} <${c.email || "?"}>`);
      return;
    }
    case "import-session": {
      const blob = rest.join(" ") || (await new Promise((r) => {
        let s = "";
        process.stdin.on("data", (d) => (s += d)).on("end", () => r(s));
      }));
      saveSession(parseSessionBlob(blob.trim()));
      const c = await authRequest("GET", "/customers/{uuid}/");
      console.log(`Session imported for ${c.email || c.name}`);
      return;
    }
    case "logout":
      clearSession();
      console.log("Session removed.");
      return;
    case "postal-code": {
      const cfg = await setPostalCode(rest[0]);
      console.log(`Postal code ${cfg.postal_code} → warehouse ${cfg.warehouse}`);
      return;
    }
    case "status": {
      const cfg = getConfig();
      console.log(`postal code: ${cfg.postal_code ?? "(not set)"}  warehouse: ${cfg.warehouse}`);
      if (!getSession()) return console.log("not logged in");
      const c = await authRequest("GET", "/customers/{uuid}/");
      console.log(`logged in as ${c.name || ""} <${c.email || "?"}>`);
      return;
    }
    default:
      console.log(`Usage: mercadona-mcp [serve|login|import-session <json>|logout|postal-code <cp>|status]`);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
