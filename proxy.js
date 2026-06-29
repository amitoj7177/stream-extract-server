'use strict';

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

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

app.get('/health', (_, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`proxy on :${PORT}`));
