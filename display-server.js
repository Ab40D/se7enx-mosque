const http = require("http");
const fs = require("fs");
const path = require("path");
const D = __dirname;

// Main server address. Historical deployments run it on 3001 (the default
// here); a standard install (PORT=3000) sets SALAT_UPSTREAM_URL. Only a plain
// http(s) origin is accepted — no credentials, path, query or fragment.
function upstreamOrigin(raw) {
  const value = raw || "http://127.0.0.1:3001";
  let u;
  try { u = new URL(value); } catch (_) { u = null; }
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || (u.pathname && u.pathname !== "/") || u.search || u.hash) {
    // The value itself is not echoed: it may contain a password.
    console.error("SALAT_UPSTREAM_URL invalide (attendu: http(s)://hôte:port, sans identifiants, chemin ni paramètres)");
    process.exit(78);
  }
  return u.origin;
}
const UPSTREAM = upstreamOrigin(process.env.SALAT_UPSTREAM_URL);
const DISPLAY_PORT = (() => {
  const n = Number(process.env.DISPLAY_PORT || 3003);
  if (!Number.isInteger(n) || n < 1 || n > 65535) { console.error("DISPLAY_PORT invalide : " + process.env.DISPLAY_PORT); process.exit(78); }
  return n;
})();

// P0 authentication: when the main server has authentication enabled, the
// display server forwards the incoming Authorization header, or falls back to
// SALAT_UPSTREAM_TOKEN (Bearer) — an account API token of a viewer account is
// enough. See docs/INSTALL.md and docs/AUTH-RBAC-PLAN.md.
function upstreamHeaders(req) {
  const h = {};
  if (req.headers && req.headers.authorization) {
    h["authorization"] = req.headers.authorization;
  } else if (process.env.SALAT_UPSTREAM_TOKEN) {
    h["authorization"] = "Bearer " + process.env.SALAT_UPSTREAM_TOKEN;
  }
  return h;
}

const STATIC_FILES = {
  "/": ["public/display.html", "text/html; charset=utf-8"],
  "/index.html": ["public/display.html", "text/html; charset=utf-8"],
  "/backdrop.svg": ["public/backdrop.svg", "image/svg+xml"],
  "/favicon.svg": ["public/favicon.svg", "image/svg+xml"],
};

http.createServer(async (req, res) => {
  // Route on the path only: the screen address may carry ?lang=fr|en|ar|tzm.
  let route = "";
  try { route = new URL(req.url, "http://display.invalid").pathname; } catch (_) { route = ""; }
  // DISPLAY_SETTINGS_PROXY — lecture des réglages Stage 3001
  if (route === "/api/display-settings") {
    try {
      const r = await fetch(UPSTREAM + "/api/display-settings", { headers: upstreamHeaders(req) });
      res.writeHead(r.status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      });
      return res.end(await r.text());
    } catch (e) {
      res.writeHead(503, {"Content-Type": "application/json"});
      return res.end(JSON.stringify({error: e.message}));
    }
  }

  if (route === "/api/display-background") {
    try {
      const r = await fetch(UPSTREAM + "/api/display-background", { headers: upstreamHeaders(req) });
      res.writeHead(r.status, {
        "Content-Type": r.headers.get("content-type") || "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      return res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(503, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({error: e.message}));
    }
  }

  if (route === "/api/display") {
    try {
      const r = await fetch(UPSTREAM + "/api/planning", { headers: upstreamHeaders(req) });
      res.writeHead(r.status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      });
      return res.end(await r.text());
    } catch (e) {
      res.writeHead(503, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({error: e.message}));
    }
  }

  // The page and every file it references (the icon is declared in display.html;
  // without it here browsers got a 404 on every screen).
  const asset = STATIC_FILES[route];
  if (!asset) {
    res.writeHead(404);
    return res.end("Not found");
  }

  fs.readFile(path.join(D, asset[0]), (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("File not found");
    }
    res.writeHead(200, { "Content-Type": asset[1], "Cache-Control": "no-store" });
    res.end(content);
  });
}).listen(DISPLAY_PORT, "0.0.0.0", () => {
  console.log("Salat Display listening on port " + DISPLAY_PORT + " (upstream " + UPSTREAM + ")");
});
