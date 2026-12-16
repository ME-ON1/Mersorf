export default {
  async fetch(request, env) {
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

    // ── Inbox routes: links shared from the phone, waiting for the web app ──
    const inboxId = url.searchParams.get('inbox');
    if (inboxId) {
      const key = `inbox:${inboxId}`;
      const items = JSON.parse((await env.REELMAP.get(key)) || '[]');

      if (request.method === 'GET') {
        return new Response(JSON.stringify({ items }), { headers: cors });
      }

      if (request.method === 'POST') {
        const ack = url.searchParams.get('ack');
        let next;
        if (ack) {
          const done = new Set(ack.split(','));
          next = items.filter(i => !done.has(i.id));
        } else {
          let body = {};
          try { body = await request.json(); } catch {}
          const link = String(body.url || '').trim();
          if (!/^https?:\/\//i.test(link) || link.length > 2000) {
            return new Response(JSON.stringify({ error: 'invalid url' }), { status: 400, headers: cors });
          }
          next = items.some(i => i.url === link)
            ? items
            : [...items, { id: crypto.randomUUID(), url: link, at: Date.now() }].slice(-100);
        }
        await env.REELMAP.put(key, JSON.stringify(next), { expirationTtl: 60 * 60 * 24 * 90 });
        return new Response(JSON.stringify({ ok: true, waiting: next.length }), { headers: cors });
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
