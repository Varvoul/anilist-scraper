"use strict";
// news-core.cjs — SHARED news-aggregation core (t257). Zero dependencies:
// global fetch only. Deployed verbatim into THREE vercel projects that the
// Navi bot already uses — anilist-scraper (/v4/news), anilist-my-proxy
// (/api/news), anilist-koto-graphql (/api/news) — each project wraps it with
// its OWN auth layer (X-Proxy-Key + /p/<secret>/) and its OWN exact-key cache.
//
// TYPES (one per kind of "news"):
//   breaking   — RSS industry news (Crunchyroll News, MAL News, ANN, Anime
//                Corner, Tokyo Otaku Mode). Sources that refuse (403/blocked
//                egress) are skipped gracefully — the item list still builds
//                from the sources that answered.
//   threads    — AniList community threads, category NEWS (site + industry
//                announcements), newest first.
//   discussion — AniList threads, category SERIES_DISCUSSION (anime
//                discussion).
//   episode    — episode discussion: Reddit r/anime (+ AutoLovepon) RSS first,
//                AniList "episode discussion" thread search as the fallback.
//   new        — media newly ADDED to AniList (Media sort ID_DESC).
//   upcoming   — not-yet-released anime sorted by START_DATE_DESC.
//   airing     — airing schedule for the next 7 days (AiringSchedule, TIME).
//   reviews    — review-flavoured threads (search "review") + RSS titles
//                matching review/ranking; optional &id= adds the per-title
//                self-hosted Jikan /reviews when that build has data.
//   all        — every section at once (the weekly-digest shape).
//
// EXACT-KEY CACHE CONTRACT (owner mandate): the wrapper builds the cache key
// from the FULL endpoint path + every query param (sorted). Any param/filter/
// pagination difference = different key = guaranteed fresh upstream fetch.
// The core is stateless per call; per-type TTLs are exported so wrappers and
// responses agree on them.
//
// Every source failure is CONTAINED: a dead RSS feed or a throttled AniList
// section degrades that section to [] and never fails the whole response.

const ANILIST_URL = "https://graphql.anilist.co";
const UA = "RuriStream-News/1.0 (+anilist proxies; t257)";
const SITE_BASE = "https://ruristream.vercel.app";
const JIKAN_SELF = "https://jikan-api-bohb.onrender.com/v4";

// Per-type cache TTL (ms) — owner asked the tier to be decided per cache type.
const TTL = {
  breaking: 30 * 60 * 1000,   // RSS: 30 min (owner's architecture note: 15-30 min)
  threads: 60 * 60 * 1000,    // community threads: 1 h
  discussion: 60 * 60 * 1000,
  episode: 30 * 60 * 1000,    // episode threads: 30 min
  new: 60 * 60 * 1000,        // newly-added DB entries: 1 h
  upcoming: 60 * 60 * 1000,
  airing: 15 * 60 * 1000,     // airing schedule: 15 min (time-sensitive)
  reviews: 2 * 60 * 60 * 1000,
  all: 30 * 60 * 1000,
};

// CDN mirror of the same TTLs (s-maxage) so Vercel's edge adds a second layer.
const SMAX = { breaking: 1800, threads: 3600, discussion: 3600, episode: 1800,
               new: 3600, upcoming: 3600, airing: 900, reviews: 7200, all: 1800 };

const RSS_SOURCES = {
  crunchyroll: { url: "https://www.crunchyroll.com/newsrss", label: "Crunchyroll News" },
  malnews:     { url: "https://myanimelist.net/rss/news.xml", label: "MyAnimeList News" },
  ann:         { url: "https://www.animenewsnetwork.com/all/rss.xml", label: "Anime News Network" },
  animecorner: { url: "https://animecorner.me/feed/", label: "Anime Corner" },
  otakumode:   { url: "https://otakumode.com/news/rss", label: "Tokyo Otaku Mode" },
  reddit:      { url: "https://www.reddit.com/r/anime/.rss", label: "r/anime" },
  autolovepon: { url: "https://www.reddit.com/user/AutoLovepon/.rss", label: "r/anime (AutoLovepon)" },
};

function fetchTimeout(url, init = {}, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(t));
}

async function anilistQuery(query, variables, ms = 11000) {
  const r = await fetchTimeout(ANILIST_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
    body: JSON.stringify({ query, variables }),
  }, ms);
  if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error(j.errors[0].message);
  if (!j.data) throw new Error("AniList empty data");
  return j.data;
}

