"use strict";

// GET /api/v4/anime/search?q=<title>&perPage=1&sfw=true&refresh=1   (t250, v2.5.1)
//
// Authed (withAuth) JSON title search for ANIME, backed by AniList GraphQL
// (SEARCH_MATCH relevance ranking). Purpose-built for the RuriStream Navi bot:
// anime info cards / grids resolve titles here FIRST (fast Vercel edge),
// anilist-my-proxy is the 2nd fallback and Jikan (Render) the 3rd.
//
// Response is jikan-v4-shaped ({ request_hash, ..., pagination, data[] }) so
// consumers can treat it exactly like a Jikan search hit: every entry carries
// mal_id (idMal) for RuriStream watch/info URLs, coverImage as images.jpg/webp,
// episodes, score (0-10), popularity, studios, genres, aired span, season/year
// and synopsis — via the shared transformToV4Format mapper.
//
// Params: q (required, 2..80 chars), perPage (<=5, default 1), sfw (default
// true -> isAdult false), refresh=1 bypasses cache.
// Cache: exact-key 5-min TTL + serve-stale-on-error (shared _lib/cache).

const cache = require("../../_lib/cache");
const { jsonRes, cacheKey } = require("../../_lib/http");
const { anilistQuery } = require("../../_lib/backends");
const { withAuth } = require("../../_lib/auth");
const { transformToV4Format } = require("../../_lib/transform");

const ANIME_SEARCH_QUERY = `
query ($search: String, $perPage: Int, $isAdult: Boolean) {
  Page(perPage: $perPage) {
    pageInfo { total currentPage lastPage hasNextPage perPage }
    media(search: $search, type: ANIME, sort: SEARCH_MATCH, isAdult: $isAdult) {
      id idMal title { romaji english native userPreferred } type format status description(asHtml: false)
      startDate { year month day } endDate { year month day } season seasonYear episodes duration source
      trailer { id site thumbnail } coverImage { extraLarge large medium color } bannerImage
      genres synonyms averageScore meanScore popularity trending favourites
      tags { id name rank isGeneralSpoiler isMediaSpoiler isAdult }
      studios(isMain: true) { nodes { id name isAnimationStudio } }
      nextAiringEpisode { airingAt timeUntilAiring episode } externalLinks { url site type }
      siteUrl isAdult countryOfOrigin
    }
  }
}`;

const originalHandler = async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return jsonRes(res, 405, { status: 405, error: "GET only" });
  }
  const p = req.query || {};
  const q = String(p.q || "").trim().slice(0, 80);
  if (q.length < 2) {
    return jsonRes(res, 400, { status: 400, error: "Invalid q — usage: /v4/anime/search?q=black%20clover&perPage=1" });
  }
  const fresh = p.refresh === "1" || p.refresh === "true";
  const perPage = Math.min(Math.max(1, parseInt(p.perPage, 10) || 1), 5);
  // Navi is a SFW server bot: sfw defaults to TRUE (isAdult false).
  const sfw = p.sfw === undefined || p.sfw === "true" || p.sfw === "1";

  const key = cacheKey("anime-search", { q: q.toLowerCase(), perPage, sfw });
  const hit = cache.lookup(key, cache.TTL_MS_DEFAULT, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body);
  }

  try {
    const d = await anilistQuery(ANIME_SEARCH_QUERY, { search: q, perPage, isAdult: !sfw });
    const page = d.Page || {};
    const media = Array.isArray(page.media) ? page.media : [];
    const data = media.map(transformToV4Format);
    const body = {
      request_hash: `request:v4:anime-search:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: 300,
      _source: "anilist_api",
      query: q,
      pagination: {
        last_visible_page: (page.pageInfo && page.pageInfo.lastPage) || 1,
        has_next_page: !!(page.pageInfo && page.pageInfo.hasNextPage),
        items: {
          count: data.length,
          total: (page.pageInfo && page.pageInfo.total) || data.length,
          per_page: perPage,
        },
      },
      data,
    };
    cache.put(key, body);
    return jsonRes(res, 200, body);
  } catch (e) {
    console.error("[v4/anime/search] AniList failed:", e.message);
    // Never cache error bodies. Empty data array = "no hit" for consumers.
    return jsonRes(res, 200, {
      request_hash: `request:v4:anime-search:${Date.now()}`,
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
