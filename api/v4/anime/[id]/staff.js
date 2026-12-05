// GET /api/v4/anime/{id}/staff                           (added t257, v2.6.0)
//
// Jikan-v4-shaped staff listing for one anime — FILLS THE GAP: the owner's
// self-hosted Jikan build does not serve /anime/{id}/staff (400s), so this
// endpoint provides it in the exact official v4 shape:
//   { pagination, data: [{ mal_id, url, images: { jpg: { image_url } }, name, positions: [] }] }
//
// Data comes from AniList Media.staff (roles = positions). The id is the SAME
// id space as every other /v4/anime route (AniList id or MAL id resolved
// upstream by AniList when a MAL id is passed — AniList natively matches id).
// mal_id carries the AniList staff id (documented in meta.note) because
// AniList exposes no MAL person ids.
//
// AUTH: withAuth. CACHE: exact-key 6h (staff listings are near-static).

const cache = require("../../../_lib/cache");
const { jsonRes, cacheKey } = require("../../../_lib/http");
const { anilistQuery } = require("../../../_lib/backends");
const { withAuth } = require("../../../_lib/auth");

const TTL_MS = 6 * 60 * 60 * 1000; // 6 h — staff credits rarely change

const STAFF_QUERY = `
query ($id: Int, $page: Int, $perPage: Int) {
  Media(id: $id, type: ANIME) {
    id
    idMal
    title { romaji english userPreferred }
    staff(page: $page, perPage: $perPage, sort: [RELEVANCE]) {
      pageInfo { hasNextPage }
      edges {
        role
        node {
          id
          name { full native }
          image { large medium }
          description(asHtml: false)
        }
      }
    }
  }
}`;

const originalHandler = async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; res.setHeader("Access-Control-Allow-Origin", "*"); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return jsonRes(res, 405, { status: 405, error: "GET only" }); }

  const p = req.query || {};
  const id = parseInt(p.id, 10);
  if (!Number.isFinite(id) || id <= 0) {
    return jsonRes(res, 400, { status: 400, error: "Invalid id — usage: /v4/anime/{id}/staff?page=1&perPage=25" });
  }
  const fresh = p.refresh === "1" || p.refresh === "true";
  const page = Math.max(1, parseInt(p.page, 10) || 1);
  const perPage = Math.min(Math.max(1, parseInt(p.perPage, 10) || 25), 50);

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k];
  const key = cacheKey("staff", params);
  const hit = cache.lookup(key, TTL_MS, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_MS / 1000}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
  }

  try {
    const d = await anilistQuery(STAFF_QUERY, { id, page, perPage });
    const media = d.Media;
    if (!media) return jsonRes(res, 404, { status: 404, error: "Anime not found", meta: { id } });
    const edges = (media.staff && media.staff.edges) || [];
    const data = edges.map((e) => ({
      mal_id: (e.node && e.node.id) || null, // AniList staff id (see meta.note)
      anilist_id: (e.node && e.node.id) || null,
      url: e.node && e.node.id ? `https://anilist.co/staff/${e.node.id}` : null,
      images: { jpg: { image_url: (e.node && e.node.image && (e.node.image.large || e.node.image.medium)) || null } },
      name: (e.node && e.node.name && e.node.name.full) || null,
      native_name: (e.node && e.node.name && e.node.name.native) || null,
      positions: e.role ? [e.role.replace(/([a-z])([A-Z])/g, "$1 $2")] : [],
    }));
    const body = {
      request_hash: `request:v4:anime:${id}/staff:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: TTL_MS / 1000,
      _source: "anilist_api",
      pagination: {
        last_visible_page: page,
        has_next_page: !!((media.staff && media.staff.pageInfo && media.staff.pageInfo.hasNextPage)),
        current_page: page,
        items: { count: data.length, total: null },
        per_page: perPage,
      },
      data,
      meta: {
        anime: { id: media.id, id_mal: media.idMal, title: media.title },
        ttl_seconds: TTL_MS / 1000,
        served: "FRESH",
        note: "mal_id mirrors the AniList staff id (AniList exposes no MAL person ids)",
      },
    };
    cache.put(key, body, TTL_MS);
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_MS / 1000}, stale-while-revalidate=86400`, "X-News-Cache": "MISS" });
  } catch (e) {
    const stale = cache.lookup(key, 365 * 24 * 3600 * 1000, {});
    if (stale && stale.body) {
      return jsonRes(res, 200, { ...stale.body, request_cached: true, _stale: true, _error: String(e.message || e) }, { "Cache-Control": "no-store", "X-News-Cache": "STALE-ERROR" });
    }
    return jsonRes(res, 502, { status: 502, error: String(e.message || e) });
  }
};

module.exports = withAuth(originalHandler);