// ── tolerant RSS/Atom parsing (no deps) ──────────────────────────────────────
function decodeEntities(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
function cdataOrText(s) {
  if (!s) return "";
  const cd = s.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  return decodeEntities(cd ? cd[1] : s).trim();
}
function stripHtml(s) {
  return decodeEntities(String(s || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ").trim();
}
function firstTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? m[1] : "";
}
function parseDate(s) {
  if (!s) return null;
  const d = new Date(cdataOrText(s));
  return isNaN(d.getTime()) ? null : d.toISOString();
}
function firstImage(block) {
  // media:content url / media:thumbnail / enclosure / <image><url>
  for (const [tag, attr] of [["media:content", "url"], ["media:thumbnail", "url"], ["enclosure", "url"]]) {
    const m = block.match(new RegExp(`<${tag}[^>]*\\b${attr}="([^"]+)"`, "i"));
    if (m && /image|jpg|jpeg|png|webp/i.test(m[1])) return m[1];
  }
  const m = block.match(/<img[^>]+src="([^"]+)"/i);
  if (m) return m[1];
  const im = block.match(/<image>(?:[\s\S]*?)<url>([\s\S]*?)<\/url>/i);
  if (im) return cdataOrText(im[1]);
  return null;
}
/** Parse an RSS2 or Atom feed body into uniform items. */
function parseFeed(xml, sourceLabel) {
  const items = [];
  const itemBlocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  for (const b of itemBlocks) {
    const title = cdataOrText(firstTag(b, "title"));
    const link = cdataOrText(firstTag(b, "link")) ||
      (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
    if (!title || !/^https?:\/\//i.test(link)) continue;
    items.push({
      title,
      url: link,
      source: cdataOrText(firstTag(b, "source")) || sourceLabel,
      published_at: parseDate(firstTag(b, "pubDate")) || parseDate(firstTag(b, "dc:date")) ||
        parseDate(firstTag(b, "published")) || parseDate(firstTag(b, "updated")),
      image: firstImage(b),
      excerpt: stripHtml(firstTag(b, "description") || firstTag(b, "content")).slice(0, 220),
      kind: "rss",
    });
  }
  if (items.length) return items;
  const entryBlocks = xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of entryBlocks) {
    const title = cdataOrText(firstTag(b, "title"));
    const link = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
    if (!title || !/^https?:\/\//i.test(link)) continue;
    items.push({
      title,
      url: link,
      source: sourceLabel,
      published_at: parseDate(firstTag(b, "published")) || parseDate(firstTag(b, "updated")),
      image: firstImage(b),
      excerpt: stripHtml(firstTag(b, "summary") || firstTag(b, "content")).slice(0, 220),
      kind: "rss",
    });
  }
  return items;
}

async function fetchRss(name, conf, ms = 9000) {
  try {
    const r = await fetchTimeout(conf.url, {
      headers: { "User-Agent": UA, Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" },
      redirect: "follow",
    }, ms);
    if (!r.ok) return { source: name, label: conf.label, ok: false, status: r.status, items: [] };
    const xml = await r.text();
    return { source: name, label: conf.label, ok: true, status: r.status, items: parseFeed(xml, conf.label) };
  } catch (e) {
    return { source: name, label: conf.label, ok: false, status: 0, error: String(e.message || e), items: [] };
  }
}

/** Fetch the named RSS sources in parallel; dead sources are reported, not thrown. */
async function fetchRssBatch(names, ms = 9000) {
  const results = await Promise.all(names.map((n) => fetchRss(n, RSS_SOURCES[n], ms)));
  return {
    results,
    items: results.flatMap((r) => r.items),
    sources: results.map((r) => ({ source: r.source, label: r.label, ok: r.ok, status: r.status, items: r.items.length })),
  };
}

// ── AniList collectors ───────────────────────────────────────────────────────
const MEDIA_SLIM = `
  id idMal
  title { romaji english native userPreferred }
  description(asHtml: false)
  coverImage { extraLarge large medium color }
  bannerImage
  episodes duration averageScore meanScore favourites popularity
  format status season seasonYear
  startDate { year month day }
  genres
  studios(isMain: true) { nodes { id name } }
  nextAiringEpisode { airingAt timeUntilAiring episode }
  siteUrl
  isAdult
`;

// NOTE (schema reality check, live-probed t257): AniList's Page.threads has NO
// category/search-enum argument — only `search` (String) + `sort`. Category
// filtering is a POST-FILTER on thread.categories[].name. Live names sampled:
//   "Anime", "Release Discussion" (= episode discussions), "Manga", "News",
//   "Site Announcements", "General", "Recommendations", "Music", "Events"...
const THREADS_QUERY = `
query ($page: Int, $perPage: Int, $search: String, $sort: [ThreadSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    threads(search: $search, sort: $sort) {
      id title body(asHtml: false) createdAt replyCount viewCount isSticky
      user { name avatar { large } }
      categories { id name }
      mediaCategories { id title { romaji userPreferred } coverImage { large } }
    }
  }
}`;

const NEW_MEDIA_QUERY = `
query ($page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    media(type: ANIME, sort: ID_DESC, isAdult: false) {
      ...mediaSlim
    }
  }
}
fragment mediaSlim on Media { ${MEDIA_SLIM} }`;

const UPCOMING_QUERY = `
query ($page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    media(type: ANIME, status: NOT_YET_RELEASED, sort: START_DATE_DESC, isAdult: false) {
      ...mediaSlim
    }
  }
}
fragment mediaSlim on Media { ${MEDIA_SLIM} }`;

const AIRING_QUERY = `
query ($now: Int, $later: Int, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $now, airingAt_lesser: $later, sort: TIME) {
      airingAt episode timeUntilAiring
      media { id idMal title { romaji english native userPreferred }
        coverImage { extraLarge large medium color } format status siteUrl isAdult }
    }
  }
}`;

function fnum(media) {
  return (media && (media.averageScore || media.meanScore)) ? Math.round(media.averageScore || media.meanScore) / 10 : null;
}
function mediaToItem(m, kind) {
  const t = (m && m.title) || {};
  const img = m && m.coverImage && (m.coverImage.extraLarge || m.coverImage.large || m.coverImage.medium) || null;
  const sd = m && m.startDate && m.startDate.year
    ? { year: m.startDate.year, month: m.startDate.month, day: m.startDate.day } : null;
  return {
    kind,
    mal_id: (m && m.idMal) || null,
    anilist_id: (m && m.id) || null,
    title: t.userPreferred || t.romaji || t.english || t.native || "(untitled)",
    url: (m && m.siteUrl) || (m && m.id ? `https://anilist.co/anime/${m.id}` : SITE_BASE),
    site_url: m && m.id ? `${SITE_BASE}/anime/${m.id}` : SITE_BASE,
    image: img && !img.includes("default") ? img : null,
    excerpt: stripHtml(m && m.description).slice(0, 220) || null,
    format: (m && m.format) || null,
    status: (m && m.status) || null,
    season: (m && m.season) || null,
    season_year: (m && m.seasonYear) || null,
    start_date: sd,
    episodes: (m && m.episodes) || null,
    score: fnum(m),
    genres: (m && m.genres) || [],
    studio: (m && m.studios && m.studios.nodes[0] && m.studios.nodes[0].name) || null,
    next_episode: (m && m.nextAiringEpisode && m.nextAiringEpisode.episode) || null,
    next_airing_at: (m && m.nextAiringEpisode && m.nextAiringEpisode.airingAt) || null,
    is_adult: !!(m && m.isAdult),
  };
}
function threadToItem(th, kind) {
  const strip = stripHtml(th.body || "").slice(0, 220);
  const mcat = (th.mediaCategories || [])[0] || null;
  return {
    kind,
    thread_id: th.id || null,
    title: th.title || "(untitled thread)",
    url: th.id ? `https://anilist.co/forum/thread/${th.id}` : null,
    author: (th.user && th.user.name) || null,
    author_avatar: (th.user && th.user.avatar && th.user.avatar.large) || null,
    image: (mcat && mcat.coverImage && mcat.coverImage.large) ||
      (th.user && th.user.avatar && th.user.avatar.large) || null,
    excerpt: strip || null,
    categories: (th.categories || []).map((c) => c.name).slice(0, 5),
    media: (th.mediaCategories || []).slice(0, 3).map((m) => ({
      id: m.id, title: (m.title && (m.title.userPreferred || m.title.romaji)) || null,
    })),
    replies: th.replyCount || 0,
    views: th.viewCount || 0,
    sticky: !!th.isSticky,
    published_at: th.createdAt ? new Date(th.createdAt * 1000).toISOString() : null,
    source: "AniList",
  };
}

// Pool-fetch recent threads and post-filter by category name (the API cannot
// filter by category server-side). Pools are fetched newest-first; `pages`
// controls how deep the pool goes so filtered lists stay non-empty.
async function collectThreadsFiltered(kind, categoryNames, page, per, opts = {}) {
  const poolPer = 50;
  const pages = Math.max(1, Math.min(opts.poolPages || 2, 4));
  const results = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      anilistQuery(THREADS_QUERY, { page: i + 1, perPage: poolPer, sort: ["ID_DESC"] })
        .then((d) => (d.Page.threads || []))
        .catch(() => [])));
  let pool = results.flat();
  if (opts.search) {
    // search-armed pool for review-type discovery (server-side SEARCH_MATCH)
    try {
      const s = await anilistQuery(THREADS_QUERY, { page: 1, perPage: poolPer, search: opts.search, sort: ["SEARCH_MATCH"] });
      pool = s.Page.threads.concat(pool);
    } catch (e) { /* pool stays as-is */ }
  }
  const cats = categoryNames.map((c) => c.toLowerCase());
  const excl = (opts.exclude || []).map((c) => c.toLowerCase());
  const filtered = pool.filter((t) => {
    const names = (t.categories || []).map((c) => String(c.name).toLowerCase());
    if (excl.length && names.some((n) => excl.includes(n))) return false; // e.g. episode threads leaking into discussion
    return names.some((n) => cats.includes(n));
  });
  const seen = new Set();
  const uniq = filtered.filter((t) => !seen.has(t.id) && seen.add(t.id));
  return {
    items: uniq.slice((page - 1) * per, page * per).map((t) => threadToItem(t, kind)),
    has_next: uniq.length > page * per,
    pool: pool.length,
  };
}

async function collectMedia(kind, queryName, page, per) {
  const q = queryName === "new" ? NEW_MEDIA_QUERY : UPCOMING_QUERY;
  const d = await anilistQuery(q, { page, perPage: Math.min(per, 50) });
  const p = d.Page.pageInfo || {};
  return { items: (d.Page.media || []).map((m) => mediaToItem(m, kind)), has_next: !!p.hasNextPage };
}

async function collectAiring(page, per, days = 7) {
  const now = Math.floor(Date.now() / 1000);
  const d = await anilistQuery(AIRING_QUERY, {
    now, later: now + days * 86400, page, perPage: Math.min(per, 50),
  });
  const p = d.Page.pageInfo || {};
  const items = (d.Page.airingSchedules || []).map((s) => ({
    ...mediaToItem(s.media, "airing"),
    episode: s.episode,
    airing_at: s.airingAt ? new Date(s.airingAt * 1000).toISOString() : null,
    time_until: s.timeUntilAiring || null,
  })).filter((x) => x.anilist_id && !x.is_adult);
  return { items, has_next: !!p.hasNextPage };
}

function titleLike(s, words) {
  const t = String(s || "").toLowerCase();
  return words.some((w) => t.includes(w));
}

async function collectBreaking(page, per) {
  const { items, sources } = await fetchRssBatch(["crunchyroll", "malnews", "ann", "animecorner", "otakumode"]);
  const sorted = items.sort((a, b) => (b.published_at || "").localeCompare(a.published_at || ""));
  return { items: sorted.slice((page - 1) * per, page * per), has_next: page * per < sorted.length, sources };
}

async function collectEpisode(page, per) {
  // Reddit first (AutoLovepon + r/anime), AniList "Release Discussion" category
  // threads as the guaranteed fallback (episode threads post there daily).
  const reddit = await fetchRssBatch(["autolovepon", "reddit"], 8000);
  let items = reddit.items.filter((i) => titleLike(i.title, ["episode", "discussion", "spoilers", "—"]));
  if (!items.length) {
    try {
      const t = await collectThreadsFiltered("episode", ["Release Discussion"], page, per);
      items = t.items;
    } catch (e) { /* contained by caller */ }
  }
  items.sort((a, b) => (b.published_at || "").localeCompare(a.published_at || ""));
  return { items: items.slice((page - 1) * per, page * per), has_next: page * per < items.length, sources: reddit.sources };
}

async function collectReviews(page, per, animeId) {
  const out = { items: [], has_next: false, sources: [], per_title: null };
  try {
    // review-flavoured threads: search-armed pool + any thread whose title talks
    // about reviews/rankings/impressions (AniList has no dedicated review feed)
    const t = await collectThreadsFiltered("reviews", ["Anime", "Manga", "General"], page, per,
      { search: "review", poolPages: 2 });
    const searched = t.items;
    const rss = await fetchRssBatch(["crunchyroll", "malnews", "animecorner"]);
    const rvw = rss.items.filter((i) => titleLike(i.title, ["review", "ranking", "top 10", "top 5", "best anime", "score", "impressions"]));
    const merged = searched.concat(rvw.map((i) => ({ ...i, kind: "reviews" })));
    const seen = new Set();
    out.items = merged.filter((i) => !seen.has(i.title) && seen.add(i.title)).slice(0, per);
    out.has_next = merged.length > per;
    out.sources.push({ source: "anilist-threads", ok: true, items: searched.length });
    out.sources.push(...rss.sources);
  } catch (e) { out.sources.push({ source: "anilist-threads", ok: false, error: String(e.message || e) }); }
  if (animeId) {
    try {
      const r = await fetchTimeout(`${JIKAN_SELF}/anime/${encodeURIComponent(animeId)}/reviews`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
      }, 9000);
      if (r.ok) {
        const j = await r.json();
        const rows = Array.isArray(j.reviews) ? j.reviews : [];
        out.per_title = { anime_id: animeId, reviews: rows.length, note: rows.length ? null : "self-hosted jikan build has no review data for this title" };
        out.sources.push({ source: "jikan-self", ok: true, status: r.status, items: rows.length });
      } else {
        out.sources.push({ source: "jikan-self", ok: false, status: r.status });
      }
    } catch (e) { out.sources.push({ source: "jikan-self", ok: false, error: String(e.message || e) }); }
  }
  return out;
}

async function collectOne(type, { page, per, id }) {
  switch (type) {
    case "breaking":   return collectBreaking(page, per);
    case "threads":    return collectThreadsFiltered("threads", ["News", "Site Announcements"], page, per, { poolPages: 3 });
    case "discussion": return collectThreadsFiltered("discussion", ["Anime", "Manga", "General", "Music", "Light Novels"], page, per, { poolPages: 2, exclude: ["Release Discussion"] });
    case "episode":    return collectEpisode(page, per);
    case "new":        return collectMedia("new", "new", page, per);
    case "upcoming":   return collectMedia("upcoming", "upcoming", page, per);
    case "airing":     return collectAiring(page, per);
    case "reviews":    return collectReviews(page, per, id);
    default: throw new Error(`unknown news type "${type}"`);
  }
}

/** Main entry: collectNews(type, opts) -> { items|sections, has_next, sources } */
async function collectNews(type, opts = {}) {
  const page = Math.max(1, parseInt(opts.page, 10) || 1);
  const per = Math.min(Math.max(1, parseInt(opts.per, 10) || 15), 50);
  const id = opts.id && /^\d+$/.test(String(opts.id)) ? String(opts.id) : null;
  const out = { type, page, per, sources: [] };

  if (type === "all") {
    const sections = {};
    const want = ["breaking", "threads", "discussion", "episode", "new", "upcoming", "airing", "reviews"];
    const caps = { breaking: 8, threads: 6, discussion: 6, episode: 8, new: 8, upcoming: 8, airing: 8, reviews: 5 };
    await Promise.all(want.map(async (w) => {
      try {
        const r = await collectOne(w, { page: 1, per: caps[w], id });
        sections[w] = r.items || [];
        if (r.sources) out.sources.push(...r.sources.map((s) => ({ ...s, section: w })));
      } catch (e) {
        sections[w] = [];
        out.sources.push({ section: w, ok: false, error: String(e.message || e) });
      }
    }));
    return { ...out, sections, has_next: false };
  }

  const r = await collectOne(type, { page, per, id });
  return { ...out, items: r.items, has_next: !!r.has_next, sources: r.sources || [] };
}

module.exports = { collectNews, TTL, SMAX, RSS_SOURCES, parseFeed, stripHtml };
