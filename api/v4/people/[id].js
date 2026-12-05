// GET /api/v4/people/{id}                                (added t257, v2.6.0)
//
// Jikan-v4-shaped person (voice actor / staff member) profile — FILLS THE GAP:
// the self-hosted Jikan build has no /people or /characters endpoints, so
// voice-cast profiles ride here. {id} = AniList staff/VA id (the id handed out
// by /v4/anime/{id}/characters voice_actors[].person id).
//
// Official v4 shape (core keys preserved):
//   data: { mal_id, url, images: { jpg: { image_url } }, website_url, name,
//           given_name, family_name, alternate_names: [], about }
// ?with=works adds:
//   voice_roles: [{ language, character { anilist_id, url, images, name }, anime { mal_id, anilist_id, url, image, title } }]
//   staff_roles: [{ position, anime {...} }]
//   meta.card      — the fields the Navi news cards render.
//
// AUTH: withAuth. CACHE: exact-key 6h.

const cache = require("../../_lib/cache");
const { jsonRes, cacheKey } = require("../../_lib/http");
const { anilistQuery } = require("../../_lib/backends");
const { withAuth } = require("../../_lib/auth");

const TTL_MS = 6 * 60 * 60 * 1000;

const PERSON_QUERY = `
query ($id: Int) {
  Staff(id: $id) {
    id
    name { full native alternative first last }
    image { large medium }
    description(asHtml: false)
    favourites
    siteUrl
    language
    characterMedia(page: 1, perPage: 24, sort: [POPULARITY_DESC]) {
      edges {
        characterRole
        character { id name { full } image { large } }
        node { id idMal title { romaji english userPreferred } coverImage { large } siteUrl format }
      }
    }
    staffMedia(page: 1, perPage: 24, sort: [POPULARITY_DESC]) {
      edges {
        staffRole
        node { id idMal title { romaji english userPreferred } coverImage { large } siteUrl format }
      }
    }
  }
}`;

function animeSlim(n) {
  return n ? {
    mal_id: n.idMal || null,
    anilist_id: n.id || null,
    url: n.siteUrl || (n.id ? `https://anilist.co/anime/${n.id}` : null),
    image: (n.coverImage && n.coverImage.large) || null,
    title: (n.title && (n.title.userPreferred || n.title.romaji || n.title.english)) || null,
    format: n.format || null,
  } : null;
}

const originalHandler = async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; res.setHeader("Access-Control-Allow-Origin", "*"); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return jsonRes(res, 405, { status: 405, error: "GET only" }); }

  const p = req.query || {};
  const id = parseInt(p.id, 10);
  if (!Number.isFinite(id) || id <= 0) {
    return jsonRes(res, 400, { status: 400, error: "Invalid id — usage: /v4/people/{anilist_id}?with=works" });
  }
  const fresh = p.refresh === "1" || p.refresh === "true";
  const withWorks = p.with === "works";

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k];
  const key = cacheKey("people", params);
  const hit = cache.lookup(key, TTL_MS, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_MS / 1000}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
  }

  try {
    const d = await anilistQuery(PERSON_QUERY, { id });
    const s = d.Staff;
    if (!s) return jsonRes(res, 404, { status: 404, error: "Person not found", meta: { id } });
    const name = s.name || {};
    const about = (s.description || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, "").trim() || null;
    const data = {
      mal_id: s.id || null, // AniList staff id (see meta.note)
      anilist_id: s.id || null,
      url: s.siteUrl || (s.id ? `https://anilist.co/staff/${s.id}` : null),
      images: { jpg: { image_url: (s.image && (s.image.large || s.image.medium)) || null } },
      website_url: s.siteUrl || null,
      name: name.full || null,
      given_name: name.first || null,
      family_name: name.last || null,
      native_name: name.native || null,
      alternate_names: name.alternative || [],
      language: s.language || null,
      favorites: s.favourites || 0,
      about,
    };
    if (withWorks) {
      const cm = (s.characterMedia && s.characterMedia.edges) || [];
      const sm = (s.staffMedia && s.staffMedia.edges) || [];
      data.voice_roles = cm.map((e) => ({
        language: null, // AniList does not expose the dub language per edge here
        character: e.character ? {
          anilist_id: e.character.id,
          url: e.character.id ? `https://anilist.co/character/${e.character.id}` : null,
          images: { jpg: { image_url: (e.character.image && e.character.image.large) || null } },
          name: (e.character.name && e.character.name.full) || null,
        } : null,
        role: e.characterRole || null,
        anime: animeSlim(e.node),
      })).filter((x) => x.anime);
      data.staff_roles = sm.map((e) => ({
        position: e.staffRole ? [String(e.staffRole).replace(/([a-z])([A-Z])/g, "$1 $2")] : [],
        anime: animeSlim(e.node),
      })).filter((x) => x.anime);
    }
    const body = {
      request_hash: `request:v4:people:${id}:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: TTL_MS / 1000,
      _source: "anilist_api",
      data,
      meta: {
        ttl_seconds: TTL_MS / 1000,
        served: "FRESH",
        note: "mal_id mirrors the AniList staff id — AniList exposes no MAL person ids; voice_roles carry the anime they work on",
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
