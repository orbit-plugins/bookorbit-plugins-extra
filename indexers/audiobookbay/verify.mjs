/**
 * Exercises the plugin against hand-written fixtures matching Audiobook Bay's real markup
 * (div.post results, WordPress-style /page/{page}/?s={q} search URLs). Run with: node verify.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import plugin from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, 'fixtures', name), 'utf8');

const SEARCH = fixture('search.html');
const DETAILS = fixture('details.html');
const DETAILS_TORRENT = fixture('details-torrent.html');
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
/** A response that also reports the URL it was finally served from, as a redirected fetch does. */
const resAt = (body, finalUrl, init = {}) => {
  const response = res(body, init);
  Object.defineProperty(response, 'url', { value: finalUrl });
  return response;
};
const cfg = (over = {}) => ({
  id: 5,
  name: 'Audiobook Bay',
  baseUrl: 'https://audiobookbay.lu/',
  credential: null,
  allowPrivateAddress: false,
  categories: { ebook: [], audiobook: [] },
  settings: {},
  ...over,
});
const query = {
  title: 'Harry Potter',
  author: 'J.K. Rowling',
  isbn13: null,
  mediaKind: 'audiobook',
  language: null,
  limit: 20,
};

console.log('descriptor');
ok('type slug', plugin.type === 'audiobookbay');
ok('plugin version', plugin.version === '1.4.0');
ok('signed update channel', /^https:\/\//.test(plugin.update?.manifestUrl ?? '') && /^[A-Za-z0-9_-]{43}$/.test(plugin.update?.ed25519PublicKey ?? ''));
ok('no credential of any kind', plugin.requiresCredential === false && plugin.credentialKind === null);
ok('resolveFile only', typeof plugin.resolveFile === 'function' && plugin.fetchTorrentFile === undefined);
ok('declares no ISBN search', plugin.supportsIsbnSearch === false);
ok('media kinds', JSON.stringify(plugin.mediaKinds) === '["audiobook"]');

console.log('search against the hand-written results page');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search(query, cfg(), host);
  const url = new URL(host.calls[0]);

  ok('uses root search URL', url.pathname === '/', url.pathname);
  ok('searches by title and author, lower-cased', url.searchParams.get('s') === 'harry potter j.k. rowling', url.searchParams.get('s'));
  ok('appends cat parameter', url.searchParams.get('cat') === 'undefined,undefined', url.searchParams.get('cat'));

  ok('rows parsed', out.length > 0, out.length);
  const first = out[0];
  ok('title read from anchor', first.title === "Harry Potter and the Sorcerer's Stone - J.K. Rowling", JSON.stringify(first.title));
  ok('guid set', typeof first.guid === 'string' && first.guid.length > 0, first.guid);
  ok('format detected as mp3', first.format === 'mp3', first.format);
  ok('size read from the meta line', first.sizeBytes === 250 * 1024 * 1024, first.sizeBytes);
  ok('infoUrl resolves to absolute', /^https:\/\/audiobookbay\.lu\/abss\//.test(first.infoUrl), first.infoUrl);
  ok('seeders and leechers null', first.seeders === null && first.leechers === null);
  ok('one file per release', first.primaryFileCount === 1);

  const m4b = out.find((r) => r.title.includes('Chamber of Secrets'));
  ok('m4b read from the meta line', m4b.format === 'm4b', m4b.format);
  ok('m4b size read from the meta line', m4b.sizeBytes === Math.round(1.12 * 1024 ** 3), m4b.sizeBytes);
  const azkaban = out.find((r) => r.title.includes('Prisoner of Azkaban'));
  ok('format falls back to mp3 when unstated', azkaban.format === 'mp3', azkaban.format);
  ok('size stays null when unstated', azkaban.sizeBytes === null, azkaban.sizeBytes);
  ok('a non-audio format is dropped', !out.some((r) => r.title.includes('scanned book')));
  ok('only allowed formats remain', out.every((r) => ['mp3', 'm4a', 'm4b', 'ogg', 'flac'].includes(r.format)));
}

console.log('format setting narrows results');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search(query, cfg({ settings: { audiobookFormats: 'm4b' } }), host);
  ok('format setting narrows results', out.every((r) => r.format === 'm4b'), out.map((r) => r.format));
  ok('at least one m4b remains', out.length > 0, out.length);
}
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search(query, cfg({ settings: { audiobookFormats: 'flac,ogg' } }), host);
  ok('no matching format returns empty results', Array.isArray(out) && out.length === 0, out.length);
  ok('and still searches', host.calls.length >= 1, host.calls.length);
}

