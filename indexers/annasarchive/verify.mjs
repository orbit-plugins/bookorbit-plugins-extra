/**
 * Exercises the plugin against hand-written fixtures, since Anna's Archive mirrors move domains
 * and could not be fetched when this was written. The parser is still exercised on the shape of
 * markup it has to survive. Run with: node verify.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import plugin from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, 'fixtures', name), 'utf8');

const SEARCH = fixture('search.html');
const BOOK_PAGE = fixture('book-page.html');
const NO_RESULTS = fixture('no-results.html');

let pass = 0;
let fail = 0;
const ok = (name, condition, extra) => {
  if (condition) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
};

function makeHost(responder) {
  const reqs = [];
  return {
    reqs,
    get calls() {
      return reqs.map((entry) => entry.url);
    },
    fetch: async (url, init) => {
      reqs.push({ url, init });
      return responder(url, init);
    },
    logger: { log: () => {}, warn: () => {} },
    // Mirrors server/src/modules/book-request/indexers/search-text.ts
    buildSearchText: (q) =>
      [q.title.replace(/[([{][^)\]}]*[)\]}]/g, ' ').replace(/\s+/g, ' ').trim() || q.title, q.author]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    saveCredential: async () => {},
    fail: (failure, message) => Object.assign(new Error(message), { failure }),
  };
}

const res = (body, init = {}) => new Response(body, { status: init.status ?? 200, headers: init.headers ?? {} });
const cfg = (over = {}) => ({
  id: 7,
  name: "Anna's Archive",
  baseUrl: 'https://annas-archive.org/',
  credential: null,
  allowPrivateAddress: false,
  categories: { ebook: [], audiobook: [] },
  settings: {},
  ...over,
});
const query = {
  title: 'Project Hail Mary',
  author: 'Andy Weir',
  isbn13: null,
  mediaKind: 'ebook',
  language: null,
  limit: 20,
};

console.log('descriptor');
ok('type slug', plugin.type === 'annasarchive');
ok('plugin version', plugin.version === '1.0.0');
ok('signed update channel', /^https:\/\//.test(plugin.update?.manifestUrl ?? '') && /^[A-Za-z0-9_-]{43}$/.test(plugin.update?.ed25519PublicKey ?? ''));
ok('no credential of any kind', plugin.requiresCredential === false && plugin.credentialKind === null);
ok('resolveFile only', typeof plugin.resolveFile === 'function' && plugin.fetchTorrentFile === undefined);
ok('declares exact ISBN search', plugin.supportsIsbnSearch === true);
ok('media kinds', JSON.stringify(plugin.mediaKinds) === '["ebook","audiobook"]');
ok('offers both format settings', plugin.settingsFields.some((f) => f.key === 'ebookFormats') && plugin.settingsFields.some((f) => f.key === 'audiobookFormats'));

console.log('search against the hand-written results page');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search(query, cfg(), host);
  const url = new URL(host.calls[0]);

  ok('searches by title and author', url.searchParams.get('q') === 'Project Hail Mary Andy Weir', url.searchParams.get('q'));
  ok('no page parameter on the first page', new URL(host.calls[0]).searchParams.has('page') === false);

  ok('rows parsed', out.length > 0, out.length);
  const first = out[0];
  ok('title read from the anchor', first.title === 'Project Hail Mary', JSON.stringify(first.title));
  ok('author read', first.author === 'Andy Weir', JSON.stringify(first.author));
  ok('md5 guid', /^[a-f0-9]{32}$/.test(first.guid), first.guid);
  ok('format detected from size cell', first.format === 'epub', first.format);
  ok('size parsed', first.sizeBytes === 2100000, first.sizeBytes);
  ok('year becomes publishedAt', first.publishedAt === '2021-01-01T00:00:00.000Z', first.publishedAt);
  ok('seeders and leechers null', first.seeders === null && first.leechers === null);
  ok('one file per release', first.primaryFileCount === 1);
  ok('links the book page on the configured mirror', /^https:\/\/annas-archive\.org\/book\/[a-f0-9]{32}$/.test(first.infoUrl ?? ''), first.infoUrl);
  ok('every row states a usable format', out.every((r) => ['epub', 'mobi', 'azw', 'azw3', 'fb2', 'djvu', 'pdf'].includes(r.format)));
  ok('every row carries an md5', out.every((r) => /^[a-f0-9]{32}$/.test(r.guid)));
  ok('no row has an empty title', out.every((r) => r.title.length > 0));

  const mobi = out.find((r) => r.title === 'Dune');
  ok('mobi detected from size cell', mobi.format === 'mobi', mobi.format);
  const pdf = out.find((r) => r.title === 'Dead of Winter');
  ok('pdf detected from size cell', pdf.format === 'pdf', pdf.format);
}

console.log('format setting narrows results');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search(query, cfg({ settings: { ebookFormats: 'pdf' } }), host);
  ok('format setting narrows results', out.every((r) => r.format === 'pdf'), out.map((r) => r.format));
  ok('at least one pdf remains', out.length > 0, out.length);
}
{
  const host = makeHost(() => res(SEARCH));
  const err = await plugin.search(query, cfg({ settings: { ebookFormats: 'm4b,flac' } }), host).catch((e) => e);
  ok('no usable format is unsupportedMedium', err.failure === 'unsupportedMedium', err.failure);
  ok('and costs no request', host.calls.length === 0);
}

console.log('a medium this source does not carry');
{
  const host = makeHost(() => res(SEARCH));
  const err = await plugin.search({ ...query, mediaKind: 'comic' }, cfg(), host).catch((e) => e);
  ok('refuses a comic search as unsupported', err.failure === 'unsupportedMedium', err.failure);
  ok('and asks the site nothing', host.calls.length === 0, host.calls.length);
}

console.log('search options and failures');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search({ ...query, limit: 2 }, cfg(), host);
  ok('limit honoured', out.length <= 2, out.length);
}
{
  const host = makeHost(() => res('<html><body><p>nothing like this site</p></body></html>'));
  const err = await plugin.search(query, cfg(), host).catch((e) => e);
  ok('missing results block is not reported as empty', err.failure === 'unreachable', err.failure);
}
{
  const host = makeHost(() => res(NO_RESULTS));
  const out = await plugin.search(query, cfg(), host).catch((e) => e);
  ok('a zero-hit page is empty, not a failure', Array.isArray(out) && out.length === 0, out.failure ?? out);
  ok('and costs exactly one request', host.calls.length === 1, host.calls.length);
}
{
  const host = makeHost(() => res('boom', { status: 500 }));
  const err = await plugin.search(query, cfg(), host).catch((error) => error);
  ok('500 fails the search', err.failure === 'error', err.failure);
  ok('and reports the status', /500/.test(err.message), err.message);
}
{
  const host = makeHost(() => res(SEARCH));
  await plugin.search(query, cfg(), host);
  const h = host.reqs[0].init.headers;
  ok('browser user agent', h['User-Agent'].startsWith('Mozilla/5.0'));
  ok('accept-language is not a wildcard', h['Accept-Language'] === 'en-US,en;q=0.9');
}

console.log('the isbn pass');
{
  const host = makeHost((url) => res(new URL(url).searchParams.get('q') === '9780593135211' ? SEARCH : NO_RESULTS));
  const out = await plugin.search({ ...query, isbn13: '9780593135211' }, cfg(), host);
  const first = new URL(host.calls[0]);
  ok('the isbn pass goes first', first.searchParams.get('q') === '9780593135211', first.searchParams.get('q'));
  ok('its rows are kept', out.length > 0, out.length);
}
{
  const host = makeHost(() => res(NO_RESULTS));
  const out = await plugin.search({ ...query, isbn13: '9781728270258' }, cfg(), host).catch((e) => e);
  ok('both passes empty is an empty result, not a failure', Array.isArray(out) && out.length === 0, out.failure ?? out);
}

console.log('resolveFile');
const release = { guid: 'd41d8cd98f00b204e9800998ecf8427e', title: 'Project Hail Mary', format: 'epub', sizeBytes: 2100000 };
{
  const host = makeHost(() => res(BOOK_PAGE));
  const file = await plugin.resolveFile(release, cfg(), host);
  ok('resolves a download link', /download/.test(file.url), file.url);
  ok('filename from the release', file.fileName === 'Project Hail Mary.epub', file.fileName);
  ok('format carried', file.format === 'epub');
  ok('size carried', file.sizeBytes === 2100000);
}
{
  const host = makeHost(() => res(''));
  const err = await plugin.resolveFile({ ...release, guid: 'not-an-md5' }, cfg(), host).catch((e) => e);
  ok('bad guid refused before any request', host.calls.length === 0 && err.failure === 'error');
}
{
  const host = makeHost(() => res(BOOK_PAGE));
  const err = await plugin.resolveFile({ ...release, format: undefined }, cfg(), host).catch((e) => e);
  ok('a release with no format is refused, not guessed', err.failure === 'error', err.message);
}

console.log('test()');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.test(cfg(), host);
  ok('test succeeds on a real page', out.success === true && out.indexerName === "Anna's Archive");
}
{
  const host = makeHost(() => res('<html>not this site</html>'));
  const out = await plugin.test(cfg(), host);
  ok('test fails on a page with no results block', out.success === false, out.error);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
