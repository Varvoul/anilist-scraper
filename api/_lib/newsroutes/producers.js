// GET /api/v4/producers and /api/v4/producers/{id}       (added t257, v2.6.0)
//
// Jikan-v4-shaped STUDIO (producer) listing + detail — FILLS THE GAP: the
// self-hosted Jikan build 400s on /producers, so studio news/profiles ride
// here. Data = AniList Studio.
//
// LIST  (no {id}): default sort = most-favourited studios; ?q= searches;
//                  ?perPage<=25, ?page. Shape: { pagination, data: [{ mal_id,
//                  url, images: { jpg: { image_url } }, titles: {}, established,
//                  about, favourites, is_animation_studio }] }
// DETAIL (?with=anime, default on): adds anime: { data: [slim jikan media] }
//                  for the studio's works ("anime studio" news kind).
//
// AUTH: withAuth. CACHE: exact-key — list 2h, detail 6h.

const cache = require("../cache");
const { jsonRes, cacheKey } = require("../http");
const { anilistQuery } = require("../backends");
const { transformToV4Format } = require("../transform");

const TTL_LIST = 2 * 60 * 60 * 1000;
const TTL_DETAIL = 6 * 60 * 60 * 1000;

const STUDIO_LIST_QUERY = `
query ($page: Int, $perPage: Int, $search: String, $sort: [StudioSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    studios(search: $search, sort: $sort) {
      id
      name
      isAnimationStudio
      favourites
      siteUrl
    }
  }
}`;

const STUDIO_DETAIL_QUERY = `
query ($id: Int, $page: Int, $perPage: Int) {
  Studio(id: $id) {
    id
    name
    isAnimationStudio
    favourites
    siteUrl
    media(page: $page, perPage: $perPage, sort: POPULARITY_DESC) {
      pageInfo { hasNextPage }
      edges {
        isMainStudio
        node {
          id idMal title { romaji english native userPreferred } type format status description(asHtml: false)
          startDate { year month day } endDate { year month day } season seasonYear episodes duration source
          coverImage { extraLarge large medium color } bannerImage
          genres averageScore meanScore popularity favourites
          studios(isMain: true) { nodes { id name } }
          nextAiringEpisode { airingAt timeUntilAiring episode } externalLinks { url site type }
          siteUrl isAdult
        }
      }
    }
  }
}`;

function studioToItem(s) {
  return {
    name: s.name || null,
    mal_id: s.id || null, // AniList studio id (see meta.note)
    anilist_id: s.id || null,
    url: s.siteUrl || (s.id ? `https://anilist.co/studio/${s.id}` : null),
    images: { jpg: { image_url: null } }, // AniList Studio has no logo field
    titles: {},
    established: null,
    about: null,
    favourites: s.favourites || 0,
    is_animation_studio: s.isAnimationStudio !== false,
  };
}

const originalHandler = async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; res.setHeader("Access-Control-Allow-Origin", "*"); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return jsonRes(res, 405, { status: 405, error: "GET only" }); }

  const p = req.query || {};
  const fresh = p.refresh === "1" || p.refresh === "true";
  const page = Math.max(1, parseInt(p.page, 10) || 1);
  const perPage = Math.min(Math.max(1, parseInt(p.perPage, 10) || 25), 25);
  const q = (p.q || p.search || "").trim();
  const withAnime = p.anime !== "0" && p.anime !== "false";

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k];

  // ── DETAIL: /producers/{id} (Vercel passes the dynamic segment as req.query.id)
  if (p.id && /^\d+$/.test(String(p.id))) {
    const sid = parseInt(p.id, 10);
    const key = cacheKey("producer-detail", params);
    const hit = cache.lookup(key, TTL_DETAIL, { fresh });
    if (hit) {
      const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
      return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_DETAIL / 1000}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
    }
    try {
      const d = await anilistQuery(STUDIO_DETAIL_QUERY, { id: sid, page, perPage });
      const s = d.Studio;
      if (!s) return jsonRes(res, 404, { status: 404, error: "Studio not found", meta: { id: sid } });
      const edges = ((s.media && s.media.edges) || []).filter((e, i, arr) =>
        arr.findIndex((x) => x.node && e.node && x.node.id === e.node.id) === i);
      const media = edges.map((e) => ({ ...transformToV4Format(e.node), _main_studio: !!e.isMainStudio }));
      const item = studioToItem(s);
      item.anime = {
        page,
        per_page: perPage,
        has_next_page: !!((s.media && s.media.pageInfo && s.media.pageInfo.hasNextPage)),
        data: media,
      };
      const body = {
        request_hash: `request:v4:producers:${sid}:${Date.now()}`,
        request_cached: false,
        request_cache_expiry: TTL_DETAIL / 1000,
        _source: "anilist_api",
        data: item,
        meta: {
          ttl_seconds: TTL_DETAIL / 1000,
          served: "FRESH",
          note: "mal_id mirrors the AniList studio id — AniList exposes no MAL producer ids; anime.data carries the studio's works",
        },
      };
      cache.put(key, body, TTL_DETAIL);
      return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_DETAIL / 1000}, stale-while-revalidate=86400`, "X-News-Cache": "MISS" });
    } catch (e) {
      const stale = cache.lookup(key, 365 * 24 * 3600 * 1000, {});
      if (stale && stale.body) {
        return jsonRes(res, 200, { ...stale.body, request_cached: true, _stale: true, _error: String(e.message || e) }, { "Cache-Control": "no-store", "X-News-Cache": "STALE-ERROR" });
      }
      return jsonRes(res, 502, { status: 502, error: String(e.message || e) });
    }
  }

  // ── LIST: /producers
  const key = cacheKey("producer-list", params);
  const hit = cache.lookup(key, TTL_LIST, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_LIST / 1000}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
  }
  try {
    const d = await anilistQuery(STUDIO_LIST_QUERY, {
      page, perPage, search: q || undefined,
      sort: q ? ["SEARCH_MATCH"] : ["FAVOURITES_DESC"],
    });
    const studios = d.Page.studios || [];
    const data = studios.map(studioToItem);
    const body = {
      request_hash: `request:v4:producers:list:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: TTL_LIST / 1000,
      _source: "anilist_api",
      pagination: {
        last_visible_page: d.Page.pageInfo && d.Page.pageInfo.hasNextPage ? page + 1 : page,
        has_next_page: !!(d.Page.pageInfo && d.Page.pageInfo.hasNextPage),
        current_page: page,
        items: { count: data.length, total: null },
        per_page: perPage,
      },
      data,
      meta: {
        query: q || null,
        ttl_seconds: TTL_LIST / 1000,
        served: "FRESH",
        note: "default sort = most-favourited studios; ?q= searches; ?anime=0 skips per-studio work lists",
      },
    };
    cache.put(key, body, TTL_LIST);
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_LIST / 1000}, stale-while-revalidate=86400`, "X-News-Cache": "MISS" });
  } catch (e) {
    const stale = cache.lookup(key, 365 * 24 * 3600 * 1000, {});
    if (stale && stale.body) {
      return jsonRes(res, 200, { ...stale.body, request_cached: true, _stale: true, _error: String(e.message || e) }, { "Cache-Control": "no-store", "X-News-Cache": "STALE-ERROR" });
    }
    return jsonRes(res, 502, { status: 502, error: String(e.message || e) });
  }
};

module.exports = originalHandler; // NEWSROUTE: raw handler — the anime.js gateway applies withAuth once
