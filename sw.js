const CACHE = 'piano-v1';
const FILES = ['./', 'index.html', 'auth.html', 'instrukcja.html', 'style.css',
  'app.js', 'chord_analyzer.js', 'chord_dictionary.js', 'midi_manager.js', 'notation.js',
  'piano_sampler.js', 'piano_view.js', 'session_recorder.js', 'settings.js',
  'supabase_client.js', 'themes.js', 'video_export.js', 'visualizer.js', 'manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('supabase.co')) return;   // baza zawsze online
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok && (url.origin === location.origin || url.hostname === 'cdn.jsdelivr.net')) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req))
  );
});
