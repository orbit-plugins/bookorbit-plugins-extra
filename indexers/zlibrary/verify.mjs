/**
 * Exercises the plugin against a stubbed host. The search fixtures are live anonymous searches
 * saved on 2026-10-19, with the signed reader links, cover URLs and page links left out. The
 * profile and file answers are written by hand, because a saved one would carry an account's
 * identifiers.
 *
 * The plugin caches logins by indexer id, so each test uses its own id.
 *
 * Run with: node verify.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import plugin from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8'));
const AWAKENED = fixture('search-awakened.json');
const ISBN_DUNE = fixture('search-isbn-dune.json');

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
  const logs = [];
  return {
    reqs,
    logs,
    get calls() {
      return reqs.map((entry) => entry.url);
    },
    fetch: async (url, init) => {
      reqs.push({ url, init });
      return responder(url, init);
    },
    logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m) },
    // Mirrors server/src/modules/book-request/indexers/search-text.ts
    buildSearchText: (q) =>
      [q.title.replace(/[([{][^)\]}]*[)\]}]/g, ' ').replace(/\s+/g, ' ').trim() || q.title, q.author]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    saveCredential: async () => undefined,
    fail: (failure, message) => Object.assign(new Error(`Z-Library: ${message}`), { failure }),
  };
}

const res = (body, init = {}) => new Response(body, { status: init.status ?? 200, headers: init.headers ?? {} });
const json = (value, init) => res(JSON.stringify(value), init);
const wall = () => res('<html><center>DiamWall</center></html>', { status: 307, headers: { location: 'https://z-library.sk/eapi/book/search' } });

let nextId = 5000;
const cfg = (over = {}) => ({
  id: nextId++,
  name: 'Z-Library',
  baseUrl: 'https://z-lib.gd',
  credential: '12345678:0123456789abcdef0123456789abcdef',
  allowPrivateAddress: false,
  categories: { ebook: [], audiobook: [] },
  settings: null,
  ...over,
});
const query = (over = {}) => ({
  title: 'Awakened',
  author: 'Bernadette Blackthorn',
  isbn13: null,
  isbn13s: [],
  mediaKind: 'ebook',
  language: null,
  limit: 30,
  ...over,
});
const form = (init) => new URLSearchParams(init.body);

const BOOK = AWAKENED.books.find((book) => book.id === 129316134);
const DUNE = ISBN_DUNE.books.find((book) => book.identifier.includes('9780441013593') && book.title === 'Dune');
const PDF = { ...BOOK, id: 7, hash: 'abc123', extension: 'pdf' };
const searchAnswer = (books) => json({ success: 1, books, exactBooksCount: books.length, pagination: { limit: 30, current: 1, next: false } });
const deniedSession = () => json({ success: 0, error: 'Access denied' }, { status: 400 });

console.log('declaration');
ok('targets the contract this build speaks', plugin.apiVersion === 1);
ok('plugin version', plugin.version === '1.0.4');
ok('signed update channel', plugin.update?.manifestUrl.endsWith('/updates/zlibrary.json') && plugin.update.ed25519PublicKey.length === 43);
ok('needs a session credential', plugin.requiresCredential === true && plugin.credentialKind === 'sessionId');
ok('carries ebooks only', JSON.stringify(plugin.mediaKinds) === '["ebook"]');
ok('serves the file itself', typeof plugin.resolveFile === 'function' && plugin.fetchTorrentFile === undefined);
ok('seeds nothing and uses no categories', plugin.seedsBack === false && plugin.usesCategories === false);
ok('requires the operator to choose the credential origin', plugin.defaultBaseUrl === undefined);
ok('offers formats and an e-mail', plugin.settingsFields.map((f) => f.key).join() === 'ebookFormats,email');
ok('registers no scheduled domain refresh', plugin.keepalive === undefined);

console.log('search requests');
{
  const host = makeHost(() => searchAnswer([BOOK]));
  await plugin.search(query(), cfg(), host);
  const { url, init } = host.reqs[0];
  const body = form(init);
  ok('posts to the app API on the base URL', url === 'https://z-lib.gd/eapi/book/search' && init.method === 'POST');
  ok('sends a form body', init.headers['Content-Type'] === 'application/x-www-form-urlencoded');
  ok('searches the cleaned title and author', body.get('message') === 'Awakened Bernadette Blackthorn');
  ok('filters formats at the site', body.getAll('extensions[]').join() === 'epub,mobi,azw,azw3,fb2,djvu');
  ok('asks for the request limit', body.get('limit') === '30');
  ok('sends no language filter when none was asked for', body.getAll('languages[]').length === 0);
  ok('identifies as the mobile client, which search requires', init.headers.source === 'android', init.headers.source);
  ok('sends the session to a search', init.headers.Cookie === 'remix_userid=12345678; remix_userkey=0123456789abcdef0123456789abcdef');
  ok('never follows a redirect', init.redirect === 'manual');
}
{
  const host = makeHost(() => searchAnswer([]));
  await plugin.search(query({ language: 'swe' }), cfg(), host);
  ok('maps a three-letter language to the site name', form(host.reqs[0].init).getAll('languages[]').join() === 'swedish');
}
{
  const host = makeHost(() => searchAnswer([]));
  await plugin.search(query({ language: 'en-GB' }), cfg(), host);
  ok('maps a regional tag to its language', form(host.reqs[0].init).getAll('languages[]').join() === 'english');
}
{
  const host = makeHost(() => searchAnswer([]));
  await plugin.search(query({ language: 'tlh' }), cfg(), host);
  ok('leaves an unmapped language unfiltered', form(host.reqs[0].init).getAll('languages[]').length === 0);
}
{
  const host = makeHost(() => searchAnswer([]));
  await plugin.search(query(), cfg({ settings: { ebookFormats: 'EPUB, .azw3, pdf' } }), host);
  ok('reads configured formats and drops unaccepted ones', form(host.reqs[0].init).getAll('extensions[]').join() === 'epub,azw3');
}
{
  const host = makeHost(() => searchAnswer([]));
  await plugin.search(query({ limit: 500 }), cfg(), host);
  ok('caps the page size', form(host.reqs[0].init).get('limit') === '100');
}
{
  const host = makeHost(() => searchAnswer([]));
  let threw = null;
  try {
    await plugin.search(query({ mediaKind: 'audiobook' }), cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('refuses audiobooks as unsupported', threw?.failure === 'unsupportedMedium' && host.reqs.length === 0);
}

console.log('isbn pass');
{
  const host = makeHost((url, init) => (form(init).get('message') === '9780441013593' ? searchAnswer([DUNE]) : searchAnswer([DUNE, BOOK])));
  const found = await plugin.search(query({ title: 'Dune', author: 'Frank Herbert', isbn13: '9780441013593', limit: 10 }), cfg(), host);
  ok('searches the ISBN first, then the text', host.reqs.map((r) => form(r.init).get('message')).join('|') === '9780441013593|Dune Frank Herbert');
  ok('keeps the ISBN hit first and deduplicates it', found.map((r) => r.guid).join() === `${DUNE.id}-${DUNE.hash},129316134-a03568`);
}
{
  const host = makeHost(() => searchAnswer(Array.from({ length: 10 }, (_, i) => ({ ...DUNE, id: 100 + i }))));
  const found = await plugin.search(query({ isbn13: '9780441013593', limit: 4 }), cfg(), host);
  ok('holds the ISBN pass to half the limit', host.reqs.length === 2 && found.length === 4);
}
for (const [failure, answer] of [['unauthorized', deniedSession], ['throttled', () => res('', { status: 429 })]]) {
  const isbn = '9780441013593';
  const request = query({ isbn13: isbn, limit: 10 });
  const first = makeHost(answer);
  const firstError = await plugin.search(request, cfg(), first).catch((error) => error);
  ok(`stops after ${failure} on the ISBN pass`, firstError?.failure === failure && first.calls.length === 1);

  const second = makeHost((_url, init) => form(init).get('message') === isbn
    ? json({ success: 0, error: 'Unexpected response' }, { status: 400 })
    : answer());
  const secondError = await plugin.search(request, cfg(), second).catch((error) => error);
  ok(`reports ${failure} on the title pass after a generic ISBN error`, secondError?.failure === failure && second.calls.length === 2);

  const partial = makeHost((_url, init) => form(init).get('message') === isbn ? searchAnswer([DUNE]) : answer());
  const found = await plugin.search(request, cfg(), partial).catch((error) => error);
  ok(`keeps the ISBN result after ${failure} on the title pass`, found?.length === 1 && found[0].guid === `${DUNE.id}-${DUNE.hash}`);
}

console.log('release rows');
{
  const host = makeHost(() => searchAnswer([BOOK, DUNE, PDF, { ...BOOK, id: 8, deleted: 1 }, { ...BOOK, id: 9, hash: '' }]));
  const [book, dune, ...rest] = await plugin.search(query(), cfg(), host);
  ok('identifies a release by book id and hash', book.guid === '129316134-a03568');
  ok('links the book page on the configured origin', book.infoUrl === 'https://z-lib.gd/book/129316134/a03568', book.infoUrl);
  ok('keeps the full title', book.title === 'Awakened (The Last Daughter Book 2)');
  ok('scores against the title without its series', book.bookTitle === 'Awakened');
  ok('states no bare title when there is nothing to strip', dune.bookTitle === undefined);
  ok('reads the author', book.author === 'Blackthorn, Bernadette');
  ok('reads the language as a code', book.language === 'en');
  ok('reads size in bytes', book.sizeBytes === 1990502);
  ok('reads the format', book.format === 'epub' && dune.format === 'mobi');
  ok('reports no swarm, rather than a dead one', book.seeders === null && book.leechers === null);
  ok('is one file', book.primaryFileCount === 1);
  ok('reads both ISBN forms', dune.isbn === '9780441013593; 0441013597');
  ok('states no ISBN where the site has none', book.isbn === undefined);
  ok('drops other formats, deleted rows and rows with no hash', rest.length === 0);
}

console.log('saved searches');
{
  const host = makeHost(() => json(AWAKENED));
  const found = await plugin.search(query(), cfg(), host);
  ok('reads every row of a real answer', found.length === AWAKENED.books.length, found.length);
  ok('finds the requested book', found.filter((r) => r.bookTitle === 'Awakened' || r.title === 'Awakened').length >= 2);
}
{
  const host = makeHost(() => json(ISBN_DUNE));
  const found = await plugin.search(query({ title: 'Dune', author: 'Frank Herbert', isbn13: '9780441013593', limit: 10 }), cfg(), host);
  ok('reads the ISBNs of a real ISBN answer', found.length > 0 && found.every((r) => r.isbn?.includes('9780441013593')));
}

console.log('account origin');
{
  const host = makeHost(() => {
    throw Object.assign(new Error('boom'), { failure: 'error' });
  });
  let threw = null;
  try {
    await plugin.search(query(), cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('preserves an unrelated host error', threw?.message === 'boom' && host.reqs.length === 1);
}
{
  const host = makeHost(() => res('', { status: 429 }));
  let threw = null;
  try {
    await plugin.search(query(), cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('reports rate limiting as throttled', threw?.failure === 'throttled' && host.reqs.length === 1);
}

for (const error of [
  Object.assign(new Error('Unable to resolve URL host'), { name: 'RemoteHostResolutionException' }),
  new DOMException('Timed out', 'TimeoutError'),
  new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }),
]) {
  const host = makeHost(() => { throw error; });
  const threw = await plugin.search(query(), cfg(), host).catch((failure) => failure);
  ok(`reports transport failures at the base URL (${error.name})`, threw?.failure === 'unreachable' && host.calls.length === 1);
}
{
  const denied = Object.assign(new Error('Address policy refusal'), { name: 'PrivateAddressException' });
  const host = makeHost(() => { throw denied; });
  const error = await plugin.search(query(), cfg(), host).catch((failure) => failure);
  ok('preserves an address policy refusal', error === denied && host.calls.length === 1);
}

for (const email of ['', 'account@example.com']) {
  const config = cfg({ settings: { email, mirrors: 'fallback.example' } });
  const host = makeHost(() => wall());
  const error = await plugin.search(query(), config, host).catch((failure) => failure);
  const path = email ? '/eapi/user/login' : '/eapi/book/search';
  ok(`a redirect never sends the ${email ? 'password' : 'session'} to a saved fallback or another origin`,
    error?.failure === 'unreachable' && host.calls.join() === config.baseUrl + path && host.reqs[0].init.redirect === 'manual', host.calls);
}
{
  const config = cfg({ settings: { mirrors: 'fallback.example', ebookFormats: 'epub' } });
  const host = makeHost(() => searchAnswer([BOOK, PDF]));
  const found = await plugin.search(query(), config, host);
  ok('saved fallback settings still allow search on the configured base URL',
    host.calls.join() === config.baseUrl + '/eapi/book/search' && found.length === 1 && found[0].format === 'epub');
}
{
  const host = makeHost(() => wall());
  const result = await plugin.test(cfg({ baseUrl: '' }), host);
  ok('requires a secure base URL before sending a credential', !result.success && host.calls.length === 0);
}
for (const reason of ['Invalid credentials', 'Access denied', 'Daily limit', 'Unexpected response']) {
  const marker = 'fixture-detail';
  const host = makeHost(() => json({ success: 0, error: reason + ' ' + marker }));
  const result = await plugin.test(cfg(), host);
  ok(`omits remote text from ${reason} failures`,
    !result.success && !result.error.includes(marker) && host.logs.every((line) => !line.includes(marker)));
}

console.log('session');
{
  const host = makeHost(() => json({ success: 1, user: { id: 12345678, downloads_today: 3, downloads_limit: 10 } }));
  const result = await plugin.test(cfg(), host);
  ok('tests against the profile', host.calls[0] === 'https://z-lib.gd/eapi/user/profile' && host.reqs[0].init.method === 'GET');
  ok('sends the session as cookies', host.reqs[0].init.headers.Cookie === 'remix_userid=12345678; remix_userkey=0123456789abcdef0123456789abcdef');
  ok('and probes search with the session', host.calls[1] === 'https://z-lib.gd/eapi/book/search' && host.reqs[1].init.headers.Cookie === 'remix_userid=12345678; remix_userkey=0123456789abcdef0123456789abcdef');
  ok('reports the daily allowance', result.success === true && result.indexerName === 'Z-Library (7 of 10 downloads left today)', result);
}
{
  // Main domains answer `/eapi/user/profile` while redirecting `/eapi/book/search` into DiamWall.
  const host = makeHost((url) => (url.endsWith('/eapi/user/profile') ? json({ success: 1, user: {} }) : wall()));
  const result = await plugin.test(cfg({ baseUrl: 'https://z-lib.sk', settings: { mirrors: 'https://z-lib.by' } }), host);
  ok('fails the test when the base URL walls search behind a redirect', result.success === false && /did not answer the account request/.test(result.error) && host.calls.every((u) => u.startsWith('https://z-lib.sk/')), { result, calls: host.calls });
}
{
  const host = makeHost((url) => (url.endsWith('/eapi/user/profile') ? json({ success: 1, user: {} }) : deniedSession()));
  const result = await plugin.test(cfg(), host);
  ok('reports a rejected cookie session with one indexer name and a cookie hint',
    result.success === false && result.error === 'Z-Library: the site rejected the session. Check remix_userid and remix_userkey.', result);
}
{
  const host = makeHost(() => json({ success: 1, user: {} }));
  await plugin.test(cfg({ credential: 'remix_userid=42; remix_userkey=deadbeef' }), host);
  ok('accepts the cookie pair pasted from a browser', host.reqs[0].init.headers.Cookie === 'remix_userid=42; remix_userkey=deadbeef');
}
{
  const host = makeHost(() => json({ success: 0, error: 'Please login' }, { status: 400 }));
  const result = await plugin.test(cfg(), host);
  ok('reports a rejected session', result.success === false && /rejected the session/.test(result.error) && host.reqs.length === 1, result);
}
{
  const host = makeHost(() => json({ success: 0, error: 'Invalid credentials' }, { status: 400 }));
  const result = await plugin.test(cfg(), host);
  ok('reads invalid credentials as a rejected session', /rejected the session/.test(result.error ?? ''), result);
}
{
  const host = makeHost(() => json({ success: 1 }));
  const missing = await plugin.test(cfg({ credential: null }), host);
  const malformed = await plugin.test(cfg({ credential: 'not a session' }), host);
  ok('refuses a missing or malformed session before calling out', !missing.success && !malformed.success && host.reqs.length === 0);
  ok('says once what a missing session should be', (missing.error.match(/remix_userid/g) ?? []).length === 1, missing.error);
}

console.log('password login');
const passwordCfg = (over = {}) => cfg({ credential: 'hunter2', settings: { email: 'me@example.com' }, ...over });
const loginAnswer = (key = 'feedface0123') => json({ success: 1, user: { id: 777, email: 'me@example.com', remix_userkey: key } });
const profileAnswer = () => json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } });
{
  const host = makeHost((url) => (url.endsWith('/eapi/user/login') ? loginAnswer() : profileAnswer()));
  const config = passwordCfg();
  const result = await plugin.test(config, host);
  const body = form(host.reqs[0].init);
  ok('logs in with the e-mail and password', host.calls[0] === 'https://z-lib.gd/eapi/user/login' && host.reqs[0].init.method === 'POST' && body.get('email') === 'me@example.com' && body.get('password') === 'hunter2');
  ok('uses the session the login returned', host.reqs[1].init.headers.Cookie === 'remix_userid=777; remix_userkey=feedface0123');
  ok('names the account in the test result', result.success && result.indexerName === 'Z-Library (me@example.com) (9 of 10 downloads left today)', result);
  ok('never saves the session over the password', !host.logs.some((m) => /feedface|hunter2/.test(m)));
  await plugin.test(config, host);
  ok('reuses the session rather than logging in again', host.calls.filter((url) => url.endsWith('/login')).length === 1);
  await plugin.test({ ...config, credential: 'changed' }, host);
  ok('logs in again when the password changes', host.calls.filter((url) => url.endsWith('/login')).length === 2);
}
{
  let profiles = 0;
  const host = makeHost((url) => {
    if (url.endsWith('/eapi/user/login')) return loginAnswer();
    if (url.endsWith('/eapi/book/search')) return searchAnswer([BOOK]);
    profiles += 1;
    return profiles === 2 ? json({ success: 0, error: 'Please login' }, { status: 400 }) : profileAnswer();
  });
  const config = passwordCfg();
  await plugin.test(config, host);
  const result = await plugin.test(config, host);
  ok('replaces a rejected session with one fresh login', result.success && host.calls.filter((url) => url.endsWith('/login')).length === 2 && profiles === 3, host.calls);
}
{
  const host = makeHost((url) => (url.endsWith('/eapi/user/login') ? loginAnswer() : json({ success: 0, error: 'Please login' }, { status: 400 })));
  const result = await plugin.test(passwordCfg(), host);
  ok('does not loop when a fresh session is rejected too', !result.success && host.calls.filter((url) => url.endsWith('/login')).length === 1, host.calls);
}
{
  const host = makeHost(() => json({ success: 0, error: 'Incorrect email or password' }, { status: 400 }));
  const config = passwordCfg();
  const first = await plugin.test(config, host);
  const second = await plugin.test(config, host);
  ok('reports a refused password', /refused the login\. Check the e-mail and password/.test(first.error ?? ''), first);
  ok('does not retry a refused password straight away', host.reqs.length === 1 && /Not retried until/.test(second.error ?? ''), second);
  await plugin.test({ ...config, credential: 'fixed' }, host);
  ok('tries again at once with a different password', host.reqs.length === 2);
}
{
  const host = makeHost(() => loginAnswer());
  const result = await plugin.test(passwordCfg({ credential: null }), host);
  ok('asks for the password when only an e-mail is set', !result.success && /no password/.test(result.error) && host.reqs.length === 0);
}
{
  const host = makeHost((url) => (url.endsWith('/eapi/user/login') ? json({ success: 1, user: {} }) : profileAnswer()));
  const result = await plugin.test(passwordCfg(), host);
  ok('fails clearly when a login returns no session', !result.success && /no session/.test(result.error));
}
{
  const host = makeHost((url) =>
    url.endsWith('/eapi/user/login') ? loginAnswer() : json({ success: 1, file: { extension: 'epub', downloadLink: 'https://dl.example/x' } }),
  );
  const file = await plugin.resolveFile({ guid: '129316134-a03568', title: 'Awakened', format: 'epub', sizeBytes: null, seeders: null, leechers: null }, passwordCfg(), host);
  ok('a grab logs in with the password too', file.url === 'https://dl.example/x' && host.reqs[1].init.headers.Cookie === 'remix_userid=777; remix_userkey=feedface0123');
}
{
  let logins = 0;
  let expired = false;
  const host = makeHost((url, init) => {
    if (url.endsWith('/login')) return loginAnswer(++logins === 1 ? 'oldkey' : 'newkey');
    if (url.endsWith('/profile')) return profileAnswer();
    if (expired && init.headers.Cookie !== 'remix_userid=777; remix_userkey=newkey') return deniedSession();
    return searchAnswer([BOOK]);
  });
  const config = passwordCfg();
  await plugin.test(config, host);
  expired = true;
  const found = await plugin.search(query(), config, host).catch((error) => error);
  const cookies = host.reqs.filter(({ url }) => url.endsWith('/search')).map(({ init }) => init.headers.Cookie);
  ok('re-logs in once and retries search with the replacement cookie',
    found?.length === 1 && logins === 2 &&
    cookies.join('|') === 'remix_userid=777; remix_userkey=oldkey|remix_userid=777; remix_userkey=oldkey|remix_userid=777; remix_userkey=newkey');
}
{
  const host = makeHost((url) => (url.endsWith('/eapi/user/login') ? loginAnswer() : deniedSession()));
  const threw = await plugin.search(query(), passwordCfg(), host).catch((error) => error);
  ok('does not loop when search returns Access denied on a fresh session',
    threw?.failure === 'unauthorized' && host.calls.filter((u) => u.endsWith('/eapi/user/login')).length === 1, host.calls);
}
{
  const loginResponse = Promise.withResolvers();
  const host = makeHost((url) => {
    if (url.endsWith('/login')) return loginResponse.promise.then(() => loginAnswer());
    return url.endsWith('/profile') ? profileAnswer() : searchAnswer([BOOK]);
  });
  const config = passwordCfg();
  const test = plugin.test(config, host);
  const search = plugin.search(query(), config, host);
  loginResponse.resolve();
  const [tested, found] = await Promise.all([test, search]);
  ok('an overlapping connection test and search share one initial login',
    tested.success && found.length === 1 && host.calls.filter((url) => url.endsWith('/login')).length === 1, host.calls);
}
{
  const delayedProfile = Promise.withResolvers();
  let holdProfile = true;
  let rejectSearch = false;
  const host = makeHost((url) => {
    if (url.endsWith('/login')) return loginAnswer();
    if (url.endsWith('/profile')) {
      if (!holdProfile) return profileAnswer();
      holdProfile = false;
      return delayedProfile.promise;
    }
    if (!rejectSearch) return searchAnswer([BOOK]);
    rejectSearch = false;
    return deniedSession();
  });
  const config = passwordCfg();
  await plugin.search(query(), config, host);
  const test = plugin.test(config, host);
  rejectSearch = true;
  const found = await plugin.search(query(), config, host);
  delayedProfile.resolve(deniedSession());
  const tested = await test;
  ok('a late rejection reuses the replacement session even when its cookie value is unchanged',
    tested.success && found.length === 1 && host.calls.filter((url) => url.endsWith('/login')).length === 2, host.calls);
}
{
  const interrupted = Promise.withResolvers();
  const controller = new AbortController();
  const searchHost = makeHost(() => interrupted.promise);
  const testHost = makeHost((url) => (url.endsWith('/login') ? loginAnswer() : profileAnswer()));
  const config = passwordCfg();
  const search = plugin.search(query(), config, searchHost, controller.signal).catch((error) => error);
  const test = plugin.test(config, testHost);
  controller.abort();
  interrupted.reject(controller.signal.reason);
  const [error, tested] = await Promise.all([search, test]);
  ok('a waiting connection test can log in after the search that started the shared login is cancelled',
    error?.failure === 'timeout' && tested.success && testHost.calls.filter((url) => url.endsWith('/login')).length === 1);
}
{
  const loginResponse = Promise.withResolvers();
  const controller = new AbortController();
  const host = makeHost((url) => (url.endsWith('/login') ? loginResponse.promise.then(() => loginAnswer()) : profileAnswer()));
  const config = passwordCfg();
  const test = plugin.test(config, host);
  const search = plugin.search(query(), config, host, controller.signal).catch((error) => error);
  controller.abort();
  const error = await Promise.race([search, new Promise(setImmediate)]);
  loginResponse.resolve();
  const [tested] = await Promise.all([test, search]);
  ok('cancelling a waiter releases it while the shared login continues',
    error?.failure === 'timeout' && tested.success && host.calls.filter((url) => url.endsWith('/login')).length === 1);
}
{
  const oldLogin = Promise.withResolvers();
  const oldHost = makeHost((url) => (url.endsWith('/login') ? oldLogin.promise : searchAnswer([BOOK])));
  const newHost = makeHost((url) => (url.endsWith('/login') ? loginAnswer('newkey') : searchAnswer([BOOK])));
  const config = passwordCfg();
  const oldSearch = plugin.search(query(), config, oldHost);
  const updated = { ...config, credential: 'changed' };
  const newSearch = plugin.search(query(), updated, newHost);
  oldLogin.resolve(loginAnswer('oldkey'));
  await Promise.all([oldSearch, newSearch]);
  await plugin.search(query(), updated, newHost);
  const newRequests = newHost.reqs.filter(({ url }) => url.endsWith('/search'));
  ok('a password change gets its own session while the old login is in flight',
    newRequests.length === 2 && newRequests.every(({ init }) => init.headers.Cookie === 'remix_userid=777; remix_userkey=newkey') &&
    newHost.calls.filter((url) => url.endsWith('/login')).length === 1);
}

console.log('forget()');
{
  const host = makeHost((url) => {
    if (url.endsWith('/eapi/user/login')) return loginAnswer();
    if (url.endsWith('/eapi/book/search')) return searchAnswer([BOOK]);
    return profileAnswer();
  });
  const config = passwordCfg();
  await plugin.test(config, host);
  plugin.forget(config.id);
  await plugin.test(config, host);
  ok('drops the held login session when told to', host.calls.filter((u) => u.endsWith('/eapi/user/login')).length === 2, host.calls);
}

console.log('resolveFile');
{
  const host = makeHost(() => json({ success: 1, file: { downloadLink: 'http://dl.example/file' } }));
  const threw = await plugin.resolveFile({ guid: '1-abc', title: 'x', format: 'epub', sizeBytes: null, seeders: null, leechers: null }, cfg(), host).catch((error) => error);
  ok('refuses a download link that is not https', /not https/.test(threw?.message ?? ''), threw?.message);
}
const release = { guid: '129316134-a03568', title: 'Awakened (The Last Daughter Book 2)', format: 'epub', sizeBytes: 1990502, seeders: null, leechers: null };
{
  const host = makeHost(() => json({ success: 1, file: { extension: 'epub', allowDownload: true, downloadLink: 'https://dl.example/file/abc?token=1' } }));
  const file = await plugin.resolveFile(release, cfg(), host);
  ok('asks for the file by id and hash', host.calls[0] === 'https://z-lib.gd/eapi/book/129316134/a03568/file');
  ok('sends the session', /remix_userkey=/.test(host.reqs[0].init.headers.Cookie));
  ok('hands over the download link', file.url === 'https://dl.example/file/abc?token=1');
  ok('names the file after the release', file.fileName === 'Awakened The Last Daughter Book 2.epub' && file.format === 'epub' && file.sizeBytes === 1990502);
}
{
  const host = makeHost(() => json({ success: 1, file: { downloadLink: '/dl/abc' } }));
  const file = await plugin.resolveFile(release, cfg(), host);
  ok('resolves a relative link against the configured origin', file.url === 'https://z-lib.gd/dl/abc');
}
{
  const host = makeHost(() => json({ success: 0, error: 'Daily limit reached' }));
  let threw = null;
  try {
    await plugin.resolveFile(release, cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('reports a spent allowance as throttled in one request', threw?.failure === 'throttled' && host.reqs.length === 1, threw?.message);
}
{
  const host = makeHost(() => json({ success: 1, file: { allowDownload: false } }));
  let threw = null;
  try {
    await plugin.resolveFile(release, cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('says so when a download is not allowed', /not allowed/.test(threw?.message ?? ''));
}
{
  const host = makeHost(() => json({ success: 1 }));
  let threw = null;
  try {
    await plugin.resolveFile({ ...release, guid: 'd0f02803fcd0724c2448d2acc5e0cd1b' }, cfg(), host);
  } catch (error) {
    threw = error;
  }
  ok('refuses a release without a book id', /no Z-Library book id/.test(threw?.message ?? '') && host.reqs.length === 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
