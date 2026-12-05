// api/_lib/newsroute-gateway.js (t257)
//
// ROUTER for the t257 news endpoints. The scraper project is on the Vercel
// HOBBY plan (max 12 serverless functions per deployment) and already has 12,
// so the news surface is hosted INSIDE the existing api/v4/anime.js function:
// anime.js calls resolveNewsRoute() first and delegates when the request is
// one of the news routes. The route HANDLERS live here as plain modules
// (newsroutes/*.js) — they are NOT functions (required libs, traced fine).
//
// Route resolution order (belt and suspenders — the runtime may hand the
// handler the rewrite SOURCE path or the DESTINATION path):
//   1. req.query.__route       (from vercel.json rewrite destinations:
//                               "?__mode=...&__rid=:id" — static values are
//                               guaranteed; :id interpolation is verified live)
//   2. req.url PATH parse      (source form: /v4/anime/5114/staff — stripped
//                               of the /p/<secret>/ prefix by auth, and of a
//                               leading /api when the destination form slips
//                               through)
//   3. req.query.route + id    (direct query interface, ALWAYS available:
//                               /v4/news?route=anime_staff&id=5114 — the Navi
//                               bot uses this shape for zero-surprise calls)
//
// Everything here still goes through withAuth (X-Proxy-Key + /p/<secret>/)
// because anime.js wraps the COMBINED handler.

const newsFeed = require("./newsroutes/news.js");
const staffRoute = require("./newsroutes/staff.js");
const peopleRoute = require("./newsroutes/people.js");
const producersRoute = require("./newsroutes/producers.js");
const charactersRoute = require("./newsroutes/characters.js");

// __route/__mode/route -> handler + param name for the dynamic id
const MODES = {
  news:               { handler: newsFeed,        idKey: null },
  anime_staff:        { handler: staffRoute,      idKey: "id" },
  people:             { handler: peopleRoute,     idKey: "id" },
  producers:          { handler: producersRoute,  idKey: null },
  producer:           { handler: producersRoute,  idKey: "id" },
  character:          { handler: charactersRoute, idKey: "id" },
  character_pictures: { handler: charactersRoute, idKey: "id", setPictures: true },
};

function cleanPath(u) {
  let p = String(u || "").split("?")[0].replace(/\/+$/, "");
  if (p.startsWith("/p/")) { // belt: auth normally strips it
    const m = p.match(/^\/p\/[^/]+(\/.*)$/);
    if (m) p = m[1];
  }
  if (p.startsWith("/api/")) p = p.slice(4);
  return p || "/";
}

/** Returns { mode, params } or null when the request is a plain anime route. */
function resolveNewsRoute(req) {
  const q = req.query || {};

  // 1) rewrite-provided mode (static part is guaranteed)
  const modeRaw = q.__route || q.__mode || null;
  if (modeRaw && MODES[modeRaw]) {
    const params = {};
    const m = MODES[modeRaw];
    if (m.idKey) {
      const id = q.__rid || q.id || q.rid || null;
      if (id) params.id = id;
    }
    return { mode: modeRaw, params };
  }

  // 2) direct query interface — /v4/news?route=<mode>&id=NNN
  const route = String(q.route || "").toLowerCase();
  if (route && MODES[route]) return { mode: route, params: {} };

  // 3) parse the original path (source or destination form)
  const path = cleanPath(req.url);
  let m;
  if (path === "/v4/news" || path === "/api/v4/news") return { mode: "news", params: {} };
  if ((m = path.match(/^\/(?:api\/)?v4\/anime\/(\d+)\/staff$/))) return { mode: "anime_staff", params: { id: m[1] } };
  if ((m = path.match(/^\/(?:api\/)?v4\/people\/(\d+)$/))) return { mode: "people", params: { id: m[1] } };
  if ((m = path.match(/^\/(?:api\/)?v4\/producers\/(\d+)$/))) return { mode: "producer", params: { id: m[1] } };
  if (path === "/v4/producers" || path === "/api/v4/producers") return { mode: "producers", params: {} };
  if ((m = path.match(/^\/(?:api\/)?v4\/characters\/(\d+)\/pictures$/))) return { mode: "character_pictures", params: { id: m[1] } };
  if ((m = path.match(/^\/(?:api\/)?v4\/characters\/(\d+)$/))) return { mode: "character", params: { id: m[1] } };
  return null;
}

async function newsGateway(req, res) {
  const r = resolveNewsRoute(req);
  if (!r) return false; // not a news route — let the anime handler run
  const mode = MODES[r.mode];
  if (mode.setPictures) req.query.pictures = "true";
  for (const [k, v] of Object.entries(r.params)) if (v !== null && v !== undefined) req.query[k] = v;
  if (mode.idKey && !(req.query.id)) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({
      status: 400,
      error: `missing id for route "${r.mode}" — append ?id=<anilist_id> or use the query interface: /v4/news?route=${r.mode}&id=<id>`,
      meta: { note: "the rewrite could not deliver the dynamic id to the shared function; the query interface always works" },
    }));
    return true;
  }
  await mode.handler(req, res);
  return true;
}

module.exports = { resolveNewsRoute, newsGateway };
