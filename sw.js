const CACHE = 'reelmap-v1';

self.addEventListener('install', e => {
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(clients.claim());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Handle share target — redirect to home with shared URL as hash
  if (url.pathname.endsWith('/share-target')) {
    const home = self.registration.scope;
    const sharedUrl = url.searchParams.get('url') || url.searchParams.get('text') || '';
    // Extract Instagram/YouTube URL from the shared text
    const match = sharedUrl.match(/https?:\/\/[^\s]+/);
    const reelUrl = match ? match[0] : sharedUrl;

    e.respondWith(
      (async () => {
        const allClients = await clients.matchAll({ type: 'window' });
        if (allClients.length > 0) {
          // App already open — post message to it
          allClients[0].postMessage({ type: 'SHARE_URL', url: reelUrl });
          allClients[0].focus();
          return Response.redirect(home, 303);
        }
        // App not open — redirect with URL in hash
        return Response.redirect(`${home}#share=${encodeURIComponent(reelUrl)}`, 303);
      })()
    );
    return;
  }

  // Pass everything else through
  e.respondWith(fetch(e.request));
});
