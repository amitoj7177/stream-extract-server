'use strict';

const express   = require('express');
const puppeteer = require('puppeteer');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Cache ─────────────────────────────────────────────────────────────────────
const CACHE     = new Map();
const CACHE_TTL = 25 * 60 * 1000;

// ── Single persistent browser ─────────────────────────────────────────────────
// One browser, many pages — avoids 150MB penalty per request from relaunching.
let _browser = null;
let _launching = null;

async function getBrowser() {
  if (_browser) {
    try { await _browser.pages(); return _browser; } catch {}
    // Browser crashed — fall through to relaunch
    _browser = null;
  }
  if (_launching) return _launching;

  _launching = puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-translate',
      '--no-first-run',
      '--no-zygote',
      '--single-process',                       // saves ~60MB (no zygote/GPU processes)
      '--js-flags=--max-old-space-size=128',    // cap Chromium JS heap at 128MB
    ],
  }).then(b => {
    _browser = b;
    _launching = null;
    b.on('disconnected', () => { _browser = null; console.log('[browser] disconnected — will relaunch on next request'); });
    console.log('[browser] launched');
    return b;
  }).catch(e => { _launching = null; throw e; });

  return _launching;
}

// ── Concurrency queue — max 2 extractions at once ─────────────────────────────
// Prevents memory spikes when concurrent requests arrive.
const MAX_CONCURRENT = 2;
let running = 0;
const queue = [];

function runQueued(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    drain();
  });
}

function drain() {
  if (running >= MAX_CONCURRENT || !queue.length) return;
  const { fn, resolve, reject } = queue.shift();
  running++;
  fn()
    .then(v => { running--; resolve(v); drain(); })
    .catch(e => { running--; reject(e); drain(); });
}

// ── Video URL detection ───────────────────────────────────────────────────────
const VIDEO_PATTERNS = [
  /\.m3u8(\?|#|$)/i,
  /\/hls\/.*\.m3u8/i,
  /\/playlist\.m3u8/i,
  /streamtape\.com\/get_video/i,
  /filemoon\.[a-z]+\/.*\.m3u8/i,
  /upstream\.[a-z]+\/.*\.mp4/i,
  /\.mp4\?(?:.*&)?(?:token|hash|key|auth|access)=/i,
];
const IGNORE = [/doubleclick/i, /googlesyndication/i, /analytics/i, /facebook\.com\/tr/i];

function isVideoUrl(url) {
  if (IGNORE.some(p => p.test(url))) return false;
  return VIDEO_PATTERNS.some(p => p.test(url));
}

// ── Extract from one embed page ───────────────────────────────────────────────
// Opens a new page on the shared browser, closes it as soon as URL is found.
async function extractUrl(embedUrl, timeoutMs = 15000) {
  const browser = await getBrowser();
  const page    = await browser.newPage();
  let found     = null;

  try {
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36');
    await page.setRequestInterception(true);

    page.on('request', req => {
      const url      = req.url();
      const resType  = req.resourceType();
      if (!found && isVideoUrl(url)) {
        found = url;
        console.log(`[found] ${url.slice(0, 80)}`);
      }
      if (['image', 'font', 'stylesheet', 'media'].includes(resType)) {
        req.abort();
      } else {
        req.continue();
      }
    });

    await Promise.race([
      page.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
      new Promise(r => setTimeout(r, timeoutMs)),
    ]);

    // Give XHR a moment if not found yet
    if (!found) {
      await new Promise(r => setTimeout(r, 4000));
    }

    return found;
  } finally {
    await page.close().catch(() => {});  // always free memory immediately
  }
}

// ── Provider list ─────────────────────────────────────────────────────────────
function providerUrls(imdbId, type, season, episode) {
  if (type === 'movie') return [
    `https://vidsrc.to/embed/movie/${imdbId}`,
    `https://vidsrc.me/embed/movie?imdb=${imdbId}`,
    `https://embed.su/embed/movie/${imdbId}`,
  ];
  return [
    `https://vidsrc.to/embed/tv/${imdbId}/${season}/${episode}`,
    `https://vidsrc.me/embed/tv?imdb=${imdbId}&season=${season}&episode=${episode}`,
    `https://embed.su/embed/tv/${imdbId}/${season}/${episode}`,
  ];
}

// ── Staggered parallel — fast and memory-safe ─────────────────────────────────
// Provider 1 starts immediately. Provider 2 joins after 4s if no result yet.
// Provider 3 joins after 8s. First URL found cancels the rest.
// Best case: only 1 page open (provider 1 wins fast).
// Worst case: 3 pages open briefly (~270MB peak) — still safely under 512MB.
async function extractStaggered(imdbId, type, season, episode) {
  const urls = providerUrls(imdbId, type, parseInt(season), parseInt(episode));

  return new Promise((resolve, reject) => {
    let settled  = false;
    let failures = 0;
    const timers = [];

    const done = (url, err) => {
      if (settled) return;
      if (url) {
        settled = true;
        timers.forEach(clearTimeout);
        resolve(url);
      } else {
        failures++;
        if (failures >= urls.length) { settled = true; reject(err || new Error('All providers failed')); }
      }
    };

    const launch = (url) => {
      if (settled) return;
      console.log(`[try] ${url}`);
      extractUrl(url, 16000)
        .then(v => done(v || null, v ? null : new Error('No video URL found')))
        .catch(e => { console.log(`[fail] ${e.message}`); done(null, e); });
    };

    // Provider 1 immediately, 2 after 4s, 3 after 8s
    launch(urls[0]);
    if (urls[1]) timers.push(setTimeout(() => launch(urls[1]), 4000));
    if (urls[2]) timers.push(setTimeout(() => launch(urls[2]), 8000));

    // Hard ceiling — bail at 22s regardless
    timers.push(setTimeout(() => done(null, new Error('Master timeout')), 22000));
  });
}

// ── TMDB Proxy — forwards requests to TMDB on behalf of clients behind ISP blocks ──
app.get('/tmdb', async (req, res) => {
  const { path: tmdbPath, ...params } = req.query;
  if (!tmdbPath) return res.status(400).json({ error: 'path required' });
  try {
    const url = new URL(`https://api.themoviedb.org/3${tmdbPath}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const r = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return res.status(r.status).json({ error: `TMDB ${r.status}` });
    const data = await r.json();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── API ───────────────────────────────────────────────────────────────────────
app.get('/extract', async (req, res) => {
  const { imdb_id, type = 'movie', season = '0', episode = '0' } = req.query;
  if (!imdb_id) return res.status(400).json({ error: 'imdb_id required' });

  const key    = `${imdb_id}|${type}|${season}|${episode}`;
  const cached = CACHE.get(key);
  if (cached && cached.expires > Date.now()) {
    console.log(`[cache] ${key}`);
    return res.json({ url: cached.url, cached: true });
  }

  console.log(`[extract] ${key}`);
  try {
    const url = await runQueued(() => extractStaggered(imdb_id, type, season, episode));
    CACHE.set(key, { url, expires: Date.now() + CACHE_TTL });
    res.json({ url, cached: false });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/health', (_, res) => {
  const mem  = process.memoryUsage();
  const mb   = v => Math.round(v / 1024 / 1024);
  res.json({
    ok:      true,
    cached:  CACHE.size,
    queued:  queue.length,
    running,
    mem_mb:  { rss: mb(mem.rss), heap: mb(mem.heapUsed) },
  });
});

// Warm browser on startup so first request isn't slow
getBrowser().catch(e => console.error('[startup] browser failed:', e.message));

app.listen(PORT, () => console.log(`stream-extract-server on :${PORT}`));
