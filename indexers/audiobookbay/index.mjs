/**
 * Audiobook Bay as a BookOrbit indexer plugin.
 *
 * A sibling of the other plugins in this folder, and here for the same reason: code that knows
 * about one particular source belongs to whoever runs that source, not to BookOrbit.
 *
 * One file, no dependencies, no BookOrbit imports. Everything it needs from the host arrives in
 * `host`, which is also what applies the address policy, the request deadline and the log
 * sanitising it is not trusted to apply itself.
 *
 * A tracker. It serves .torrent files / magnet links rather than the audio itself, so this
 * declares `resolveFile` returning a download URL and reports swarm counts. The host's download
 * client fetches the .torrent or magnet; nothing here speaks the BitTorrent protocol.
 *
 * Audiobook Bay's mirrors move domains and reskin markup, so every selector below is an
 * assumption about the live mirror rather than a guarantee. A search that finds nothing usable
 * still returns what earlier pages found instead of throwing everything away, and a mirror that
 * no longer looks like this site fails the test rather than poisoning searches with misparsed rows.
 *
 * Three behaviours of the live site drive the code below:
 *  - its search is only reached with a lower-case `?s=`; an upper-case letter makes it redirect
 *    to the homepage, which is why every search used to return the same recent releases;
 *  - results page by path (`/page/2/?s=...`) and print `Format:` / `File Size:` in each post's
 *    `div.postContent` meta line;
 *  - the `.torrent` buttons need a login, but the Info Hash is public, so downloads are resolved
 *    as magnets built from it.
 */

const SEARCH_PATH = '/?s={q}';
/** Audiobook Bay pages by path, not by query string: `/page/2/?s=...`. */
const PAGE_PATH = '/page/{page}/?s={q}';

/** A full result page of markup, with room to spare. Nothing is buffered past this. */
const MAX_SEARCH_BYTES = 4 * 1024 * 1024;
/** A refusal is a sentence, not a document: enough to read it, little enough to never buffer a page. */
const MAX_REFUSAL_BYTES = 8 * 1024;
const MAX_REFUSAL_CHARS = 200;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
const ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

/** Each search result is a `div.post` block; class may use single or double quotes. */
const POST_MARKER = "class='post'";
const POST_MARKER_DOUBLE = 'class="post"';

/** The title anchor inside each post: `div.postTitle > h2 > a`. */
const TITLE_MARKER = "class='postTitle'";
const TITLE_MARKER_DOUBLE = 'class="postTitle"';

/** The per-result meta line (`Format:`, `File Size:`) inside `div.postContent`. */
const POST_CONTENT_MARKER = "class='postContent'";
const POST_CONTENT_MARKER_DOUBLE = 'class="postContent"';

/** A magnet link on a details page. */
const MAGNET_LINK_IN_HREF = /href=["'](magnet:\?[^"']*)["']/i;

