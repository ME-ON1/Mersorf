const DAILY_LIMIT_PER_ID = 60;
const DAILY_LIMIT_TOTAL = 300;
const DAY = 60 * 60 * 24;

const isReddit = (link) => /reddit\.com|redd\.it/i.test(link);

function decodeEntities(raw) {
  return (raw || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function metaReader(html) {
  return (prop) => {
    const m = html.match(new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"'<]+)["']`, 'i'))
           || html.match(new RegExp(`<meta[^>]+content=["']([^"'<]+)["'][^>]+property=["']${prop}["']`, 'i'))
           || html.match(new RegExp(`<meta[^>]+name=["']${prop}["'][^>]+content=["']([^"'<]+)["']`, 'i'));
    return m ? m[1] : '';
  };
}

async function fetchCaption(link) {
  if (isReddit(link)) {
    // vxreddit serves rich OG tags to bots, even for short /s/ links
    const vxUrl = link.replace(/^https?:\/\/(www\.)?(vx)?reddit\.com/, 'https://www.vxreddit.com');
    const res = await fetch(vxUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)', 'Accept': 'text/html,*/*' },
      redirect: 'follow',
    });
    const meta = metaReader(await res.text());
    const title = meta('og:title') || meta('twitter:title');
    const description = meta('og:description') || meta('twitter:description');
    return {
      caption: decodeEntities([title, description].filter(Boolean).join('\n\n')),
      thumbnail: decodeEntities(meta('og:image') || meta('twitter:image')),
    };
  }

  const agents = [
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'Twitterbot/1.0',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  ];
  for (const agent of agents) {
    const res = await fetch(link, { headers: { 'User-Agent': agent, 'Accept': 'text/html,*/*', 'Accept-Language': 'en-US,en;q=0.5' }, redirect: 'follow' });
    const meta = metaReader(await res.text());
    const caption = meta('og:description') || meta('og:title');
    if (caption) return { caption: decodeEntities(caption), thumbnail: decodeEntities(meta('og:image')) };
  }
  return { caption: '', thumbnail: '' };
}

// Counts one AI extraction against the daily limits. Returns false when a limit is hit.
async function spendQuota(env, id) {
  const day = new Date().toISOString().slice(0, 10);
  const mineKey = `quota:${day}:${id}`, allKey = `quota:${day}:all`;
  const [mine, all] = (await Promise.all([env.REELMAP.get(mineKey), env.REELMAP.get(allKey)])).map(v => Number(v) || 0);
  if (mine >= DAILY_LIMIT_PER_ID || all >= DAILY_LIMIT_TOTAL) return false;
  await Promise.all([
    env.REELMAP.put(mineKey, String(mine + 1), { expirationTtl: 2 * DAY }),
    env.REELMAP.put(allKey, String(all + 1), { expirationTtl: 2 * DAY }),
  ]);
  return true;
}

// ── Per-person Groq keys, encrypted before they are stored ──────────────────
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function storageKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.KEY_SECRET));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function saveUserKey(env, id, groqKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await storageKey(env), new TextEncoder().encode(groqKey));
  await env.REELMAP.put(`userkey:${id}`, `${b64(iv)}.${b64(new Uint8Array(sealed))}`, { expirationTtl: 365 * DAY });
}

async function loadUserKey(env, id) {
  if (!env.KEY_SECRET) return null;
  const stored = await env.REELMAP.get(`userkey:${id}`);
  if (!stored) return null;
  try {
    const [iv, sealed] = stored.split('.').map(unb64);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await storageKey(env), sealed));
  } catch { return null; }
}

// Which key to use: the global one when the operator has set it (capped per day), otherwise this person's own.
async function groqKeyFor(env, id) {
  if (env.GROQ_KEY) return { key: env.GROQ_KEY, shared: true };
  const own = await loadUserKey(env, id);
  return own ? { key: own, shared: false } : null;
}

