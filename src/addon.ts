import { aiSearch, ensureFresh, genreWeights, moodName, moodSlot, personalRow, BECAUSE_VARIANTS, userDay, watchedIds } from './personal.ts';
import { ageFrom, isAnimeId, anilistList, cinemetaCatalog, recommendationsPath, tmdbSearch, cinemetaMeta, enhancedMeta, cinemetaSearch, currentSeason, kitsuMeta, tmdbDetails, tmdbIdFor, tmdbKeyword, tmdbList, type Meta, type Type } from './sources.ts';
import { cached, configByUser, DEFAULT_SETTINGS, touchSeen, type Settings } from './store.ts';

export type Ctx = { settings: Settings; tmdbKey?: string; rpdbKey?: string; posterUrl?: string; userId?: string; reauth?: boolean };

// Shown as the first tile of the first For You row while a history login (Nuvio Sync, Trakt) has to be renewed.
// The poster carries the message: Nuvio may not open the detail page while it still caches an older manifest.
const REAUTH_ID = 'couchpilot:reauth';
const reauthMeta = (type: Type): Meta => ({
  id: REAUTH_ID,
  type,
  name: 'Couchpilot: please reconnect',
  poster: `${(process.env.PUBLIC_URL ?? '').replace(/\/$/, '')}/reconnect.png`,
  description: 'Your Nuvio Sync or Trakt login expired, so your For You rows can’t update. Tap “Configure” on the Couchpilot addon and reconnect it.',
});
// "mixed" = movies and series in one row. Nuvio opens every item with its own type.
export type RowType = Type | 'mixed';
type Row = {
  type: RowType;
  name: string;
  group: string;
  personal?: boolean; // content comes from the background job
  dynamicTitle?: boolean; // title comes from the job (Because You Watched X, genre mix)
  needsTmdb?: boolean;
  parts?: [string, string]; // mixed row: movie and series row, alternating
  genres?: number[]; // genre rows: TMDB genre ids (movie, tv)
  fetch?: (ctx: Ctx, page: number) => Promise<Meta[]>;
};

const FORYOU = 'For You (watch history + AI)';
const personal = (type: RowType, name: string, extra: Partial<Row> = {}): Row => ({ type, name, group: FORYOU, personal: true, needsTmdb: true, ...extra });

const tmdbRow = (type: Type, name: string, path: string): Row => ({
  type,
  name,
  group: type === 'movie' ? 'Movies' : 'Series',
  needsTmdb: true,
  fetch: (ctx, page) => {
    if (!ctx.tmdbKey) throw new Error('no TMDB key'); // throw instead of caching []
    return tmdbList(path, type, ctx.tmdbKey, page, ctx.settings.language);
  },
});

const animeRow = (type: Type, name: string, vars: () => object): Row => ({
  type,
  name,
  group: 'Anime',
  fetch: (_ctx, page) => anilistList(vars(), type, page),
});

const mixRow = (name: string, movie: string, series: string, group = 'Mixed (movies + series)'): Row => ({
  type: 'mixed',
  name,
  group,
  needsTmdb: true,
  parts: [movie, series],
  personal: movie.startsWith('foryou-'),
});

const interleave = (a: Meta[], b: Meta[]) => {
  const out: Meta[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) out.push(...[a[i], b[i]].filter((m): m is Meta => !!m));
  return [...new Map(out.map((m) => [m.id, m])).values()];
};

// Genre rows like Netflix: popular titles of one genre, movies and series alternating where TMDB has a TV genre.
// Anime (genre 16) is left out except in Family, it has its own rows.
const GENRES = 'Genres';
export const discover = (type: Type, genre: number) =>
  `/discover/${type === 'movie' ? 'movie' : 'tv'}?with_genres=${genre}${genre === 10751 ? '' : '&without_genres=16'}&sort_by=popularity.desc&vote_count.gte=${type === 'movie' ? 300 : 100}`;