/** A direct .torrent link on a details page. */
const TORRENT_DOWNLOAD_IN_HREF = /href=["']([^"']*\.torrent(?:\?[^"']*)?)["']/i;

/** The public info hash on a details page; the .torrent buttons need a login, this does not. */
const INFO_HASH_IN_ROW = /Info Hash:?\s*<\/td>\s*<td[^>]*>\s*([a-fA-F0-9]{40}|[A-Z2-7]{32})\s*<\/td>/i;

/** Announce URLs and trackers listed on a details page, used to prime the magnet. */
const TRACKER_IN_ROW = /<td[^>]*>\s*(?:Announce URL|Tracker):?\s*<\/td>\s*<td[^>]*>\s*([^<]+?)\s*<\/td>/gi;

/** `Format: MP3` and `File Size: 1.12 GBs` as printed in a result's meta line. */
const FORMAT_IN_META = /format:\s*([a-z0-9]+)/i;
const SIZE_IN_META = /file\s*size:\s*([\d.,]+)\s*([kmgt]?b)/i;

/** AudioBook Bay states the release's audio format in its own words; normalise to what BookOrbit accepts. */
const FORMAT_ALIASES = {
  mp3: 'mp3', mpeg: 'mp3', mp3cbr: 'mp3', mp3vbr: 'mp3',
  m4b: 'm4b', m4a: 'm4a', aac: 'm4a', ogg: 'ogg', flac: 'flac',
};

/** Only formats BookOrbit accepts for audiobooks; anything else is dropped. */
const ALLOWED_FORMATS = ['mp3', 'm4a', 'm4b', 'ogg', 'flac'];

const DEFAULT_AUDIOBOOK_FORMATS = 'mp3,m4b';

export default {
  apiVersion: 1,
  version: '1.4.0',
  update: {
    manifestUrl: 'https://raw.githubusercontent.com/orbit-plugins/bookorbit-plugins-extra/main/updates/audiobookbay.json',
    // Shared with every plugin in this repo; filled in by the release workflow at install time.
    ed25519PublicKey: 'W2ER7l0MxMLSxNvfpF5uNg421kAuGxlwlkyFUcpzHrk',
  },
  type: 'audiobookbay',
  label: 'Audiobook Bay',
  requiresCredential: false,
  credentialKind: null,
  /**
   * One .torrent per release, which the download client opens. No cover art, no ISBN: audiobook
   * releases on this tracker are identified by title, author and narrator.
   */
  mediaKinds: ['audiobook'],
  supportsIsbnSearch: false,
  usesCategories: false,
  /** The search results carry no swarm counts, so seeders and leechers are null. */
  seedsBack: false,
  defaultBaseUrl: 'https://audiobookbay.lu',
  baseUrlHint: 'The mirror you use, with no trailing path. Mirrors carry the same catalogue but differ in speed and uptime.',
  settingsFields: [
    {
      key: 'audiobookFormats',
      type: 'string',
      label: 'Audiobook formats',
      hint: 'Results in other formats are dropped because the tracker has no format filter.',
      default: DEFAULT_AUDIOBOOK_FORMATS,
      format: 'list',
      options: ALLOWED_FORMATS,
      minItems: 1,
    },
  ],

  /**
   * One pass: title and author from the request. Searches `/?s={q}` and walks pages
   * until the limit is filled or no more posts appear.
   */
  async search(query, config, host, signal) {
    const formats = configuredFormats(config, query.mediaKind);
    if (formats.length === 0) {
      throw host.fail('unsupportedMedium', `no ${query.mediaKind} formats are configured for this indexer`);
    }

    const searchText = host.buildSearchText(query);
    if (!searchText) throw host.fail('error', 'the request states no title or author to search for');

    const found = { releases: [], seen: new Set(), started: Date.now(), slowestPageMs: 0, pages: 0 };

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      if (found.releases.length >= query.limit || signal?.aborted) break;
      if (Date.now() - found.started + found.slowestPageMs > SEARCH_BUDGET_MS) break;

      const pageStarted = Date.now();
      const pageUrl = searchUrl(config, searchText, page).href;
      let html;
      try {
        const fetched = await readPage(host, pageUrl, MAX_SEARCH_BYTES, config);
        if (redirectedAway(pageUrl, fetched.finalUrl)) {
          host.logger.warn(
            `[audiobookbay.search] [end] indexerId=${config.id} query="${searchText}" - the mirror redirected ` +
              `the search to its homepage, so nothing was actually searched; returning what earlier pages found`,
          );
          return found.releases;
        }
        html = fetched.text;
      } catch (error) {
        if (page === 1) throw error;
        host.logger.warn(
          `[audiobookbay.search] [fail] indexerId=${config.id} page=${page} found=${found.releases.length} ` +
            `error="${error instanceof Error ? error.message : String(error)}" - keeping what earlier pages found`,
        );
        return found.releases;
      }

      found.slowestPageMs = Math.max(found.slowestPageMs, Date.now() - pageStarted);
      found.pages += 1;

      const posts = postsOf(html);
      if (posts.length === 0) {
        // No more results on this page: stop paging, everything already found stands.
        return found.releases;
      }

      for (const post of posts) {
        const release = toRelease(post, config, formats);
        if (!release || found.seen.has(release.guid)) continue;
        found.seen.add(release.guid);
        found.releases.push(release);
        if (found.releases.length >= query.limit) return found.releases;
      }

      // A mirror that repeats an out-of-range page instead of returning nothing still ends here,
      // because every release on it is already in `seen` and the loop is capped by MAX_PAGES.
      if (signal?.aborted) return found.releases;
      if (Date.now() - found.started + found.slowestPageMs > SEARCH_BUDGET_MS) return found.releases;
    }

    logSearch(host, config, query, found.releases.length, found.pages, found.started);
    return found.releases;
  },

  async test(config, host) {
    try {
      const html = (await readPage(host, searchUrl(config, 'dune', 1).href, MAX_SEARCH_BYTES, config)).text;
      if (postsOf(html).length === 0) {
        return { success: false, error: 'The mirror answered without any results posts, so it is either not this site or its markup has changed' };
      }
      return { success: true, indexerName: 'Audiobook Bay' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      host.logger.warn(`[audiobookbay.test] [fail] indexerId=${config.id} error="${message}" - test failed`);
      return { success: false, error: message };
    }
  },

  /** Resolved only after an approver picks a release. */
  async resolveFile(release, config, host) {
    const detailsUrl = new URL(release.infoUrl);
    const html = (await readPage(host, detailsUrl.href, MAX_SEARCH_BYTES, config)).text;

    // The .torrent buttons on this site send a logged-out visitor to a login page, so a magnet
    // built from the page's public Info Hash is what a download client can actually use. Fall
    // back to a direct .torrent link only when the mirror offers one that needs no login.
    const magnet = magnetOf(html, release);
    const url = magnet ?? directTorrentOf(html, detailsUrl);
    if (!url) throw host.fail('error', `the details page for ${release.title} carries no info hash or .torrent link`);
    const format = magnet ? 'magnet' : 'torrent';
    const sizeBytes = release.sizeBytes ?? pageSizeOf(html);

    host.logger.log(
      `[audiobookbay.resolve] [end] indexerId=${config.id} - download link resolved`,
    );
    return {
      url,
      fileName: `${sanitizeName(release.title)}.${format}`,
      sizeBytes,
      format,
    };
  },
};

function toRelease(post, config, formats) {
  // Title anchor: div.postTitle > h2 > a (try single and double quotes)
  let titleAnchor = firstTagWithHref(post, TITLE_MARKER, '<a ');
  if (!titleAnchor) titleAnchor = firstTagWithHref(post, TITLE_MARKER_DOUBLE, '<a ');
  if (!titleAnchor) return null;
  const titleMatch = /<a[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/i.exec(titleAnchor);
  if (!titleMatch) return null;
  const detailsPath = titleMatch[1];
  const heading = stripTags(titleMatch[2]);
  if (!heading) return null;

  // Details page URL: the title link href may be relative or absolute.
  const infoUrl = new URL(detailsPath, `${baseOf(config)}/`).href;

  // Results usually print a meta line with the real format and size:
  //   Format: <span>M4B</span> / Bitrate: <span>?</span>
  //   File Size: <span>1.12</span> GBs
  // The heading sometimes names the format too (e.g. "... [M4B]"), so it is the fallback,
  // and mp3 is the last resort because most releases on this tracker are mp3.
  const meta = statedDetails(postContent(post));
  let format;
  if (meta.stated) {
    // The result states its own format, so believe it: a stated PDF/EPUB is not an audiobook.
    if (!meta.format) return null;
    format = meta.format;
  } else {
    format = formatOf(heading) ?? 'mp3';
  }
  if (!formats.includes(format)) return null;

  // Use the details-page path as the guid.
  const guid = detailsPath.replace(/[^a-z0-9]/gi, '').toLowerCase() || heading.replace(/\s+/g, '-').toLowerCase();

  return {
    guid,
    title: heading,
    infoUrl,
    sizeBytes: meta.sizeBytes,
    seeders: null,
    leechers: null,
    format,
    language: 'en',
    primaryFileCount: 1,
  };
}

/** Splits the HTML into individual `div.post` blocks, handling single and double quotes. */
function postsOf(html) {
  const posts = [];
  let index = 0;
  while (true) {
    const single = html.indexOf(POST_MARKER, index);
    const double = html.indexOf(POST_MARKER_DOUBLE, index);
    let found = -1;
    let marker = '';
    if (single === -1 && double === -1) break;
    if (single === -1) { found = double; marker = POST_MARKER_DOUBLE; }
    else if (double === -1) { found = single; marker = POST_MARKER; }
    else if (single < double) { found = single; marker = POST_MARKER; }
    else { found = double; marker = POST_MARKER_DOUBLE; }

    const contentStart = found + marker.length;
    let depth = 1;
    let cursor = contentStart;
    while (cursor < html.length && depth > 0) {
      const nextOpen = html.indexOf('<div', cursor);
      const nextClose = html.indexOf('</div>', cursor);
      if (nextClose === -1) break;
      if (nextOpen === -1 || nextOpen > nextClose) {
        depth -= 1;
        cursor = nextClose + 6;
        if (depth === 0) {
          posts.push(html.slice(contentStart, nextClose));
        }
      } else {
        depth += 1;
        cursor = nextOpen + 1;
      }
    }
    index = contentStart;
  }
  return posts;
}

/** The first `<a ...>` tag inside the first block that starts with `containerMarker`. */
function firstTagWithHref(html, containerMarker, tagMarker) {
  const start = html.indexOf(containerMarker);
  if (start === -1) return '';
  const from = html.indexOf(tagMarker, start);
  if (from === -1) return '';
  const open = tagEnd(html, from);
  if (open === -1) return '';
  const close = html.indexOf('</a>', open);
  if (close === -1) return '';
  return html.slice(from, close + 4);
}

/** The inner HTML of the first div whose class attribute contains `marker`, with divs balanced. */
function divBlockOf(html, marker) {
  const start = html.indexOf(marker);
  if (start === -1) return '';
  const open = tagEnd(html, start);
  if (open === -1) return '';
  let depth = 1;
  let cursor = open + 1;
  while (cursor < html.length && depth > 0) {
    const nextOpen = html.indexOf('<div', cursor);
    const nextClose = html.indexOf('</div>', cursor);
    if (nextClose === -1) break;
    if (nextOpen === -1 || nextOpen > nextClose) {
      depth -= 1;
      cursor = nextClose + 6;
      if (depth === 0) return html.slice(open + 1, nextClose);
    } else {
      depth += 1;
      cursor = nextOpen + 1;
    }
  }
  return html.slice(open + 1);
}

/** The `div.postContent` text of a result, including the meta line after the cover block. */
function postContent(post) {
  let inner = divBlockOf(post, POST_CONTENT_MARKER);
  if (!inner) inner = divBlockOf(post, POST_CONTENT_MARKER_DOUBLE);
  return stripTags(inner);
}

/** The state format and size a result prints about itself, if its poster filled them in. */
function statedDetails(content) {
  const formatMatch = FORMAT_IN_META.exec(content);
  const sizeMatch = SIZE_IN_META.exec(content);
  return {
    stated: Boolean(formatMatch),
    format: formatMatch ? normalizeFormat(formatMatch[1]) : null,
    sizeBytes: sizeMatch ? sizeBytesOf(sizeMatch[1], sizeMatch[2]) : null,
  };
}

/** `1.12 GBs` -> bytes. Sizes on the site use binary units. */
function sizeBytesOf(value, unit) {
  const quantity = Number.parseFloat(value.replace(/,/g, ''));
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  const power = { b: 0, kb: 1, mb: 2, gb: 3, tb: 4 }[unit.toLowerCase()] ?? 0;
  return Math.round(quantity * 1024 ** power);
}

/** A torrent file's size from a details page, for releases whose search result did not state one. */
function pageSizeOf(html) {
  const sizeMatch = SIZE_IN_META.exec(stripTags(html));
  return sizeMatch ? sizeBytesOf(sizeMatch[1], sizeMatch[2]) : null;
}

function normalizeFormat(token) {
  return FORMAT_ALIASES[token.toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null;
}

/** Detect the audiobook format from a heading, matching whole words only ("MP3", "M4B", ...). */
function formatOf(text) {
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
    const format = FORMAT_ALIASES[token];
    if (format) return format;
  }
  return null;
}

/** A magnet link for a details page: an existing one, else one built from the public Info Hash. */
function magnetOf(html, release) {
  const existing = MAGNET_LINK_IN_HREF.exec(html);
  if (existing) return existing[1];

  const hash = INFO_HASH_IN_ROW.exec(html);
  if (!hash) return null;

  const parts = [`xt=urn:btih:${hash[1].toLowerCase()}`];
  parts.push(`dn=${encodeURIComponent(release.title)}`);
  for (const tracker of trackersOf(html)) parts.push(`tr=${encodeURIComponent(tracker)}`);
  return `magnet:?${parts.join('&')}`;
}

/** Announce URLs and trackers listed on a details page, de-duplicated, in page order. */
function trackersOf(html) {
  const found = [];
  TRACKER_IN_ROW.lastIndex = 0;
  let match;
  while ((match = TRACKER_IN_ROW.exec(html)) !== null) {
    const tracker = decodeEntities(match[1].trim());
    if (tracker && !found.includes(tracker)) found.push(tracker);
  }
  return found.slice(0, 10);
}

/** A direct .torrent link, when the mirror serves one that does not need a login. */
function directTorrentOf(html, detailsUrl) {
  const match = TORRENT_DOWNLOAD_IN_HREF.exec(html);
  if (!match) return null;
  try {
    return new URL(decodeEntities(match[1]), detailsUrl.href).href;
  } catch {
    return null;
  }
}

const MAX_PAGES = 5;
const SEARCH_BUDGET_MS = 15_000;

function searchUrl(config, searchText, page) {
  // The site 301s any `?s=` query containing an upper-case letter back to its homepage, which
  // lists the same recent releases no matter what was asked for. Its own search form submits
  // lower-case text, so normalise before building the URL.
  const query = encodeURIComponent(searchText.toLowerCase());
  const path = page > 1 ? PAGE_PATH.replace('{page}', String(page)).replace('{q}', query) : SEARCH_PATH.replace('{q}', query);
  const url = new URL(`${baseOf(config)}${path}`);
  url.searchParams.set('cat', 'undefined,undefined');
  return url;
}

/**
 * True when a search request came back as the mirror's homepage instead of a results page.
 * That happens when the site redirects `?s=...` away (for example a query it will not handle);
 * the homepage is full of result-shaped posts, so without this check every search would return
 * the same recent releases.
 */
function redirectedAway(requestedHref, finalUrl) {
  if (!finalUrl) return false;
  try {
    const requested = new URL(requestedHref);
    const final = new URL(finalUrl);
    return requested.searchParams.has('s') && !final.searchParams.has('s');
  } catch {
    return false;
  }
}

function logSearch(host, config, query, found, pages, started) {
  host.logger.log(
    `[audiobookbay.search] [end] indexerId=${config.id} medium=${query.mediaKind} language=${query.language ?? 'any'} ` +
      `pages=${pages} found=${found} durationMs=${Date.now() - started} - search finished`,
  );
}

function configuredFormats(config, mediaKind) {
  const allowed = ALLOWED_FORMATS;
  if (allowed.length === 0) return [];
  const raw = config.settings?.audiobookFormats;

  return splitList(typeof raw === 'string' && raw.trim() ? raw : DEFAULT_AUDIOBOOK_FORMATS)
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

/** A fetch and a bounded read, with the failures a public tracker actually has. */
async function readPage(host, url, limit, config) {
  const response = await host.fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT, Accept: HTML_ACCEPT, 'Accept-Language': ACCEPT_LANGUAGE },
  });

  if (response.status === 429) throw host.fail('throttled', 'the tracker is rate limiting us');
  if (!response.ok) throw host.fail('error', `the tracker answered ${response.status}${await readRefusal(response)}`);

  const text = await readBoundedText(response, limit);
  if (text.length === 0) throw host.fail('unreachable', 'the tracker answered with an empty page');
  host.logger.log(`[audiobookbay.fetch] [end] indexerId=${config.id} host=${hostOf(url)} bytes=${text.length} - page read`);
  return { text, finalUrl: typeof response.url === 'string' ? response.url : '' };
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

function sanitizeName(title) {
  return (
    title
      .replace(/[^\p{L}\p{N}\s.-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'audiobook'
  );
}
