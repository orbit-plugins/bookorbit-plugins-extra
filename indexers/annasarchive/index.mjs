/**
 * Anna's Archive as a BookOrbit indexer plugin.
 *
 * A sibling of the other plugins in this folder, and here for the same reason: code that knows
 * about one particular source belongs to whoever runs that source, not to BookOrbit.
 *
 * One file, no dependencies, no BookOrbit imports. Everything it needs from the host arrives in
 * `host`, which is also what applies the address policy, the request deadline and the log
 * sanitising it is not trusted to apply itself.
 *
 * Anna's Archive serves both direct downloads and .torrent files for books, so a release can
 * resolve to either. The host's download client fetches whatever `resolveFile` returns; nothing
 * here speaks BitTorrent or the Anna's Archive download API directly.
 *
 * Anna's Archive mirrors move domains and reskin markup, so every selector below is an assumption
 * about the live mirror rather than a guarantee. A search that finds nothing usable still returns
 * what earlier pages found instead of throwing everything away, and a mirror that no longer looks
 * like this site fails the test rather than poisoning searches with misparsed rows.
 */

const SEARCH_PATH = '/search';
const DETAILS_PATH = '/book/';

/** A full result page of markup, with room to spare. Nothing is buffered past this. */
const MAX_SEARCH_BYTES = 4 * 1024 * 1024;
/** A refusal is a sentence, not a document: enough to read it, little enough to never buffer a page. */
const MAX_REFUSAL_BYTES = 8 * 1024;
const MAX_REFUSAL_CHARS = 200;

/**
 * What a browser looks like, because Node's own fetch does not: left to itself it announces
 * `user-agent: node` and a pair of wildcard accept headers.
 */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
const ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

/**
 * The results are listed in a grid/table. Anchor it by a stable id/class rather than position,
 * since a mirror's ads block can be the first table on the page.
 */

/**
 * Where each column sits. Positional, so a row with fewer cells than this is a header or a shape
 * change and is skipped rather than read at the wrong offsets.
 */
const MIN_ROW_CELLS = 5;
const TITLE_CELL = 0;
const AUTHOR_CELL = 1;
const YEAR_CELL = 2;
const SIZE_CELL = 3;
const MD5_CELL = 4;

/** Rows per page. Asked for more than one page ever needs so the common search is a single request. */
const PAGE_SIZE = 50;

/**
 * How far to page before giving up on finding more. Anna's Archive paginates, but the wanted
 * release is normally on page one; extra pages cost a full request each and are only worth it
 * while the limit is still unfilled.
 */
const MAX_PAGES = 3;

/**
 * The self-imposed ceiling on a whole search, against the 20 seconds `PER_INDEXER_TIMEOUT_MS`
 * allows one indexer. Under it rather than at it, because being cut off by the host loses every
 * row already collected, while stopping here returns them.
 */
const SEARCH_BUDGET_MS = 15_000;