// One TMDB discover query per type, movies and series alternating
const discoverRow = (name: string, group: string, moviePath: string, tvPath?: string): Row => ({
  type: tvPath ? 'mixed' : 'movie',
  name,
  group,
  needsTmdb: true,
  fetch: async (ctx, page) => {
    if (!ctx.tmdbKey) throw new Error('no TMDB key');
    const { language } = ctx.settings;
    const [a, b] = await Promise.all([
      tmdbList(moviePath, 'movie', ctx.tmdbKey, page, language),
      tvPath ? tmdbList(tvPath, 'series', ctx.tmdbKey, page, language) : [],
    ]);
    return interleave(a, b);
  },
});
const genreRow = (name: string, movie: number, tv?: number): Row => ({
  ...discoverRow(name, GENRES, discover('movie', movie), tv ? discover('series', tv) : undefined),
  genres: tv ? [movie, tv] : [movie],
});
// Context rows: short movies for a weeknight, well rated titles few people know (no anime, docs, reality or talk shows)
export const SHORT_PATH = '/discover/movie?with_runtime.gte=60&with_runtime.lte=90&without_genres=16,99&vote_count.gte=300&sort_by=popularity.desc';
export const GEMS_PATHS = [
  '/discover/movie?vote_average.gte=7.3&vote_count.gte=150&vote_count.lte=2000&without_genres=16,99&sort_by=popularity.desc',
  '/discover/tv?vote_average.gte=7.8&vote_count.gte=50&vote_count.lte=800&without_genres=16,99,10764,10767&sort_by=popularity.desc',
];

// Rotating genre rows: each day up to 3 genres from the user's pool, weighted by watch history or random.
// Seeded with user + day, so the pick stays the same all day and changes at midnight.
const CYCLE_SLOTS = 3;
const cycleRow = (n: number): Row => ({ type: 'mixed', name: `Rotating Genre ${n}`, group: GENRES, needsTmdb: true });
const seeded = (seed: string) => {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296;
};
// Weighted sample without replacement
export function pickGenres(pool: string[], weight: (id: string) => number, seed: string, n = CYCLE_SLOTS): string[] {
  const rnd = seeded(seed);
  const left = [...pool];
  const out: string[] = [];
  while (out.length < n && left.length) {
    const ws = left.map(weight);
    let r = rnd() * ws.reduce((a, b) => a + b, 0);
    const i = Math.max(0, ws.findIndex((w) => (r -= w) < 0));
    out.push(...left.splice(i, 1));
  }
  return out;
}
async function cycleGenres(ctx: Ctx): Promise<string[]> {
  const s = ctx.settings;
  const c = s.genreCycle ?? DEFAULT_SETTINGS.genreCycle;
  const blocked = new Set(s.kids?.on ? s.kids.blockGenres.flatMap((g) => KID_GENRES[g] ?? []) : []);
  // Genres already shown as their own row are left out, so nothing appears twice
  const pool = Object.keys(ROWS).filter((id) => ROWS[id].genres && (!c.pool.length || c.pool.includes(id)) && !isOn(id, s) && !blocked.has(ROWS[id].genres![0]));
  const w = c.mode === 'history' && ctx.userId ? await genreWeights(ctx.userId) : {};
  const max = Math.max(1, ...Object.values(w));
  const weight = (id: string) => 1 + (8 * Math.max(...ROWS[id].genres!.map((g) => w[g] ?? 0))) / max;
  return pickGenres(pool, weight, `${ctx.userId}:${userDay(s.timezone)}`);
}
// Today's genre name per rotating slot, for the config page
export const cycleToday = async (ctx: Ctx) => Promise.all((await cycleGenres(ctx)).map((g) => rowName(g, ctx)));
// Variety: every row is reshuffled on each load (= app start) or every n hours, the first 3 personal picks stay on top only with the keepTop setting.
// Timed mode is seeded, so all pages and repeated loads within the window agree. Date-ordered rows keep their order.
const KEEP_ORDER = new Set(['upcoming', 'new-episodes', 'saga-movie', 'anime-new', 'anime-movies-new']);
// With a weight, heavier items land near the front more often (weighted random order), still never the same twice.
export function mixUp<T>(items: T[], seed: string, keep: number, weight?: (item: T) => number): T[] {
  const rnd = seeded(seed);
  const rest = items.slice(keep);
  if (weight) {
    const keyed = rest.map((m) => ({ m, k: rnd() ** (1 / Math.max(0.01, weight(m))) }));
    return [...items.slice(0, keep), ...keyed.sort((a, b) => b.k - a.k).map((x) => x.m)];
  }
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...items.slice(0, keep), ...rest];
}
// Newer releases weigh more: this/last year 3, up to 3 years ago 2, rest (or unknown year) 1
export const freshness = (m: { releaseInfo?: string }, year = new Date().getFullYear()) => {
  const age = year - parseInt(m.releaseInfo ?? '', 10);
  return !(age >= 0) ? 1 : age <= 1 ? 3 : age <= 3 ? 2 : 1;
};
// The shuffle step of a catalog request (own function so tests can check every row)
export function shuffleMetas(id: string, metas: Meta[], settings: Settings, page: number, userId?: string): { metas: Meta[]; everyLoad: boolean } {
  const { shuffle, shuffleHours } = settings;
  const on = shuffle && !KEEP_ORDER.has(id);
  const everyLoad = on && !shuffleHours;
  if (!on) return { metas, everyLoad };
  const seed = everyLoad ? String(Math.random()) : `${userId ?? 'public'}:${id}:${page}:${Math.floor(Date.now() / (shuffleHours * 3600_000))}`;
  return { metas: mixUp(metas, seed, ROWS[id]?.personal && settings.keepTop ? 3 : 0, settings.freshBoost ? freshness : undefined), everyLoad };
}

