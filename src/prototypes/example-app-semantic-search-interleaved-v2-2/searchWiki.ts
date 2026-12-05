import { wikimediaApiFetchHeaders, wikiHostFromLang } from '@/config'

const SEARCH_LIMIT = 20
const THUMBNAIL_SIZE = 160

export type SearchSource = 'lexical' | 'semantic'

export interface WikiSearchResult {
  pageid: number
  /** Which retriever produced this result. */
  source: SearchSource
  title: string
  /** Title HTML with the matched leading prefix wrapped in `<span class="searchmatch">`. */
  titleHtml: string
  description: string
  /**
   * Passage shown in the card (HTML). Semantic: the matched passage from Special:Search.
   * Lexical: the CirrusSearch snippet (query keywords in `searchmatch`), or the article's
   * first paragraph when only the title-completion fallback found it.
   */
  passageHtml: string | null
  /**
   * The article section (plain text). Semantic: where the passage comes from. Lexical:
   * the heading the query's words matched. Null for the lead.
   */
  sectionTitle: string | null
  /**
   * Text to land on in the article (plain text). Semantic: the phrase that answers the
   * query. Lexical: the snippet's longest unbroken stretch (see passageFromSnippet).
   */
  answerText: string | null
  thumbnailUrl: string | null
}

/**
 * `cirrusSemanticSearch=hl` wraps the answering phrase of the passage in `searchmatch`
 * spans. Returns the longest one as plain text. DOMParser keeps the snippet inert.
 */
function answerFromSnippet(snippetHtml: string): string | null {
  const doc = new DOMParser().parseFromString(snippetHtml, 'text/html')
  const spans = [...doc.querySelectorAll('.searchmatch')].map((el) => el.textContent?.trim() ?? '')
  const longest = spans.reduce((best, text) => (text.length > best.length ? text : best), '')
  return longest || null
}

/**
 * Lexical snippets are stretches of article text joined by "..." (and keyword
 * highlights). Returns the longest stretch as plain text, which is most likely to sit
 * in one paragraph of the article, so the reader lands on the card's passage.
 */
