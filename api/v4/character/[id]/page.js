// GET /api/v4/character/{id}/page                        (added t247, v2.5.0)
//
// PUBLIC human-friendly character page — the link target for the Navi bot's
// character poster-grid buttons (replaces the 404ing Kitsu character pages).
// No auth: Discord members open it straight from a button click. It renders
// one AniList character (fetched server-side here, so the visitor's browser
// never talks to AniList) with the RuriStream dark look and "Appears in"
// chips that deep-link the owner's site info pages when a MAL id exists.
//
// Params: refresh=1.  Cache: exact-key 5-min TTL + s-maxage=300 (edge).

const cache = require("../../../_lib/cache");
const { anilistQuery } = require("../../../_lib/backends");

const CHARACTER_QUERY = `
query ($id: Int) {
  Character(id: $id) {
    id
    name { full native alternative }
    image { large }
    favourites
    description
    media(perPage: 8, sort: POPULARITY_DESC) {
      nodes { id idMal type format title { romaji english } }
    }
  }
}`;

const FALLBACK_IMG = "https://ruristream.vercel.app/icon.png";
const SITE_BASE = "https://ruristream.vercel.app";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// AniList descriptions carry light HTML (<br>, <i>, spoiler spans) — strip
// tags, keep the text, then HTML-escape. Spoiler text is hidden behind a
// blur toggle so pages stay safe for a family-friendly server.
function cleanDescription(raw) {
  let t = String(raw == null ? "" : raw)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/~!(!)?([\s\S]*?)!~/g, "\u0001$2\u0002") // AniList spoiler markers
    .replace(/<[^>]+>/g, "")
    .replace(/\r/g, "");
  t = esc(t.trim());
  // re-wrap spoiler chunks into <span class="spoiler">
  t = t.replace(/\u0001([\s\S]*?)\u0002/g, '<span class="spoiler">$1</span>');
  return t.replace(/\n{3,}/g, "\n\n").replace(/\n/g, "<br>");
}

function siteInfoHref(node) {
  if (!node || !node.idMal) return null;
  const title = (node.title && (node.title.romaji || node.title.english)) || "";
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${SITE_BASE}/info/anime/jikan-${node.idMal}${slug ? "/" + slug : ""}`;
}

function pageHtml(c) {
  const name = c.name && c.name.full ? c.name.full : `Character #${c.id}`;
  const native = c.name && c.name.native ? c.name.native : "";
  const img = (c.image && c.image.large) || FALLBACK_IMG;
  const desc = c.description ? cleanDescription(c.description) : "No description yet.";
  const favs = typeof c.favourites === "number" ? c.favourites.toLocaleString("en-US") : null;
  const chips = ((c.media && c.media.nodes) || []).map((n) => {
    const title = (n.title && (n.title.romaji || n.title.english)) || `#${n.id}`;
    const href = siteInfoHref(n);
    const label = esc(title.slice(0, 42)) + (n.format === "MOVIE" ? " (Movie)" : "");
    return href
      ? `<a class="chip" href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`
      : `<span class="chip">${label}</span>`;
  }).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(name)} — RuriStream</title>
<meta name="description" content="${esc(name)} — anime character profile on RuriStream.">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
         background:linear-gradient(160deg,#0b1220 0%,#0e1730 55%,#0b1220 100%);
         color:#dbe7ff; min-height:100vh; }
  .wrap { max-width:880px; margin:0 auto; padding:32px 20px 48px; }
  .card { background:rgba(20,30,55,.82); border:1px solid #23345f; border-radius:16px;
          overflow:hidden; box-shadow:0 8px 30px rgba(2,8,20,.55); }
  .hero { display:flex; gap:24px; padding:28px; align-items:flex-start; flex-wrap:wrap; }
  .poster { width:200px; max-width:45vw; border-radius:12px; border:1px solid #2c4076;
            box-shadow:0 6px 18px rgba(0,0,0,.45); }
  .idblock { flex:1; min-width:240px; }
  h1 { margin:0 0 6px; font-size:30px; color:#eaf1ff; letter-spacing:.2px; }
  .native { color:#8fa8d8; font-size:15px; margin-bottom:12px; }
  .favs { display:inline-block; background:rgba(99,179,237,.14); color:#63b3ed;
          border:1px solid rgba(99,179,237,.4); padding:3px 12px; border-radius:999px;
          font-size:13px; margin-bottom:14px; }
  .sec { font-size:13px; text-transform:uppercase; letter-spacing:.14em; color:#7f97c9;
         margin:20px 0 8px; }
  .desc { line-height:1.65; font-size:15px; color:#c6d6f5; }
  .spoiler { background:#1b2745; color:transparent; border-radius:4px; cursor:pointer;
             text-shadow:none; transition:color .15s; }
  .spoiler:hover { color:#c6d6f5; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; padding:0 28px 26px; }
  .chip { display:inline-block; background:#16224a; border:1px solid #2c4076; color:#a9c2ee;
          padding:6px 14px; border-radius:999px; font-size:13.5px; text-decoration:none; }
  a.chip:hover { border-color:#63b3ed; color:#eaf1ff; }
  footer { text-align:center; color:#5f75a3; font-size:12.5px; padding-top:18px; }
  footer a { color:#63b3ed; text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="hero">
      <img class="poster" src="${esc(img)}" alt="${esc(name)}" loading="lazy" onerror="this.src='${FALLBACK_IMG}'">
      <div class="idblock">
        <h1>${esc(name)}</h1>
        ${native ? `<div class="native">${esc(native)}</div>` : ""}
        ${favs ? `<span class="favs">${favs} favorites</span>` : ""}
        <div class="sec">About</div>
        <div class="desc">${desc}</div>
      </div>
    </div>
    ${chips ? `<div class="sec" style="padding:0 28px">Appears in</div>
    <div class="chips">${chips}</div>` : ""}
  </div>
  <footer><a href="https://ruristream.vercel.app">RuriStream</a> • character profile • powered by Navi</footer>
</div>
</body>
</html>`;
}

module.exports = async (req, res) => {
  // CORS on every response (public page).
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ status: 405, error: "GET only" }));
    return;
  }

  const p = req.query || {};
  const id = parseInt(p.id, 10);
  if (!Number.isFinite(id) || id <= 0) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ status: 400, error: "Invalid id — usage: /v4/character/{anilist_id}/page" }));
    return;
  }
  const fresh = p.refresh === "1" || p.refresh === "true";

  const key = `char-page:${id}`;
  const hit = cache.lookup(key, cache.TTL_MS_DEFAULT, { fresh });
  if (hit) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=86400");
    res.end(hit.body);
    return;
  }

  try {
    const d = await anilistQuery(CHARACTER_QUERY, { id });
    const c = d.Character;
    if (!c) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Not found — RuriStream</title></head>
<body style="background:#0b1220;color:#dbe7ff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh">
<div style="text-align:center"><div style="font-size:64px;font-weight:700">404</div>
<p style="color:#8fa8d8">That character doesn't exist here.</p>
<a href="https://ruristream.vercel.app" style="color:#63b3ed">Back to RuriStream</a></div></body></html>`);
      return;
    }
    const html = pageHtml(c);
    cache.put(key, html);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=86400");
    res.end(html);
  } catch (e) {
    console.error("[v4/character/page] AniList failed:", e.message);
    // stale copy beats an error page
    const stale = cache.lookup(key, cache.TTL_MS_DEFAULT, {});
    if (stale) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(stale.body);
      return;
    }
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ status: 502, error: "Character data unavailable, try again shortly." }));
  }
};