// "like Inception" / "ähnlich wie Dark" in Nuvio's search: TMDB recommendations for that title, no AI call
export const LIKE = /^(?:like|similar to|more like|ähnlich wie|wie)\s+(.{2,})$/i;
async function similarTo(title: string, type: Type, ctx: Ctx): Promise<Meta[]> {
  const key = ctx.tmdbKey!;
  const lang = ctx.settings.language;
  const seed = await cached(`like:${title.toLowerCase()}:${lang}`, 7 * 86400, async () => {
    const found = await Promise.all(
      (['movie', 'series'] as const).map(async (t) =>
        (await tmdbSearch(t, title, undefined, key, lang)).slice(0, 3).map((x: any) => ({ type: t, id: x.id as number, name: String(x.title ?? x.name ?? '').toLowerCase(), pop: Number(x.popularity ?? 0) })),
      ),
    );
    const all = found.flat();
    const exact = all.filter((x) => x.name === title.toLowerCase());
    return (exact.length ? exact : all).sort((a, b) => b.pop - a.pop)[0] ?? null; // the title the user most likely means
  });
  if (!seed || seed.type !== type) return [];
  return tmdbList(recommendationsPath(type, seed.id), type, key, 1, lang);
}

const cycleIndex = (id: string) => (id.startsWith('cycle-') ? Number(id.slice(6)) - 1 : -1);

// Cinemeta rows: work without a TMDB key (used by the no-setup install, can also be switched on in the config)
const cinemetaRow = (type: Type, name: string, id: 'top' | 'imdbRating'): Row => ({
  type,
  name,
  group: type === 'movie' ? 'Movies' : 'Series',
  fetch: async (_ctx, page) => (page > 1 ? [] : cinemetaCatalog(type, id)), // ponytail: one page (Cinemeta returns ~50), add paging if people scroll past it
});

// Seasonal row: Halloween horror in October, Christmas movies in December, hidden the rest of the year
export const season = (now = new Date()) => (now.getMonth() === 9 ? 'halloween' : now.getMonth() === 11 ? 'christmas' : null);
const SEASON_NAMES = { halloween: ['Halloween Horror', 'Halloween-Horror'], christmas: ['Christmas Movies', 'Weihnachtsfilme'] } as const;
const seasonalRow: Row = {
  type: 'movie',
  name: 'Seasonal Picks',
  group: 'Movies',
  needsTmdb: true,
  fetch: async (ctx, page) => {
    const s = season();
    if (!s || !ctx.tmdbKey) return [];
    const kw = s === 'christmas' ? await tmdbKeyword('christmas', ctx.tmdbKey) : null;
    const path = s === 'halloween' ? '/discover/movie?with_genres=27&sort_by=popularity.desc&vote_count.gte=300' : kw ? `/discover/movie?with_keywords=${kw}&sort_by=popularity.desc&vote_count.gte=100` : '';
    return path ? tmdbList(path, 'movie', ctx.tmdbKey, page, ctx.settings.language) : [];
  },
};