let groqModel = null;
async function pickGroqModel(key) {
  if (groqModel) return groqModel;
  const preferred = ['llama-3.1-8b-instant', 'qwen/qwen3.8-27b'];
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` } });
    const ids = ((await res.json()).data || []).map(m => m.id);
    groqModel = preferred.find(p => ids.includes(p)) || ids[0] || preferred[0];
  } catch { groqModel = preferred[0]; }
  return groqModel;
}

async function extractLocations(key, caption) {
  const clean = decodeEntities(caption).replace(/\s+/g, ' ').trim().slice(0, 1200);
  const body = JSON.stringify({
    model: await pickGroqModel(key),
    max_tokens: 600, temperature: 0,
    messages: [{ role: 'user', content:
`Extract travel locations from this text. Return every real city, venue, landmark, or neighbourhood mentioned.

STRICT RULES:
- Months (April, June...), seasons, years → NOT locations, skip them
- Hashtags like #trevifountain → real venue names, include them
- If only a city is named with no venue: use "City Centre, CityName, Country"
- If a specific venue is named: use "VenueName, City, Country"
- Multiple places → multiple entries
- Nothing mentioned confidently → {"locations":[]}

Examples of what NOT to extract: "April", "summer", "last year", "early spring"
Examples of what TO extract: "Gdansk", "Rome", "Trevi Fountain", "Warsaw Uprising Museum"

Reply ONLY with JSON, no explanation:
{"locations":[{"place":"Name, City, Country","todo":"what to do","tips":"practical tip"}]}

Text:
${clean}` }],
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body,
    });
    if (res.status === 429) { await new Promise(r => setTimeout(r, 3000)); continue; }
    if (!res.ok) throw new Error(`Groq returned ${res.status}`);
    const text = (await res.json())?.choices?.[0]?.message?.content?.trim() || '';
    try {
      const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      const parsed = JSON.parse(stripped.match(/\{[\s\S]*\}/)?.[0] || stripped);
      return parsed.locations || (parsed.place ? [parsed] : []);
    } catch { return []; }
  }
  throw new Error('Groq is rate limiting, try again shortly');
}

async function photon(q) {
  const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5&lang=en`, { headers: { 'User-Agent': 'pinfeed-worker' } });
  if (!res.ok) return [];
  return ((await res.json()).features || []).map(f => ({
    lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], name: f.properties.name,
    display_name: [f.properties.name, f.properties.street, f.properties.city, f.properties.country].filter(Boolean).join(', '),
  }));
}