function passageFromSnippet(snippetHtml: string): string | null {
  const text = new DOMParser().parseFromString(snippetHtml, 'text/html').body.textContent ?? ''
  const longest = text
    .split(/\s*(?:\.\.\.|…)\s*/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .reduce((best, part) => (part.length > best.length ? part : best), '')
  return longest || null
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Wrap the leading substring of `title` matching `query` in a `searchmatch` span. */
function highlightPrefixMatch(title: string, query: string): string {
  const matchLength = Math.min(query.length, title.length)
  const candidate = title.slice(0, matchLength)

  if (!matchLength || candidate.toLocaleLowerCase() !== query.toLocaleLowerCase()) {
    return escapeHtml(title)
  }

  const rest = title.slice(matchLength)
  return `<span class="searchmatch">${escapeHtml(candidate)}</span>${escapeHtml(rest)}`
}

type SearchPage = {
  pageid?: number
  title?: string
  index?: number
  description?: string
  thumbnail?: { source?: string }
  extract?: string
}

/** First non-empty paragraph of a plain-text extract, as HTML. */
function firstParagraphHtml(extract: string | undefined): string | null {
  const paragraph = extract?.split('\n').find((line) => line.trim().length)
  return paragraph ? escapeHtml(paragraph.trim()) : null
}

/**
 * Run a generator query (with thumbnails + descriptions) and normalise its pages.
 * `passage` picks the card text: the `list=search` snippet the params ask for, or the
 * article's first paragraph (lead extract).
 */
async function fetchPages(
  query: string,
  source: SearchSource,
  generatorParams: Record<string, string>,
  passage: 'snippet' | 'intro',
  options: { signal?: AbortSignal; lang?: string },
): Promise<WikiSearchResult[]> {
  const host = wikiHostFromLang(options.lang ?? 'en')

  const params = new URLSearchParams({
    action: 'query',
    ...generatorParams,
    ...(passage === 'intro'
      ? {
          prop: 'pageimages|description|extracts',
          exintro: '1',
          explaintext: '1',
          exlimit: String(SEARCH_LIMIT),
        }
      : { prop: 'pageimages|description' }),
    piprop: 'thumbnail',
    pithumbsize: String(THUMBNAIL_SIZE),
    pilicense: 'any',
    format: 'json',
    formatversion: '2',
    origin: '*',
  })

  const response = await fetch(`https://${host}/w/api.php?${params.toString()}`, {
    signal: options.signal,
    headers: wikimediaApiFetchHeaders('live-search'),
  })

  if (!response.ok) return []

  const data = (await response.json()) as {
    query?: { pages?: SearchPage[]; search?: Array<{ pageid?: number; snippet?: string; sectiontitle?: string }> }
  }
  const pages = data.query?.pages ?? []
  const sectionTitles = new Map(
    (data.query?.search ?? []).map((hit) => [hit.pageid, hit.sectiontitle || null]),
  )
  const answers = new Map(
    (data.query?.search ?? []).map((hit) => [
      hit.pageid,
      hit.snippet
        ? source === 'semantic'
          ? answerFromSnippet(hit.snippet)
          : passageFromSnippet(hit.snippet)
        : null,
    ]),
  )
  // Present only when the request also asks for `list=search`.
  const snippets = new Map(
    (data.query?.search ?? []).map((hit) => [hit.pageid, hit.snippet || null]),
  )

  return pages
    .filter(
      (page): page is typeof page & { pageid: number; title: string } =>
        typeof page.pageid === 'number' && typeof page.title === 'string',
    )
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((page) => ({
      pageid: page.pageid,
      source,
      title: page.title,
      titleHtml: highlightPrefixMatch(page.title, query),
      description: page.description ?? '',
      passageHtml:
        passage === 'intro'
          ? firstParagraphHtml(page.extract)
          : (snippets.get(page.pageid) ?? null),
      // Lexical hits: the heading their words matched (not always where the snippet is from).
      sectionTitle: passage === 'snippet' ? (sectionTitles.get(page.pageid) ?? null) : null,
      answerText: passage === 'snippet' ? (answers.get(page.pageid) ?? null) : null,
      thumbnailUrl: page.thumbnail?.source ?? null,
    }))
}

/**
 * Lexical search: CirrusSearch full-text search (no semantic flag), with each page's
 * snippet and matched section from `list=search` — as Special:Search. Tapping a card
 * lands on its snippet in the article (see passageFromSnippet).
 * When full-text search finds nothing (e.g. a partial word), falls back to title
 * completion with each article's first paragraph.
 */
export async function searchWiki(
  query: string,
  options: { signal?: AbortSignal; lang?: string } = {},
): Promise<WikiSearchResult[]> {
  const trimmed = query.trim()
  if (!trimmed.length) return []

  const snippetResults = await fetchPages(
    trimmed,
    'lexical',
    {
      generator: 'search',
      gsrsearch: trimmed,
      gsrlimit: String(SEARCH_LIMIT),
      gsrnamespace: '0',
      list: 'search',
      srsearch: trimmed,
      srlimit: String(SEARCH_LIMIT),
      srnamespace: '0',
      srprop: 'snippet|sectiontitle',
    },
    'snippet',
    options,
  )
  if (snippetResults.length) return snippetResults

  return fetchPages(
    trimmed,
    'lexical',
    {
      generator: 'prefixsearch',
      gpssearch: trimmed,
      gpslimit: String(SEARCH_LIMIT),
      gpsnamespace: '0',
    },
    'intro',
    options,
  )
}

/**
 * Plain search ("Search within articles" off): title completion, as today's apps —
 * surfaces the most likely article even from a partial query ("balti" → "Baltimore").
 * When no title matches (common for questions), falls back to full-text search.
 * Cards there show no passage.
 */
export async function searchTitles(
  query: string,
  options: { signal?: AbortSignal; lang?: string } = {},
): Promise<WikiSearchResult[]> {
  const trimmed = query.trim()
  if (!trimmed.length) return []

  const prefixResults = await fetchPages(
    trimmed,
    'lexical',
    {
      generator: 'prefixsearch',
      gpssearch: trimmed,
      gpslimit: String(SEARCH_LIMIT),
      gpsnamespace: '0',
    },
    'intro',
    options,
  )
  if (prefixResults.length) return prefixResults

  return fetchPages(
    trimmed,
    'lexical',
    {
      generator: 'search',
      gsrsearch: trimmed,
      gsrlimit: String(SEARCH_LIMIT),
      gsrnamespace: '0',
    },
    'intro',
    options,
  )
}

/** Wikis where semantic search runs; every other wiki gets the lexical list only. */
const SEMANTIC_LANGS = new Set(['en'])

/** Whether the `lang` wiki gets the interleaved semantic + lexical list. */
export function supportsSemanticSearch(lang: string): boolean {
  return SEMANTIC_LANGS.has(lang)
}

/**
 * Semantic search: CirrusSearch full-text search with the `cirrusSemanticSearch`
 * flag — the same results as Special:Search?…&cirrusSemanticSearch. The Action API
 * warns "Unrecognized parameter" but CirrusSearch still honours the flag.
 * `list=search` runs alongside the generator to return each page's matched passage.
 */
export async function searchSemantic(
  query: string,
  options: { signal?: AbortSignal; lang?: string } = {},
): Promise<WikiSearchResult[]> {
  const trimmed = query.trim()
  if (!trimmed.length) return []

  return fetchPages(
    trimmed,
    'semantic',
    {
      generator: 'search',
      gsrsearch: trimmed,
      gsrlimit: String(SEARCH_LIMIT),
      gsrnamespace: '0',
      list: 'search',
      srsearch: trimmed,
      srlimit: String(SEARCH_LIMIT),
      srnamespace: '0',
      srprop: 'snippet|sectiontitle',
      // `hl` also marks the passage's answer with `searchmatch` (see answerFromSnippet).
      cirrusSemanticSearch: 'hl',
    },
    'snippet',
    options,
  )
}