// Default order = order here; users can change it on the config page
export const ROWS: Record<string, Row> = {
  'foryou-movie': personal('movie', 'Top Picks for You'),
  'foryou-series': personal('series', 'Top Picks for You'),
  'because-movie': personal('movie', 'Because You Watched', { dynamicTitle: true }),
  'because-series': personal('series', 'Because You Watched', { dynamicTitle: true }),
  'new-episodes': personal('series', 'New Episodes of Your Shows'),
  'mood-movie': personal('movie', 'Tonight For You', { dynamicTitle: true }),
  'mix-movie-1': personal('movie', 'Your Genre Mix 1', { dynamicTitle: true }),
  'mix-movie-2': personal('movie', 'Your Genre Mix 2', { dynamicTitle: true }),
  'mix-series-1': personal('series', 'Your Genre Mix 1', { dynamicTitle: true }),
  'mix-series-2': personal('series', 'Your Genre Mix 2', { dynamicTitle: true }),
  'saga-movie': personal('movie', 'Complete the Saga'),
  'person-movie': personal('movie', 'More from Your Favorites', { dynamicTitle: true }),
  'upcoming': personal('mixed', 'Coming Soon for You'),
  'custom-1': personal('mixed', 'Your AI Row 1', { dynamicTitle: true }),
  'custom-2': personal('mixed', 'Your AI Row 2', { dynamicTitle: true }),
  'custom-3': personal('mixed', 'Your AI Row 3', { dynamicTitle: true }),
  'foryou-mix': mixRow('Top Picks for You', 'foryou-movie', 'foryou-series', FORYOU),
  'trending-mix': mixRow('Trending Now', 'trending-movie', 'trending-series'),
  'popular-mix': mixRow('Popular on Nuvio', 'popular-movie', 'popular-series'),
  'toprated-mix': mixRow('Top Rated', 'toprated-movie', 'toprated-series'),
  'seasonal-movie': seasonalRow,
  'trending-movie': tmdbRow('movie', 'Trending Movies', '/trending/movie/week'),
  'trending-series': tmdbRow('series', 'Trending Shows', '/trending/tv/week'),
  'popular-movie': tmdbRow('movie', 'Popular Movies', '/movie/popular'),
  'popular-series': tmdbRow('series', 'Popular Shows', '/tv/popular'),
  'new-movie': tmdbRow('movie', 'New in Cinemas', '/movie/now_playing'),
  'new-series': tmdbRow('series', 'Airing This Week', '/tv/on_the_air'),
  'toprated-movie': tmdbRow('movie', 'Top Rated Movies', '/movie/top_rated'),
  'toprated-series': tmdbRow('series', 'Top Rated Shows', '/tv/top_rated'),
  'genre-action': genreRow('Action & Adventure', 28, 10759),
  'genre-comedy': genreRow('Comedies', 35, 35),
  'genre-scifi': genreRow('Sci-Fi & Fantasy', 878, 10765),
  'genre-horror': genreRow('Horror', 27),
  'genre-thriller': genreRow('Thrillers', 53),
  'genre-crime': genreRow('Crime', 80, 80),
  'genre-drama': genreRow('Dramas', 18, 18),
  'genre-romance': genreRow('Romance', 10749),
  'genre-mystery': genreRow('Mystery', 9648, 9648),
  'genre-family': genreRow('Family', 10751, 10751),
  'genre-docs': genreRow('Documentaries', 99, 99),
  'ctx-short': discoverRow('Under 90 Minutes', 'Movies', SHORT_PATH),
  'ctx-gems': discoverRow('Hidden Gems', 'Mixed (movies + series)', GEMS_PATHS[0], GEMS_PATHS[1]),
  'cycle-1': cycleRow(1),
  'cycle-2': cycleRow(2),
  'cycle-3': cycleRow(3),
  'cm-trending-mix': { ...mixRow('Trending Now (Cinemeta)', 'cm-top-movie', 'cm-top-series'), needsTmdb: false },
  'cm-top-movie': cinemetaRow('movie', 'Popular Movies (Cinemeta)', 'top'),
  'cm-top-series': cinemetaRow('series', 'Popular Shows (Cinemeta)', 'top'),
  'cm-rated-movie': cinemetaRow('movie', 'Featured Movies (Cinemeta)', 'imdbRating'),
  'cm-rated-series': cinemetaRow('series', 'Featured Shows (Cinemeta)', 'imdbRating'),
  'foryou-anime': { ...personal('series', 'Anime Picks for You'), group: 'Anime', needsTmdb: false },
  'anime-trending': animeRow('series', 'Trending Anime', () => ({ sort: ['TRENDING_DESC'], format: 'TV' })),
  'anime-season': animeRow('series', "This Season's Anime", () => ({ sort: ['POPULARITY_DESC'], ...currentSeason() })),
  'anime-popular': animeRow('series', 'Most Popular Anime', () => ({ sort: ['POPULARITY_DESC'], format: 'TV' })),
  'anime-new': animeRow('series', 'New Anime Releases', () => ({ sort: ['START_DATE_DESC'], format: 'TV', status_in: ['RELEASING', 'FINISHED'], popularity_greater: 5000 })),
  'anime-movies': animeRow('movie', 'Anime Movies', () => ({ sort: ['POPULARITY_DESC'], format: 'MOVIE' })),
  'anime-movies-new': animeRow('movie', 'New Anime Movies', () => ({ sort: ['START_DATE_DESC'], format: 'MOVIE', status_in: ['FINISHED'], popularity_greater: 2000 })),
};