async function nominatim(q) {
  const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=5&addressdetails=1`,
    { headers: { 'Accept-Language': 'en', 'User-Agent': 'pinfeed-worker' } });
  return res.ok ? res.json() : [];
}

// Same order as the web app: Photon, checked against the country in the place name, then Nominatim.
async function geocode(place) {
  // "City Centre, Rome, Italy" geocodes to a random building; search for the city itself.
  place = place.replace(/^city cent(re|er),\s*/i, '');
  const parts = place.split(',').map(s => s.trim());
  const country = parts.length > 1 ? parts[parts.length - 1].toLowerCase() : '';
  let results = await photon(place);
  if (country && results.length) {
    const matched = results.filter(r => (r.display_name || '').toLowerCase().includes(country));
    results = matched.length ? matched : await nominatim(place);
  }
  if (!results.length) results = await nominatim(place);
  if (!results.length) results = await photon(parts[parts.length - 1]);
  if (!results.length) return null;
  const f = results[0];
  return { lat: parseFloat(f.lat), lng: parseFloat(f.lon), name: f.name || f.display_name || place };
}

// Turns one shared link into ready-to-drop pins and stores the result next to the inbox.
async function processShared(env, inboxId, item, auth) {
  let result;
  try {
    if (auth.shared && !(await spendQuota(env, inboxId))) throw new Error('Daily limit reached, try again tomorrow');
    const { caption, thumbnail } = await fetchCaption(item.url);
    const found = caption ? await extractLocations(auth.key, caption) : [];
    const locations = [];
    for (const loc of found.slice(0, 8)) {
      if (!loc.place) continue;
      const geo = await geocode(loc.place);
      if (geo) locations.push({ ...geo, place: loc.place, todo: loc.todo || '', tips: loc.tips || '' });
    }
    result = { status: 'done', caption, thumbnail, locations };
  } catch (e) {
    result = { status: 'error', error: e.message };
  }
  await env.REELMAP.put(`inboxres:${inboxId}:${item.id}`, JSON.stringify(result), { expirationTtl: 90 * DAY });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    const cors = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

    // ── KV Sync routes ──────────────────────────────────────────────────────
    const syncId = url.searchParams.get('sync');

    if (syncId) {
      // GET /?sync=<id> → pull boards
      if (request.method === 'GET') {
        const data = await env.REELMAP.get(syncId);
        return new Response(data || JSON.stringify({ boards: [], updatedAt: null }), { headers: cors });
      }

      // POST /?sync=<id> → push boards
      if (request.method === 'POST') {
        const body = await request.text();
        await env.REELMAP.put(syncId, body, { expirationTtl: 60 * 60 * 24 * 365 }); // 1 year TTL
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }
    }

    // ── Inbox routes: links shared from the phone, waiting for the map ──────
    const inboxId = url.searchParams.get('inbox');
    if (inboxId) {
      const key = `inbox:${inboxId}`;
      const items = JSON.parse((await env.REELMAP.get(key)) || '[]');

      if (request.method === 'GET') {
        const canProcess = items.length ? !!(await groqKeyFor(env, inboxId)) : false;
        const withResults = await Promise.all(items.map(async (item) => {
          const result = JSON.parse((await env.REELMAP.get(`inboxres:${inboxId}:${item.id}`)) || 'null');
          if (result) return { ...item, ...result };
          // No result yet: either still being worked on, or there is no AI key for this person and the map must do it.
          const stillWorking = canProcess && Date.now() - item.at < 120000;
          return { ...item, status: stillWorking ? 'processing' : 'unprocessed' };
        }));
        return new Response(JSON.stringify({ items: withResults }), { headers: cors });
      }

      if (request.method === 'POST') {
        const ack = url.searchParams.get('ack');
        if (ack) {
          const done = new Set(ack.split(','));
          const next = items.filter(i => !done.has(i.id));
          await env.REELMAP.put(key, JSON.stringify(next), { expirationTtl: 90 * DAY });
          await Promise.all([...done].map(id => env.REELMAP.delete(`inboxres:${inboxId}:${id}`)));
          return new Response(JSON.stringify({ ok: true, waiting: next.length }), { headers: cors });
        }

        let body = {};
        try { body = await request.json(); } catch {}
        const link = String(body.url || '').trim();
        if (!/^https?:\/\//i.test(link) || link.length > 2000) {
          return new Response(JSON.stringify({ error: 'invalid url' }), { status: 400, headers: cors });
        }
        if (!items.some(i => i.url === link)) {
          const item = { id: crypto.randomUUID(), url: link, at: Date.now() };
          await env.REELMAP.put(key, JSON.stringify([...items, item].slice(-100)), { expirationTtl: 90 * DAY });
          const auth = await groqKeyFor(env, inboxId);
          if (auth) ctx.waitUntil(processShared(env, inboxId, item, auth));
        }
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }
    }

    // ── Each person's own Groq key, kept on their account ───────────────────
    const keyId = url.searchParams.get('key');
    if (keyId) {
      if (request.method === 'GET') {
        return new Response(JSON.stringify({ own: !!(await loadUserKey(env, keyId)), shared: !!env.GROQ_KEY }), { headers: cors });
      }
      if (request.method === 'POST') {
        let body = {};
        try { body = await request.json(); } catch {}
        const groqKey = String(body.groqKey || '').trim();
        if (!groqKey) {
          await env.REELMAP.delete(`userkey:${keyId}`);
          return new Response(JSON.stringify({ ok: true, own: false }), { headers: cors });
        }
        if (!env.KEY_SECRET) {
          return new Response(JSON.stringify({ error: 'Key storage is not set up on the server' }), { status: 503, headers: cors });
        }
        const check = groqKey.length <= 200
          ? await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${groqKey}` } })
          : { ok: false };
        if (!check.ok) {
          return new Response(JSON.stringify({ error: 'Groq did not accept this key' }), { status: 400, headers: cors });
        }
        await saveUserKey(env, keyId, groqKey);
        return new Response(JSON.stringify({ ok: true, own: true }), { headers: cors });
      }
    }

    // ── AI extraction for the map's own Add flow, so no device needs a key ──
    const extractId = url.searchParams.get('extract');
    if (extractId && request.method === 'POST') {
      const auth = await groqKeyFor(env, extractId);
      if (!auth) return new Response(JSON.stringify({ error: 'no key saved for this account', locations: [] }), { status: 501, headers: cors });
      let body = {};
      try { body = await request.json(); } catch {}
      const caption = String(body.caption || '').slice(0, 4000);
      if (!caption) return new Response(JSON.stringify({ locations: [] }), { headers: cors });
      if (auth.shared && !(await spendQuota(env, extractId))) {
        return new Response(JSON.stringify({ error: 'Daily limit reached, try again tomorrow', locations: [] }), { status: 429, headers: cors });
      }
      try {
        return new Response(JSON.stringify({ locations: await extractLocations(auth.key, caption) }), { headers: cors });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message, locations: [] }), { status: 502, headers: cors });
      }
    }

    // ── Share route ─────────────────────────────────────────────────────────
    const shareId = url.searchParams.get('share');
    if (shareId) {
      const data = await env.REELMAP.get(`share:${shareId}`);
      return new Response(data || JSON.stringify({ error: 'not found' }), { headers: cors });
    }

    // ── Reddit proxy via vxreddit OG scrape ────────────────────────────────
    const redditUrl = url.searchParams.get('reddit');
    if (redditUrl) {
      try {
        // Convert any reddit.com URL to vxreddit.com — vxreddit serves rich OG
        // meta tags to bots (same trick as fxtwitter) even for short /s/ links
        const vxUrl = redditUrl
          .replace(/^https?:\/\/(www\.)?reddit\.com/, 'https://www.vxreddit.com')
          .replace(/^https?:\/\/(www\.)?vxreddit\.com/, 'https://www.vxreddit.com');

        const botUA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
        const res = await fetch(vxUrl, {
          headers: { 'User-Agent': botUA, 'Accept': 'text/html,*/*' },
          redirect: 'follow',
        });

        const html = await res.text();
        const getMeta = (prop) => {
          const m = html.match(new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"'<]+)["']`, 'i'))
                   || html.match(new RegExp(`<meta[^>]+content=["']([^"'<]+)["'][^>]+property=["']${prop}["']`, 'i'))
                   || html.match(new RegExp(`<meta[^>]+name=["']${prop}["'][^>]+content=["']([^"'<]+)["']`, 'i'));
          return m ? m[1].replace(/&amp;/g,'&').replace(/&#039;/g,"'").replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>') : '';
        };

        const title = getMeta('og:title') || getMeta('twitter:title') || '';
        const description = getMeta('og:description') || getMeta('twitter:description') || '';
        const thumbnail = getMeta('og:image') || getMeta('twitter:image') || '';

        if (!title && !description) {
          return new Response(JSON.stringify({ error: 'Could not extract content from vxreddit', debug: html.slice(0, 300) }), { headers: cors });
        }

        const caption = [title, description].filter(Boolean).join('\n\n');
        return new Response(JSON.stringify({ caption, thumbnail, title }), { headers: cors });
      } catch(e) {
        return new Response(JSON.stringify({ error: e.message }), { headers: cors });
      }
    }

    // ── Instagram OG scraper ────────────────────────────────────────────────
    const igUrl = url.searchParams.get('url');
    if (!igUrl) return new Response(JSON.stringify({ error: 'no url' }), { status: 400, headers: cors });

    const agents = [
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Twitterbot/1.0',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    ];

    for (const agent of agents) {
      const res = await fetch(igUrl, {
        headers: {
          'User-Agent': agent,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.5',
        },
        redirect: 'follow',
      });

      const html = await res.text();

      const getMeta = (prop) => {
        const m = html.match(new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"'<]+)["']`, 'i'))
                 || html.match(new RegExp(`<meta[^>]+content=["']([^"'<]+)["'][^>]+property=["']${prop}["']`, 'i'));
        return m ? m[1].replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"') : '';
      };

      const caption   = getMeta('og:description') || getMeta('og:title') || '';
      const thumbnail = getMeta('og:image') || '';

      if (caption) {
        return new Response(JSON.stringify({ caption, thumbnail, agent }), { headers: cors });
      }
    }

    // Debug fallback
    const res = await fetch(igUrl, { headers: { 'User-Agent': agents[0] }, redirect: 'follow' });
    const html = await res.text();
    return new Response(JSON.stringify({ caption: '', thumbnail: '', debug: html.slice(0, 500) }), { headers: cors });
  },
};