/** An Anna's Archive book page is keyed by md5. */
const MD5_IN_HREF = /\/book\/([a-f0-9]{32})/i;
/** A direct download or torrent link on a book page. */
const DOWNLOAD_LINK_IN_HREF = /href="([^"]*(?:download|torrent|ipfs)[^"]*)"/i;

/** Only formats BookOrbit accepts; anything else is dropped. */
const ALLOWED_FORMATS = {
  ebook: ['epub', 'mobi', 'azw', 'azw3', 'fb2', 'djvu', 'pdf'],
  audiobook: ['mp3', 'm4a', 'm4b', 'ogg', 'flac'],
};

const DEFAULT_EBOOK_FORMATS = 'epub,mobi,pdf';
const DEFAULT_AUDIOBOOK_FORMATS = 'mp3,m4b';

export default {
  apiVersion: 1,
  version: '1.0.0',
  update: {
    manifestUrl: 'https://raw.githubusercontent.com/orbit-plugins/bookorbit-plugins-extra/main/updates/annasarchive.json',
    // Shared with every plugin in this repo; filled in by the release workflow at install time.
    ed25519PublicKey: 'W2ER7l0MxMLSxNvfpF5uNg421kAuGxlwlkyFUcpzHrk',
  },
  type: 'annasarchive',
  label: "Anna's Archive",
  requiresCredential: false,
  credentialKind: null,
  /**
   * One file per release, either a direct download or a .torrent. Anna's Archive carries ebooks
   * and audiobooks, so both media kinds are offered.
   */
  mediaKinds: ['ebook', 'audiobook'],
  supportsIsbnSearch: true,
  usesCategories: false,
  /** Seeders are only meaningful for torrent releases; left null for direct downloads. */
  seedsBack: false,
  defaultBaseUrl: 'https://annas-archive.org',
  baseUrlHint: 'The mirror you use, with no trailing path. Mirrors carry the same catalogue but differ in speed and uptime.',
  settingsFields: [
    {
      key: 'ebookFormats',
      type: 'string',
      label: 'Ebook formats',
      hint: 'Results in other formats are dropped because the archive has no format filter.',
      default: DEFAULT_EBOOK_FORMATS,
      format: 'list',
      options: ALLOWED_FORMATS.ebook,
      minItems: 1,
    },
    {
      key: 'audiobookFormats',
      type: 'string',
      label: 'Audiobook formats',
      hint: 'Results in other formats are dropped because the archive has no format filter.',
      default: DEFAULT_AUDIOBOOK_FORMATS,
      format: 'list',
      options: ALLOWED_FORMATS.audiobook,
      minItems: 1,
    },
  ],

  /**
   * One pass: title and author from the request. ISBN search is supported first when stated, then
   * a text pass fills the rest of the limit.
   */
  async search(query, config, host, signal) {
    const formats = configuredFormats(config, query.mediaKind);
    if (formats.length === 0) {
      throw host.fail('unsupportedMedium', `no ${query.mediaKind} formats are configured for this indexer`);
    }

    const found = { releases: [], seen: new Set(), started: Date.now(), slowestPageMs: 0, pages: 0 };

    const passes = [];
    if (/^\d{13}$/.test(query.isbn13 ?? '')) {
      passes.push({ req: query.isbn13, maxPages: 1, cap: Math.max(1, Math.floor(query.limit / 2)) });
    }
    passes.push({ req: host.buildSearchText(query), maxPages: MAX_PAGES, cap: query.limit });

    let failure = null;
    for (const pass of passes) {
      if (found.releases.length >= query.limit || signal?.aborted) break;
      if (Date.now() - found.started + found.slowestPageMs > SEARCH_BUDGET_MS) break;
      try {
        await readPass(pass, query, config, formats, host, signal, found);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure && found.releases.length === 0) throw failure;

    logSearch(host, config, query, found.releases.length, found.pages, found.started);
    return found.releases;
  },

  async test(config, host) {
    try {
      const html = await readPage(host, searchUrl(config, 'dune', 'ebook', 1).href, MAX_SEARCH_BYTES, config);
      if (!findResults(html)) {
        return { success: false, error: 'The mirror answered without a results block, so it is either not this site or its markup has changed' };
      }
      return { success: true, indexerName: "Anna's Archive" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      host.logger.warn(`[annasarchive.test] [fail] indexerId=${config.id} error="${message}" - test failed`);
      return { success: false, error: message };
    }
  },

  /** Resolved only after an approver picks a release. */
  async resolveFile(release, config, host) {
    const md5 = md5Of(release);
    if (!md5) throw host.fail('error', 'that release carries no md5, so there is nothing to download');

    const detailsUrl = new URL(`${baseOf(config)}${DETAILS_PATH}${md5}`);
    const html = await readPage(host, detailsUrl.href, MAX_SEARCH_BYTES, config);
    const download = DOWNLOAD_LINK_IN_HREF.exec(html);
    if (!download) throw host.fail('error', `the book page for ${release.title} carries no download link`);

    const url = new URL(download[1], detailsUrl.href).href;
    host.logger.log(
      `[annasarchive.resolve] [end] indexerId=${config.id} md5=${md5} - download link resolved`,
    );
    return toFile(url, release, host);
  },
};

function toFile(url, release, host) {
  const format = (release.format ?? '').toLowerCase();
  if (!format) throw host.fail('error', `"${release.title}" states no format, so there is no way to name the file it would be saved as`);
  const allowed = ALLOWED_FORMATS[release.mediaKind ?? 'ebook'] ?? [];
  if (!allowed.includes(format)) throw host.fail('error', `unknown ${release.mediaKind ?? 'ebook'} format "${format}"`);
  return {
    url,
    fileName: `${sanitizeName(release.title)}.${format}`,
    sizeBytes: release.sizeBytes ?? null,
    format,
  };
}

function toRelease(row, config, formats, mediaKind) {
  const cells = cellsOf(row);
  if (cells.length < MIN_ROW_CELLS) return null;

  const md5Link = firstAnchorHref(cells[MD5_CELL], '/book/');
  if (!md5Link) return null;
  const match = MD5_IN_HREF.exec(md5Link);
  const md5 = match ? match[1] : null;
  if (!md5) return null;

  const heading = stripTags(innerOfAnchor(cells[TITLE_CELL], '/book/'));
  if (!heading) return null;

  const format = formatOf(cellText(cells[SIZE_CELL]), heading);
  if (!format || !formats.includes(format)) return null;

  const sizeBytes = parseSize(cellText(cells[SIZE_CELL]));
  const author = trimTrailingSeparator(cellText(cells[AUTHOR_CELL]));
  const publishedAt = parseAdded(cellText(cells[YEAR_CELL]));

  return {
    guid: md5,
    ...readTitle(heading),
    infoUrl: `${baseOf(config)}/book/${md5}`,
    sizeBytes,
    seeders: null,
    leechers: null,
    format,
    language: 'en',
    mediaKind,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    primaryFileCount: 1,
  };
}

/**
 * Guess the release's format from its size cell ("10.2 MB (epub)") and fall back to inspecting
 * the heading. The archive doesn't always state the format in a column, so this is heuristic.
 */
function formatOf(sizeText, heading) {
  const text = (sizeText + ' ' + heading).toLowerCase();
  const order = ['epub', 'mobi', 'azw3', 'azw', 'fb2', 'djvu', 'pdf', 'mp3', 'm4b', 'm4a', 'ogg', 'flac'];
  for (const format of order) {
    if (text.includes(format)) return format;
  }
  return null;
}

function readTitle(heading) {
  const [bare] = heading.split(';');
  return {
    title: heading.replace(/\s*;\s*/g, ': '),
    ...(bare && bare.trim() !== heading ? { bookTitle: bare.trim() } : {}),
  };
}

function trimTrailingSeparator(value) {
  return value.replace(/[;,]+\s*$/, '').trim();
}

function searchUrl(config, text, mediaKind, page) {
  const url = new URL(`${baseOf(config)}${SEARCH_PATH}`);
  url.searchParams.set('q', text);
  // Left off the first page so the common search is the plain URL the site itself would produce.
  if (page > 1) url.searchParams.set('page', String(page));
  return url;
}

/** Worth a line because the page count is the one thing that explains a slow search. */
async function readPass(pass, query, config, formats, host, signal, found) {
  for (let page = 1; page <= pass.maxPages; page += 1) {
    const pageStarted = Date.now();

    let html;
    try {
      html = await readPage(host, searchUrl(config, pass.req, query.mediaKind, page).href, MAX_SEARCH_BYTES, config);
    } catch (error) {
      if (page === 1) throw error;
      host.logger.warn(
        `[annasarchive.search] [fail] indexerId=${config.id} page=${page} found=${found.releases.length} ` +
          `error="${error instanceof Error ? error.message : String(error)}" - keeping what earlier pages found`,
      );
      return;
    }

    found.slowestPageMs = Math.max(found.slowestPageMs, Date.now() - pageStarted);

    const results = findResults(html);
    if (!results) {
      if (page === 1) {
        throw host.fail('unreachable', 'the mirror answered without a results block, so it is either not this site or its markup has changed');
      }
      return;
    }

    const rows = rowsOf(results);
    found.pages += 1;

    for (const row of rows) {
      const release = toRelease(row, config, formats, query.mediaKind);
      if (!release || found.seen.has(release.guid)) continue;
      found.seen.add(release.guid);
      found.releases.push(release);
      if (found.releases.length >= pass.cap) return;
    }

    if (rows.filter((row) => MD5_IN_HREF.test(row)).length < PAGE_SIZE) return;
    if (signal?.aborted) return;
    if (Date.now() - found.started + found.slowestPageMs > SEARCH_BUDGET_MS) return;
  }
}

function logSearch(host, config, query, found, pages, started) {
  host.logger.log(
    `[annasarchive.search] [end] indexerId=${config.id} medium=${query.mediaKind} language=${query.language ?? 'any'} ` +
      `pages=${pages} found=${found} durationMs=${Date.now() - started} - search finished`,
  );
}

function configuredFormats(config, mediaKind) {
  const allowed = ALLOWED_FORMATS[mediaKind] ?? [];
  if (allowed.length === 0) return [];
  const raw = config.settings?.[`${mediaKind}Formats`];

  return splitList(typeof raw === 'string' && raw.trim() ? raw : (mediaKind === 'audiobook' ? DEFAULT_AUDIOBOOK_FORMATS : DEFAULT_EBOOK_FORMATS))
    .map((format) => format.toLowerCase().replace(/^\./, ''))
    .filter((format, index, all) => allowed.includes(format) && all.indexOf(format) === index);
}

function splitList(value) {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function baseOf(config) {
  return config.baseUrl.replace(/\/+$/, '');
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A fetch and a bounded read, with the failures a public mirror actually has. */
async function readPage(host, url, limit, config) {
  const response = await host.fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT, Accept: HTML_ACCEPT, 'Accept-Language': ACCEPT_LANGUAGE },
  });

  if (response.status === 429) throw host.fail('throttled', 'the mirror is rate limiting us');
  if (!response.ok) throw host.fail('error', `the mirror answered ${response.status}${await readRefusal(response)}`);

  const text = await readBoundedText(response, limit);
  if (text.length === 0) throw host.fail('unreachable', 'the mirror answered with an empty page');
  host.logger.log(`[annasarchive.fetch] [end] indexerId=${config.id} host=${hostOf(url)} bytes=${text.length} - page read`);
  return text;
}

async function readBoundedText(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function readRefusal(response) {
  const flattened = stripTags(await readBoundedText(response, MAX_REFUSAL_BYTES));
  return flattened ? `: ${flattened.slice(0, MAX_REFUSAL_CHARS)}` : '';
}

/**
 * The end of the tag that starts at `start`, skipping any `>` sitting inside a quoted attribute.
 */
function tagEnd(html, start) {
  let quote = '';
  for (let index = start; index < html.length; index += 1) {
    const character = html[index];
    if (quote) {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return -1;
}

function findResults(html) {
  const marker = /data-testid=["']search-results["']/i.exec(html);
  if (!marker) return null;
  const open = tagEnd(html, marker.index);
  if (open === -1) return null;
  const close = html.toLowerCase().indexOf('</div>', open);
  return close === -1 ? html.slice(open + 1) : html.slice(open + 1, close);
}

function rowsOf(results) {
  return [...results.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((match) => match[1]).filter((row) => /<td\b/i.test(row));
}

function cellsOf(row) {
  const cells = [];
  const opens = /<td\b/gi;
  let match;
  while ((match = opens.exec(row)) !== null) {
    const open = tagEnd(row, match.index);
    if (open === -1) break;
    const close = row.toLowerCase().indexOf('</td>', open);
    if (close === -1) {
      cells.push(row.slice(open + 1));
      break;
    }
    cells.push(row.slice(open + 1, close));
    opens.lastIndex = close;
  }
  return cells;
}

/** The href of the first anchor whose href contains `needle`. */
function firstAnchorHref(cell, needle) {
  if (cell === undefined) return '';
  const opens = /<a\b/gi;
  let match;
  while ((match = opens.exec(cell)) !== null) {
    const open = tagEnd(cell, match.index);
    if (open === -1) return '';
    const tag = cell.slice(match.index, open + 1);
    const href = /href=["']([^"']*)["']/i.exec(tag);
    if (href && tag.includes(needle)) return href[1];
    opens.lastIndex = anchorClose(cell, open);
  }
  return '';
}

/** The inner HTML of the first anchor whose href contains `needle`. */
function innerOfAnchor(cell, needle) {
  if (cell === undefined) return '';
  const opens = /<a\b/gi;
  let match;
  while ((match = opens.exec(cell)) !== null) {
    const open = tagEnd(cell, match.index);
    if (open === -1) return '';
    const tag = cell.slice(match.index, open + 1);
    const close = cell.toLowerCase().indexOf('</a>', open);
    if (close === -1) return '';
    if (tag.includes(needle)) return cell.slice(open + 1, close);
    opens.lastIndex = anchorClose(cell, close);
  }
  return '';
}

/** The position just after the `</a>` that closes the anchor opened at `index`. */
function anchorClose(cell, index) {
  const close = cell.toLowerCase().indexOf('</a>', index);
  return close === -1 ? cell.length : close + 4;
}

function cellText(cell) {
  return cell === undefined ? '' : stripTags(cell);
}

function stripTags(html) {
  let out = '';
  let cursor = 0;
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor);
    if (open === -1) {
      out += html.slice(cursor);
      break;
    }
    out += html.slice(cursor, open);
    const close = tagEnd(html, open);
    if (close === -1) break;
    cursor = close + 1;
  }
  return normalizeText(out);
}

function normalizeText(value) {
  return decodeEntities(value).replace(/\s+/g, ' ').trim();
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value) {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    if (body[0] !== '#') return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function parseAdded(value) {
  const match = /^(\d{4})[-/](\d{2})[-/](\d{2})/.exec(value.trim());
  if (!match) return undefined;
  const parsed = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function parseSize(value) {
  const match = /^\s*([\d.]+)\s*([KMGT]?i?B)/i.exec(String(value).replace(/,/g, ''));
  if (!match) return null;
  const units = { b: 1, kb: 1000, kib: 1024, mb: 1000 ** 2, mib: 1024 ** 2, gb: 1000 ** 3, gib: 1024 ** 3, tb: 1000 ** 4, tib: 1024 ** 4 };
  const bytes = Number(match[1]) * (units[match[2].toLowerCase()] ?? 1);
  return Number.isFinite(bytes) ? Math.round(bytes) : null;
}

function md5Of(release) {
  const guid = typeof release.guid === 'string' ? release.guid.trim().toLowerCase() : '';
  return /^[a-f0-9]{32}$/.test(guid) ? guid : null;
}

function sanitizeName(title) {
  return (
    title
      .replace(/[^\p{L}\p{N}\s.-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'book'
  );
}