// German default names (metadata language de-*); other languages fall back to English
const DE: Record<string, string> = {
  'foryou-movie': 'Top-Empfehlungen für dich',
  'foryou-series': 'Top-Empfehlungen für dich',
  'because-movie': 'Weil du geschaut hast',
  'because-series': 'Weil du geschaut hast',
  'new-episodes': 'Neue Folgen deiner Serien',
  'mood-movie': 'Heute Abend für dich',
  'mix-movie-1': 'Dein Genre-Mix 1',
  'mix-movie-2': 'Dein Genre-Mix 2',
  'mix-series-1': 'Dein Genre-Mix 1',
  'mix-series-2': 'Dein Genre-Mix 2',
  'saga-movie': 'Vervollständige die Reihe',
  'person-movie': 'Mehr von deinen Favoriten',
  upcoming: 'Demnächst für dich',
  'custom-1': 'Deine KI-Reihe 1',
  'custom-2': 'Deine KI-Reihe 2',
  'custom-3': 'Deine KI-Reihe 3',
  'seasonal-movie': 'Saisonale Filme',
  'foryou-mix': 'Top-Empfehlungen für dich',
  'trending-mix': 'Gerade angesagt',
  'popular-mix': 'Beliebt auf Nuvio',
  'toprated-mix': 'Am besten bewertet',
  'trending-movie': 'Angesagte Filme',
  'trending-series': 'Angesagte Serien',
  'popular-movie': 'Beliebte Filme',
  'popular-series': 'Beliebte Serien',
  'new-movie': 'Neu im Kino',
  'new-series': 'Diese Woche neu',
  'toprated-movie': 'Am besten bewertete Filme',
  'toprated-series': 'Am besten bewertete Serien',
  'genre-action': 'Action & Abenteuer',
  'genre-comedy': 'Komödien',
  'genre-scifi': 'Sci-Fi & Fantasy',
  'genre-horror': 'Horror',
  'genre-thriller': 'Thriller',
  'genre-crime': 'Krimi',
  'genre-drama': 'Dramen',
  'genre-romance': 'Liebesfilme',
  'genre-mystery': 'Mystery',
  'genre-family': 'Familie',
  'genre-docs': 'Dokus',
  'ctx-short': 'Unter 90 Minuten',
  'ctx-gems': 'Versteckte Perlen',
  'cycle-1': 'Wechselndes Genre 1',
  'cycle-2': 'Wechselndes Genre 2',
  'cycle-3': 'Wechselndes Genre 3',
  'cm-trending-mix': 'Gerade angesagt (Cinemeta)',
  'cm-top-movie': 'Beliebte Filme (Cinemeta)',
  'cm-top-series': 'Beliebte Serien (Cinemeta)',
  'cm-rated-movie': 'Empfohlene Filme (Cinemeta)',
  'cm-rated-series': 'Empfohlene Serien (Cinemeta)',
  'foryou-anime': 'Anime-Empfehlungen für dich',
  'anime-trending': 'Angesagte Anime',
  'anime-season': 'Anime dieser Season',
  'anime-popular': 'Beliebteste Anime',
  'anime-new': 'Neue Anime',
  'anime-movies': 'Anime-Filme',
  'anime-movies-new': 'Neue Anime-Filme',
};
// The no-setup install (manifest.json without a token): like Cinemeta, plus anime rows. No account, no keys.
// Trending Now replaces separate popular rows here: it is the same Cinemeta list, movies and shows alternating
const PUBLIC_ROWS = ['cm-trending-mix', 'cm-rated-movie', 'cm-rated-series', 'anime-trending', 'anime-season', 'anime-popular', 'anime-movies'];
export const PUBLIC_SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  rows: PUBLIC_ROWS,
  order: PUBLIC_ROWS,
  names: { 'cm-trending-mix': 'Trending Now', 'cm-rated-movie': 'Featured Movies', 'cm-rated-series': 'Featured Shows' },
};
export const defaultName = (id: string, lang: string) => (lang.startsWith('de') && DE[id]) || ROWS[id].name;

// Shown? Rows added in an update are on by default for people who saved their rows before the update
export const isOn = (id: string, s: Settings) => {
  if (id.startsWith('custom-')) return !!s.customRows[Number(id.slice(7)) - 1]?.prompt;
  return s.rows.includes(id) || (!s.order.includes(id) && DEFAULT_SETTINGS.rows.includes(id));
};

