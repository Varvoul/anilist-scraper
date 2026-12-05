// GET /api/v4/news                                       (added t257, v2.6.0)
//
// AGGREGATED NEWS FEED in jikan-v4 response shape. Wraps the shared
// _lib/news-core.cjs collector (identical file deployed to anilist-my-proxy
// and anilist-koto-graphql — the Navi bot walks scraper -> proxy -> koto for
// news exactly like its anime chain).
//
// Types: breaking | threads | discussion | episode | new | upcoming | airing |
//        reviews | all  (see news-core.cjs header for source mapping)
//
// Params: type (default "all"), page (1), per (<=25; "all" ignores), id
//         (optional anime id — adds a per-title reviews leg to type=reviews),
//         refresh=1.
//
// AUTH:   withAuth (X-Proxy-Key + /p/<secret>/) — same as every other route.
// CACHE:  EXACT-KEY (endpoint + full sorted query incl. pagination) with
//         PER-TYPE TTL — breaking/episode 30m, threads/discussion 1h,
//         new/upcoming 1h, airing 15m, reviews 2h, all 30m. Any single param
//         change = different key = guaranteed fresh upstream fetch. CDN
//         s-maxage mirrors the TTL. ?refresh=1 bypasses both layers.

const cache = require("../cache");
const { jsonRes, cacheKey } = require("../http");
const newsCore = require("../news-core.cjs");

const VALID = new Set(Object.keys(newsCore.TTL));

const originalHandler = async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; res.setHeader("Access-Control-Allow-Origin", "*"); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return jsonRes(res, 405, { status: 405, error: "GET only" }); }

  const p = req.query || {};
  const fresh = p.refresh === "1" || p.refresh === "true";
  const type = String(p.type || "all").toLowerCase();
  if (!VALID.has(type)) {
    return jsonRes(res, 400, { status: 400, error: `unknown type "${type}" — valid: ${[...VALID].join(", ")}` });
  }

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k]; // every param in the key
  const key = cacheKey("news", params);
  const ttlMs = newsCore.TTL[type] || newsCore.TTL.all;
  const smax = newsCore.SMAX[type] || newsCore.SMAX.all;

  const hit = cache.lookup(key, ttlMs, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${smax}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
  }

  try {
    const r = await newsCore.collectNews(type, { page: p.page, per: p.per, id: p.id });
    const body = {
      request_hash: `request:v4:news:${type}:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: Math.floor(ttlMs / 1000),
      _source: "news-core/anilist+rss",
      pagination: {
        last_visible_page: r.has_next ? r.page + 1 : r.page,
        has_next_page: !!r.has_next,
        current_page: r.page,
        items: { count: (r.items || []).length, total: null },
        per_page: type === "all" ? null : r.per,
      },
      data: r.items !== undefined ? r.items : r.sections,
      meta: {
        type,
        generated_at: new Date().toISOString(),
        ttl_seconds: Math.floor(ttlMs / 1000),
        served: "FRESH",
        sources: r.sources || [],
        note: "exact-key cache: any param/filter/pagination change forces a fresh fetch",
      },
    };
    cache.put(key, body, ttlMs);
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${smax}, stale-while-revalidate=86400`, "X-News-Cache": "MISS" });
  } catch (e) {
    // serve-stale-on-error: a cached copy (even expired) beats a hard failure
    const stale = cache.lookup(key, 365 * 24 * 3600 * 1000, {});
    if (stale && stale.body) {
      const body = { ...stale.body, request_cached: true, _stale: true, _error: String(e.message || e) };
      return jsonRes(res, 200, body, { "Cache-Control": "no-store", "X-News-Cache": "STALE-ERROR" });
    }
    return jsonRes(res, 502, { status: 502, error: String(e.message || e), meta: { type, served: "ERROR" } });
  }
};

module.exports = originalHandler; // NEWSROUTE: raw handler — the anime.js gateway applies withAuth once
