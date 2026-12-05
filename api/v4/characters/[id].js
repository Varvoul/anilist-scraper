// GET /api/v4/characters/{id} and /api/v4/characters/{id}/pictures  (t257)
//
// Jikan-v4-shaped CHARACTER profile + pictures — FILLS THE GAP: the
// self-hosted Jikan build 400s on /characters, so character images+info ride
// here. {id} = AniList character id (the id handed out by /v4/anime/{id}/
// characters and by /v4/character/{id}/page — same id space).
//
// Official v4 core keys preserved:
//   data: { mal_id, url, images: { jpg: { image_url } }, name, name_kanji,
//           nicknames: [], favorites, about, anime: [{role, anime:{...}}],
//           voices: [{language, person: {anilist_id, url, images, name}}] }
//   pictures: data: [ { images: { jpg: { image_url } } } ]
//             (AniList exposes ONE image per character — the list mirrors the
//              official shape and the meta notes the single-image source.)
//
// AUTH: withAuth. CACHE: exact-key 6h.

const cache = require("../../_lib/cache");
const { jsonRes, cacheKey } = require("../../_lib/http");
const { anilistQuery } = require("../../_lib/backends");
const { withAuth } = require("../../_lib/auth");

const TTL_MS = 6 * 60 * 60 * 1000;

const CHARACTER_QUERY = `
query ($id: Int) {
  Character(id: $id) {
    id
    name { full native alternative first last }
    image { large medium }
    description(asHtml: false)
    favourites
    siteUrl
    media(page: 1, perPage: 12, sort: POPULARITY_DESC) {
      edges {
        characterRole
        node { id idMal title { romaji english userPreferred } coverImage { large } siteUrl format }
        voiceActors(sort: RELEVANCE) { id name { full } image { large } languageV2 }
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

async function fetchCharacter(id) {
  const d = await anilistQuery(CHARACTER_QUERY, { id });
  return d.Character;
}

function buildProfile(c) {
  const name = c.name || {};
  const about = (c.description || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, "").trim() || null;
  const img = (c.image && (c.image.large || c.image.medium)) || null;
  const edges = (c.media && c.media.edges) || [];
  const anime = [];
  const voices = [];
  for (const e of edges) {
    if (e.node) anime.push({ role: e.characterRole || "Main", anime: animeSlim(e.node) });
    for (const va of e.voiceActors || []) {
      voices.push({
        language: va.languageV2 || null,
        person: {
          anilist_id: va.id || null,
          mal_id: va.id || null,
          url: va.id ? `https://anilist.co/staff/${va.id}` : null,
          images: { jpg: { image_url: (va.image && va.image.large) || null } },
          name: (va.name && va.name.full) || null,
        },
      });
    }
  }
  return {
    mal_id: c.id || null, // AniList character id (see meta.note)
    anilist_id: c.id || null,
    url: c.siteUrl || (c.id ? `https://anilist.co/character/${c.id}` : null),
    images: { jpg: { image_url: img } },
    name: name.full || null,
    name_kanji: name.native || null,
    nicknames: name.alternative || [],
    favorites: c.favourites || 0,
    about,
    anime,
    voices,
  };
}

const originalHandler = async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; res.setHeader("Access-Control-Allow-Origin", "*"); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return jsonRes(res, 405, { status: 405, error: "GET only" }); }

  const p = req.query || {};
  const id = parseInt(p.id, 10);
  if (!Number.isFinite(id) || id <= 0) {
    return jsonRes(res, 400, { status: 400, error: "Invalid id — usage: /v4/characters/{anilist_id}[/pictures]" });
  }
  const fresh = p.refresh === "1" || p.refresh === "true";
  const wantPictures = String(p.pictures || "").toLowerCase() === "true";

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k];
  const key = cacheKey(wantPictures ? "character-pictures" : "character", params);
  const hit = cache.lookup(key, TTL_MS, { fresh });
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return jsonRes(res, 200, body, { "Cache-Control": `public, max-age=60, s-maxage=${TTL_MS / 1000}, stale-while-revalidate=86400`, "X-News-Cache": hit.state });
  }

  try {
    const c = await fetchCharacter(id);
    if (!c) return jsonRes(res, 404, { status: 404, error: "Character not found", meta: { id } });
    const img = (c.image && (c.image.large || c.image.medium)) || null;
    let body;
    if (wantPictures) {
      body = {
        request_hash: `request:v4:characters:${id}/pictures:${Date.now()}`,
        request_cached: false,
        request_cache_expiry: TTL_MS / 1000,
        _source: "anilist_api",
        data: img ? [{ images: { jpg: { image_url: img }, webp: { image_url: img } } }] : [],
        meta: {
          ttl_seconds: TTL_MS / 1000,
          served: "FRESH",
          note: "AniList exposes ONE image per character — the pictures list mirrors the official v4 shape with that single entry",
        },
      };
    } else {
      body = {
        request_hash: `request:v4:characters:${id}:${Date.now()}`,
        request_cached: false,
        request_cache_expiry: TTL_MS / 1000,
        _source: "anilist_api",
        data: buildProfile(c),
        meta: {
          ttl_seconds: TTL_MS / 1000,
          served: "FRESH",
          note: "mal_id mirrors the AniList character id — AniList exposes no MAL character ids; anime+voices carry images+info",
        },
      };
    }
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