// Order: the user's saved order, new rows appended in default order
export function orderedRowIds(settings: Settings): string[] {
  const known = settings.order.filter((id) => id in ROWS);
  return [...known, ...Object.keys(ROWS).filter((id) => !known.includes(id))];
}

const storedKey = (id: string, settings: Settings) => {
  if (id === 'mood-movie') return `mood-movie:${moodSlot(settings.timezone)}`;
  // Because You Watched rotates hourly, not per load: Nuvio caches the manifest, so the row title has to match the titles for a while
  const v = id.startsWith('because-') && settings.becauseMix ? Math.floor(Date.now() / 3600_000) % BECAUSE_VARIANTS : 0;
  return v ? `${id}:${v}` : id;
};
// A missing rotation variant (fewer found, or setting just switched on) falls back to the base row
const storedRow = async (id: string, ctx: Ctx) => {
  const key = storedKey(id, ctx.settings);
  return (await personalRow(ctx.userId!, key)) ?? (key.startsWith('because-') && key !== id ? personalRow(ctx.userId!, id) : null);
};

async function rowName(id: string, ctx: Ctx): Promise<string> {
  const custom = ctx.settings.names[id];
  if (custom) return custom;
  const row = ROWS[id];
  if (row.dynamicTitle && ctx.userId) {
    const title = (await storedRow(id, ctx))?.title;
    const de = ctx.settings.language.startsWith('de');
    if (id.startsWith('because-')) return title ? (de ? `Weil du ${title} geschaut hast` : `Because You Watched ${title}`) : defaultName(id, ctx.settings.language);
    if (title) return title;
  }
  if (cycleIndex(id) >= 0) {
    const g = (await cycleGenres(ctx))[cycleIndex(id)];
    if (g) return rowName(g, ctx);
  }
  if (id === 'mood-movie') return moodName(moodSlot(ctx.settings.timezone), ctx.settings.language);
  const s = id === 'seasonal-movie' ? season() : null;
  if (s) return SEASON_NAMES[s][ctx.settings.language.startsWith('de') ? 1 : 0];
  return defaultName(id, ctx.settings.language);
}

const usable = (id: string, ctx: Ctx) => {
  const row = ROWS[id];
  if (id === 'seasonal-movie' && !season()) return false;
  return isOn(id, ctx.settings) && (!(row.personal || cycleIndex(id) >= 0) || !!ctx.userId) && (!row.needsTmdb || !!ctx.tmdbKey);
};

export async function manifest(ctx: Ctx) {
  // The manifest must never fail (Nuvio then refuses to install): every optional lookup falls back
  const picks = await cycleGenres(ctx).catch(() => [] as string[]);
  const ids = orderedRowIds(ctx.settings).filter((id) => usable(id, ctx) && (cycleIndex(id) < 0 || !!picks[cycleIndex(id)]));
  const search = ctx.settings.language.startsWith('de') ? 'Suche' : 'Search';
  const catalogs = await Promise.all(ids.map(async (id) => ({ type: ROWS[id].type, id, name: await rowName(id, ctx).catch(() => defaultName(id, ctx.settings.language)), extra: [{ name: 'skip' }] })));
  return {
    id: 'community.couchpilot',
    version: '0.5.0',
    name: 'Couchpilot',
    description: 'Personal rows, Cinemeta-replacement metadata and AI recommendations from your watch history. Unofficial community addon.',
    resources: ['catalog', { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'kitsu:', 'couchpilot:'] }],
    types: ['movie', 'series', 'mixed'],
    idPrefixes: ['tt', 'kitsu:', 'couchpilot:'],
    catalogs: [
      ...catalogs,
      { type: 'movie', id: 'search', name: search, extra: [{ name: 'search', isRequired: true }] },
      { type: 'series', id: 'search', name: search, extra: [{ name: 'search', isRequired: true }] },
    ],
    behaviorHints: { configurable: true },
  };
}

// Alternate movie, series, movie, … without duplicates

