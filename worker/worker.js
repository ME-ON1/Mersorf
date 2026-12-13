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

    // ── Share route ─────────────────────────────────────────────────────────
    const shareId = url.searchParams.get('share');
    if (shareId) {
      const data = await env.REELMAP.get(`share:${shareId}`);
      return new Response(data || JSON.stringify({ error: 'not found' }), { headers: cors });
    }

    // ── Reddit proxy ────────────────────────────────────────────────────────
    const redditUrl = url.searchParams.get('reddit');
    if (redditUrl) {
      try {
        const path = redditUrl.split('?')[0].replace(/\/?$/, '').replace(/^https?:\/\/(www\.)?reddit\.com/, '');
        const browserUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
        const attempts = [`https://api.reddit.com${path}.json`, `https://old.reddit.com${path}.json`];
        let res, lastStatus;
        for (const attempt of attempts) {
          res = await fetch(attempt, { headers: { 'User-Agent': browserUA, 'Accept': 'application/json' } });
          lastStatus = res.status;
          if (res.ok) break;
        }
        if (!res.ok) return new Response(JSON.stringify({ error: `Reddit returned ${lastStatus}` }), { headers: cors });
        const data = await res.json();
        const post = data[0]?.data?.children?.[0]?.data;
        if (!post) return new Response(JSON.stringify({ error: 'post not found' }), { headers: cors });
        const comments = (data[1]?.data?.children || [])
          .slice(0, 5).map(c => c.data?.body || '').filter(Boolean).join('\n\n');
        const combined = [post.title, post.selftext, comments ? '---Top comments---\n' + comments : ''].filter(Boolean).join('\n\n');
        const thumbnail = post.thumbnail?.startsWith('http') ? post.thumbnail : '';
        return new Response(JSON.stringify({ caption: combined, thumbnail, subreddit: post.subreddit, title: post.title }), { headers: cors });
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
