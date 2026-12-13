const http = require('http');
const https = require('https');

const PORT = 4201;

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');

  const u = new URL(req.url, `http://localhost:${PORT}`);
  const redditUrl = u.searchParams.get('reddit');
  if (!redditUrl) { res.end(JSON.stringify({ error: 'no url' })); return; }

  const path = redditUrl.split('?')[0].replace(/\/?$/, '').replace(/^https?:\/\/(www\.)?reddit\.com/, '');
  const fetchUrl = `https://www.reddit.com${path}/.json?raw_json=1`;

  const options = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; bot/1.0)',
      'Accept': 'application/json',
    }
  };

  https.get(fetchUrl, options, (r) => {
    // Follow redirect if needed
    if (r.statusCode === 301 || r.statusCode === 302) {
      res.end(JSON.stringify({ error: `Redirect to ${r.headers.location}` }));
      return;
    }
    let body = '';
    r.on('data', chunk => body += chunk);
    r.on('end', () => {
      if (!body.trim().startsWith('[') && !body.trim().startsWith('{')) {
        res.end(JSON.stringify({ error: `Reddit returned HTML (status ${r.statusCode}) — post may be private or removed` }));
        return;
      }
      try {
        const data = JSON.parse(body);
        const post = data[0]?.data?.children?.[0]?.data;
        if (!post) { res.end(JSON.stringify({ error: 'post not found' })); return; }
        const comments = (data[1]?.data?.children || [])
          .slice(0, 5).map(c => c.data?.body || '').filter(Boolean).join('\n\n');
        const combined = [post.title, post.selftext, comments ? '---Top comments---\n' + comments : ''].filter(Boolean).join('\n\n');
        const thumbnail = post.thumbnail?.startsWith('http') ? post.thumbnail : '';
        res.end(JSON.stringify({ caption: combined, thumbnail, subreddit: post.subreddit, title: post.title }));
      } catch(e) { res.end(JSON.stringify({ error: e.message, raw: body.slice(0,200) })); }
    });
  }).on('error', e => res.end(JSON.stringify({ error: e.message })));
});

server.listen(PORT, () => console.log(`Reddit proxy running on http://localhost:${PORT}`));