async function rowMetas(id: string, ctx: Ctx, page: number): Promise<Meta[]> {
  if (cycleIndex(id) >= 0) {
    const g = (await cycleGenres(ctx))[cycleIndex(id)];
    return g ? rowMetas(g, ctx, page) : [];
  }
  const row = ROWS[id];
  if (row.parts) {
    const [a, b] = await Promise.all(row.parts.map((p) => rowMetas(p, ctx, page)));
    return interleave(a, b);
  }
  if (row.personal) {
    if (!ctx.userId || page > 1) return []; // single page only
    void ensureFresh(ctx.userId, ctx.settings.refreshHours, ctx.settings.language);
    return (await storedRow(id, ctx))?.metas ?? [];
  }
  const { language, refreshHours } = ctx.settings;
  const metas = await cached(`cat2:${id}:${page}:${language}:${refreshHours}:${season() ?? ''}`, refreshHours * 3600, () => row.fetch!(ctx, page));
  if (!ctx.settings.hideWatched || !ctx.userId) return metas;
  const seen = new Set(await watchedIds(ctx.userId));
  return metas.filter((m) => !seen.has(m.id));
}

// Netflix-like: a title only shows in the first row it appears in on the home screen (page 1 of each row).
// Only page 1 of a row is checked, unless the "dedupe all pages" setting is on. Earlier rows go through the kids filter
// like they do when shown. They come from the same caches Nuvio fills when it loads them, so this is mostly Redis reads.
// ponytail: O(rows²) reads per page, store a per-user "shown" set if that ever shows up in latency
const MIN_ROW = 18; // a row never gets shorter than this because of dedupe
export async function dedupe(id: string, ctx: Ctx, metas: Meta[], page = 1): Promise<Meta[]> {
  if (page > 1 && !ctx.settings.dedupeAll) return metas;
  const ids = orderedRowIds(ctx.settings).filter((r) => usable(r, ctx));
  const i = ids.indexOf(id);
  if (i <= 0) return metas;
  const earlier = await Promise.all(ids.slice(0, i).map((r) => rowMetas(r, ctx, 1).then((m) => kidsFilter(m, ctx)).catch(() => [] as Meta[])));
  const seen = new Set(earlier.flat().map((m) => m.id));
  const rest = metas.filter((m) => !seen.has(m.id));
  if (rest.length >= MIN_ROW) return rest;
  // too short looks broken: put back just enough duplicates (in original order) to reach the minimum
  let need = Math.min(MIN_ROW, metas.length) - rest.length;
  const keep = new Set(metas.filter((m) => seen.has(m.id) && need-- > 0).map((m) => m.id));
  return metas.filter((m) => !seen.has(m.id) || keep.has(m.id));
}

export async function catalog(ctx: Ctx, type: RowType, id: string, extra: URLSearchParams): Promise<{ metas: Meta[]; cacheMaxAge?: number }> {
  if (ctx.userId) void touchSeen(ctx.userId);
  if (id === 'search') {
    const q = extra.get('search')?.trim().slice(0, 100);
    if (!q || type === 'mixed') return { metas: [] };
    // Descriptions ("movie with the dream in a dream", 3+ words) also go to the AI; its hits come first
    const like = q.match(LIKE);
    if (like && ctx.tmdbKey) return { metas: ratingPosters(await kidsFilter(await similarTo(like[1].trim(), type, ctx).catch(() => [] as Meta[]), ctx), ctx) };
    const useAi = !!ctx.userId && q.split(/\s+/).length >= 3;
    const [plain, smart] = await Promise.all([
      cinemetaSearch(type, q).catch(() => [] as Meta[]),
      useAi ? configByUser(ctx.userId!).then((cfg) => aiSearch(cfg, q, type)).catch(() => [] as Meta[]) : ([] as Meta[]),
    ]);
    return { metas: ratingPosters(await kidsFilter([...new Map([...smart, ...plain].map((m) => [m.id, m])).values()], ctx), ctx) };
  }
  const row = ROWS[id];
  if (!row || row.type !== type || !usable(id, ctx)) return { metas: [] };
  // ponytail: round instead of floor, filtered pages return < 20 items so skip is uneven
  const page = Math.round(Number(extra.get('skip') ?? 0) / 20) + 1;
  if (!(page >= 1 && page <= 25)) return { metas: [] };
  // Kids filter first, so dedupe's "near-empty row" check sees what is really shown
  let metas = await dedupe(id, ctx, await kidsFilter(await rowMetas(id, ctx, page), ctx), page);
  // Loop: past the end of a row, start over with its first page (a different order each lap when shuffled)
  if (!metas.length && page > 1 && ctx.settings.loopRows) metas = await kidsFilter(await rowMetas(id, ctx, 1), ctx);
  const shuffled = shuffleMetas(id, metas, ctx.settings, page, ctx.userId);
  metas = shuffled.metas;
  const everyLoad = shuffled.everyLoad;
  if (ctx.reauth && page === 1 && id === orderedRowIds(ctx.settings).find((r) => ROWS[r]?.personal && usable(r, ctx)))
    metas = [reauthMeta(row.type === 'series' ? 'series' : 'movie'), ...metas];
  // "every app start": no client caching, so each fresh load gets a new order
  return { metas: ratingPosters(metas, ctx), cacheMaxAge: everyLoad ? 0 : row.personal ? 600 : 3600 };
}

