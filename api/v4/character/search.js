// GET /api/v4/character/search?q=<name>&perPage=5      (added t247, v2.5.0)
//
// Authed (withAuth) JSON search for characters by name, backed by AniList
// GraphQL. Purpose-built for the RuriStream Navi bot: the character poster
// grid buttons used to link to Kitsu character pages, which 404 ever since
// the kitsu.io -> kitsu.app migration. The scraper returns every hit with a
// ready-to-use `url` pointing at the human-friendly character page
// (/api/v4/character/{id}/page) served by this same project.
//
// Params: q (required, 2..80 chars), perPage (<=5), refresh=1.
// Cache:  exact-key 5-min TTL + s-maxage=300 (edge) + serve-stale-on-error.

const cache = require("../../_lib/cache");
const { jsonRes, cacheKey } = require("../../_lib/http");
const { anilistQuery } = require("../../_lib/backends");
const { withAuth } = require("../../_lib/auth");

const SEARCH_QUERY = `
query ($search: String, $perPage: Int) {
  Page(perPage: $perPage) {
    characters(search: $search, sort: SEARCH_MATCH) {
      id
      name { full native }
      image { large medium }
      favourites
      media(perPage: 2, sort: POPULARITY_DESC) {
        nodes { id title { romaji english } }
      }
    }
  }
}`;

function hostBase(req) {
  const host = (req.headers && (req.headers["x-forwarded-host"] || req.headers.host)) ||
    "anilist-scraper-steel.vercel.app";
  const proto = (req.headers && req.headers["x-forwarded-proto"]) || "https";
  return `${String(proto).split(",")[0].trim()}://${String(host).split(",")[0].trim()}`;
}

const originalHandler = async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return jsonRes(res, 405, { status: 405, error: "GET only" });
  }
  const p = req.query || {};
  const q = String(p.q || "").trim().slice(0, 80);
  if (q.length < 2) {
    return jsonRes(res, 400, { status: 400, error: "Invalid q — usage: /v4/character/search?q=goku&perPage=5" });
  }
  const fresh = p.refresh === "1" || p.refresh === "true";
  const perPage = Math.min(Math.max(1, parseInt(p.perPage, 10) || 3), 5);

  const key = cacheKey("char-search", { q: q.toLowerCase(), perPage });
  const hit = cache.lookup(key, cache.TTL_MS_DEFAULT, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body);
  }

  const base = hostBase(req);
  try {
    const d = await anilistQuery(SEARCH_QUERY, { search: q, perPage });
    const chars = (d.Page && d.Page.characters) || [];
    const data = chars.map((c) => ({
      id: c.id,
      name: { full: (c.name && c.name.full) || null, native: (c.name && c.name.native) || null },
      image: { large: (c.image && c.image.large) || null, medium: (c.image && c.image.medium) || null },
      favourites: c.favourites || 0,
      media: ((c.media && c.media.nodes) || []).map((m) => ({
        id: m.id,
        title: (m.title && (m.title.romaji || m.title.english)) || null,
      })),
      // Human page for link buttons (public, no auth).
      url: `${base}/api/v4/character/${c.id}/page`,
    }));
    const body = {
      request_hash: `request:v4:char-search:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: 300,
      _source: "anilist_api",
      query: q,
      data,
    };
    cache.put(key, body);
    return jsonRes(res, 200, body);
  } catch (e) {
    console.error("[v4/character/search] AniList failed:", e.message);
    return jsonRes(res, 200, {
      request_hash: `request:v4:char-search:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: 0,
      _source: "error",
      _fallback: `anilist failed: ${e.message}`,
      query: q,
      data: [],
    });
  }
};

module.exports = withAuth(originalHandler);