console.log('search options and failures');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.search({ ...query, limit: 1 }, cfg(), host);
  ok('limit honoured', out.length <= 1, out.length);
}
{
  const host = makeHost(() => res('<html><body><p>nothing like this site</p></body></html>'));
  const out = await plugin.search(query, cfg(), host).catch((e) => e);
  ok('non-mirror page returns empty, not a failure', Array.isArray(out) && out.length === 0, out.failure ?? out);
}
{
  // An upper-case `?s=` makes the mirror redirect to its homepage, which is itself full of
  // result-shaped posts. They must not be reported as results for the query.
  const host = makeHost(() => resAt(SEARCH, 'https://audiobookbay.lu/'));
  const out = await plugin.search(query, cfg(), host).catch((e) => e);
  ok('a redirect to the homepage yields no results', Array.isArray(out) && out.length === 0, out.failure ?? out.length);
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

console.log('paging');
{
  const host = makeHost(() => res(SEARCH));
  await plugin.search({ ...query, limit: 100 }, cfg(), host);
  ok('paging limited to MAX_PAGES', host.calls.length <= 5, host.calls.length);
  const second = new URL(host.calls[1]);
  ok('page two uses the path, not a query parameter', second.pathname === '/page/2/', host.calls[1]);
  ok('page two keeps the search text', second.searchParams.get('s') === 'harry potter j.k. rowling', second.searchParams.get('s'));
  ok('page two does not add a page parameter', !second.searchParams.has('page'), host.calls[1]);
}
{
  const host = makeHost((url) => (new URL(url).pathname === '/' ? res(SEARCH) : res(NO_RESULTS)));
  const out = await plugin.search({ ...query, limit: 100 }, cfg(), host);
  ok('stops after an empty page', host.calls.length === 2, host.calls.length);
  ok('and keeps what the first page found', out.length > 0, out.length);
}

console.log('resolveFile');
const release = {
  guid: 'harrypotterandthesorcerersstonejkrowling',
  title: "Harry Potter and the Sorcerer's Stone - J.K. Rowling",
  format: 'mp3',
  sizeBytes: 250000000,
  infoUrl: 'https://audiobookbay.lu/abss/harry-potter-and-the-sorcerers-stone-j-k-rowling/',
};
{
  const host = makeHost(() => res(DETAILS));
  const file = await plugin.resolveFile(release, cfg(), host);
  ok(
    'builds a magnet from the public info hash',
    file.url.startsWith('magnet:?xt=urn:btih:a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'),
    file.url,
  );
  ok('magnet names the release', file.url.includes('dn=Harry%20Potter'), file.url);
  ok('magnet carries the trackers', (file.url.match(/tr=/g) || []).length === 3, file.url);
  ok('format is magnet', file.format === 'magnet');
  ok('filename from the release', file.fileName === "Harry Potter and the Sorcerer s Stone - J.K. Rowling.magnet", file.fileName);
  ok('size carried', file.sizeBytes === 250000000);
}
{
  const host = makeHost(() => res(DETAILS));
  const file = await plugin.resolveFile({ ...release, sizeBytes: null }, cfg(), host);
  ok('size read from the details page', file.sizeBytes === Math.round(1.12 * 1024 ** 3), file.sizeBytes);
}
{
  const host = makeHost(() => res(DETAILS_TORRENT));
  const file = await plugin.resolveFile(release, cfg(), host);
  ok('falls back to a direct .torrent link', /\.torrent$/.test(file.url) && file.format === 'torrent', `${file.format} ${file.url}`);
}
{
  const host = makeHost(() => res(NO_RESULTS));
  const err = await plugin.resolveFile({ ...release, infoUrl: 'https://audiobookbay.lu/audiobook/nonexistent/' }, cfg(), host).catch((e) => e);
  ok('details page with no download link fails', err.failure === 'error', err.failure);
}

console.log('test()');
{
  const host = makeHost(() => res(SEARCH));
  const out = await plugin.test(cfg(), host);
  ok('test succeeds on a real page', out.success === true && out.indexerName === 'Audiobook Bay');
}
{
  const host = makeHost(() => res(NO_RESULTS));
  const out = await plugin.test(cfg(), host);
  ok('test fails on a page with no posts', out.success === false, out.error);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
