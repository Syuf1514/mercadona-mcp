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
    case "http": {
      const { serveHttp } = await import("./http.js");
      await serveHttp();
      return;
    }
    case "set-passphrase": {
      const { setOwnerPassphrase } = await import("./oauth.js");
      const crypto = await import("node:crypto");
      let pass = rest.join(" ");
      if (pass === "-") {
        // read from stdin so the passphrase never appears in a process list or shell history
        pass = (await new Promise((r) => {
          let d = "";
          process.stdin.on("data", (c) => (d += c)).on("end", () => r(d));
        })).trim();
      } else if (!pass) {
        pass = crypto.randomBytes(18).toString("base64url");
        console.log(`Generated passphrase (save it in your password manager): ${pass}`);
      }
      setOwnerPassphrase(pass);
      console.log("Owner passphrase saved.");
      return;
    }
    case "revoke-tokens": {
      const { revokeAllTokens } = await import("./oauth.js");
      revokeAllTokens();
      console.log("All remote access tokens revoked; connected apps must sign in again.");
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
      console.log(`Usage: mercadona-mcp [serve|http|set-passphrase [pass]|revoke-tokens|login|import-session <json>|logout|postal-code <cp>|status]`);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
