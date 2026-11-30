/* Offline shell: cache-first for the app's own files, bumping CACHE replaces the old copy. */
var CACHE = 'vulcan-shell-v1';
var FILES = ['./', './index.html', './manifest.webmanifest', './ui/style.css', './ui/app.js', './core/hash.js', './core/store.js', './core/events.js', './core/status.js', './core/ops.js', './core/importer.js', './core/backup.js', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png'];
self.addEventListener('install', function(e){ e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(FILES); }).then(function(){ return self.skipWaiting(); })); });
self.addEventListener('activate', function(e){ e.waitUntil(caches.keys().then(function(ks){ return Promise.all(ks.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); })); }).then(function(){ return self.clients.claim(); })); });
self.addEventListener('fetch', function(e){
  if(e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then(function(hit){ return hit || fetch(e.request); }));
});