// Own poster URL (any rating-poster service) wins over RPDB.
// Rating posters: RPDB renders the poster with ratings on it; Nuvio loads the image straight from RPDB.
// fallback=true: RPDB returns the normal poster when it has no rating poster for a title.
export const ratingPosters = (metas: Meta[], ctx: Ctx): Meta[] =>
  ctx.posterUrl || ctx.rpdbKey
    ? metas.map((m) =>
        !m.id.startsWith('tt')
          ? m
          : { ...m, poster: ctx.posterUrl ? ctx.posterUrl.replaceAll('{imdb}', m.id).replaceAll('{type}', m.type) : `https://api.ratingposterdb.com/${ctx.rpdbKey}/imdb/poster-default/${m.id}.jpg?fallback=true` },
      )
    : metas;

// Kids mode: only titles with a known age rating up to the limit and none of the blocked genres.
// Anime without a TMDB rating (kitsu: IDs, or no rating there) go by their AniList genres instead.
export const KID_GENRES: Record<string, number[]> = { horror: [27], thriller: [53], crime: [80], war: [10752, 10768], romance: [10749], mystery: [9648] };
const ANIME_NEVER = ['Ecchi', 'Horror', 'Psychological', 'Thriller'];
const ANIME_BLOCK: Record<string, string> = { horror: 'Horror', thriller: 'Thriller', romance: 'Romance', mystery: 'Mystery' };
const ANIME_GENTLE = ['Adventure', 'Comedy', 'Fantasy', 'Mahou Shoujo', 'Music', 'Slice of Life', 'Sports'];
// AniList has no age ratings: never the adult-leaning genres, under 12 only gentle ones
// ponytail: genre heuristic, add AniList tags (Gore, Nudity, …) if parents report misses
export const animeKidsOk = (genres: string[], k: Settings['kids']) =>
  genres.length > 0 &&
  !genres.some((g) => ANIME_NEVER.includes(g) || k.blockGenres.some((b) => ANIME_BLOCK[b] === g)) &&
  (k.maxAge >= 12 || genres.every((g) => ANIME_GENTLE.includes(g)));
async function kidsFilter(metas: Meta[], ctx: Ctx): Promise<Meta[]> {
  const k = ctx.settings.kids;
  if (!k?.on) return metas;
  const blocked = new Set(k.blockGenres.flatMap((g) => KID_GENRES[g] ?? []));
  const ok = await Promise.all(
    metas.map(async (m) => {
      const id = m.id.startsWith('tt') && ctx.tmdbKey ? await tmdbIdFor(m.type, m.id, ctx.tmdbKey).catch(() => null) : null;
      const d = id ? await tmdbDetails(m.type, id, ctx.tmdbKey!, ctx.settings.language).catch(() => null) : null;
      const age = d ? ageFrom(d, m.type) : null;
      if (age !== null) return age <= k.maxAge && !(d.genres ?? []).some((g: any) => blocked.has(g.id));
      return isAnimeId(m.id) && animeKidsOk(m.genres ?? [], k); // no rating to check: hide rather than show something unsuitable
    }),
  );
  return metas.filter((_, i) => ok[i]);
}

// Metadata: plain Cinemeta, or Cinemeta + TMDB (localized texts, logos, cast, trailers, episode stills) when a TMDB key is set
export async function meta(type: Type, id: string, ctx?: Ctx) {
  const m = ctx?.settings.meta;
  if (id.startsWith('tt') && !/^tt\d{1,10}$/.test(id)) return { meta: null }; // never build TMDB/Cinemeta URLs or cache keys from junk
  if (id.startsWith('tt') && ctx?.tmdbKey && m?.source === 'enhanced') return enhancedMeta(type, id, ctx.tmdbKey, ctx.settings.language, m);
  if (id.startsWith('tt')) return cinemetaMeta(type, id);
  if (id.startsWith('kitsu:')) return { meta: await kitsuMeta(Number(id.split(':')[1])) };
  if (id === REAUTH_ID) return { meta: reauthMeta(type) };
  return { meta: null };
}
