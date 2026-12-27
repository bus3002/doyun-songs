/* 도윤이 동요집 — 오프라인 저장(Service Worker).
   책장(index.html)은 네트워크 우선이라 새 동요가 올라오면 그대로 받고, 끊겼을 때만 캐시로 연다.
   그림(*.jpg·*.png)·timeline.json·*.mp3 는 한 번 보거나 들은 것을 캐시에서 먼저 꺼낸다.
   <audio> 가 보내는 Range(bytes=...) 요청은 캐시에 담긴 전체 음원에서 잘라 206 Partial Content 로 답해
   인터넷이 없는 차 안에서도 재생·시크가 되게 한다. */
var CACHE = 'doyun-songs-v2';
var PREFIX = 'doyun-songs-';   /* 같은 오리진(bus3002.github.io)의 다른 앱 캐시(doyun-books-*)는 건드리지 않는다 */
var CORE = ['./', './index.html', './manifest.json', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) { return cache.addAll(CORE); }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k.indexOf(PREFIX) === 0 && k !== CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

/* 'bytes=0-', 'bytes=100-199', 'bytes=-500' 형태를 {start, end} 로 */
function parseRange(header, size) {
  var m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  var start, end;
  if (m[1] === '') {
    var n = parseInt(m[2], 10);
    if (!n) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = (m[2] === '') ? size - 1 : parseInt(m[2], 10);
  }
  if (isNaN(start) || isNaN(end) || start < 0 || start > end || start >= size) return null;
  if (end >= size) end = size - 1;
  return { start: start, end: end };
}

/* Range 요청: 캐시(또는 처음 한 번은 네트워크)에서 전체 파일을 받아 요청 구간만 잘라 206 으로 답한다 */
function answerRange(req, url) {
  return caches.open(CACHE).then(function (cache) {
    return cache.match(url.href, { ignoreVary: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(url.href, { credentials: 'same-origin' }).then(function (res) {
        if (res && res.status === 200) {
          cache.put(url.href, res.clone()).catch(function () {});
        }
        return res;
      });
    });
  }).then(function (full) {
    if (!full) return new Response('', { status: 504, statusText: 'Gateway Timeout' });
    if (full.status !== 200) return full;   /* 이미 206 이거나 오류 응답이면 그대로 */
    return full.arrayBuffer().then(function (buf) {
      var size = buf.byteLength;
      var rangeHeader = req.headers.get('range');
      var range = parseRange(rangeHeader, size);
      var type = full.headers.get('Content-Type') || 'audio/mpeg';
      if (!range) {
        if (/^bytes=\d+-/.test(String(rangeHeader || '').trim())) {
          /* 파일 범위를 넘는 요청 */
          var h416 = new Headers();
          h416.set('Content-Range', 'bytes */' + size);
          return new Response('', { status: 416, statusText: 'Range Not Satisfiable', headers: h416 });
        }
        var h200 = new Headers();
        h200.set('Content-Type', type);
        h200.set('Content-Length', String(size));
        h200.set('Accept-Ranges', 'bytes');
        return new Response(buf, { status: 200, statusText: 'OK', headers: h200 });
      }
      var body = buf.slice(range.start, range.end + 1);
      var h = new Headers();
      h.set('Content-Type', type);
      h.set('Content-Length', String(body.byteLength));
      h.set('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size);
      h.set('Accept-Ranges', 'bytes');
      return new Response(body, { status: 206, statusText: 'Partial Content', headers: h });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   /* 외부 요청은 브라우저에 맡긴다 */

  var isDoc = req.mode === 'navigate' || /\/$/.test(url.pathname) || /\/index\.html$/.test(url.pathname);

  if (isDoc) {
    /* 책장 문서: 네트워크 우선 → 끊겼을 때만 캐시 */
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.status === 200) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { return cache.put('./index.html', copy); }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.open(CACHE).then(function (cache) {
          return cache.match('./index.html', { ignoreVary: true }).then(function (hit) {
            return hit || cache.match('./', { ignoreVary: true });
          });
        }).then(function (hit) {
          return hit || new Response('오프라인 상태예요. 와이파이에서 한 번 열어 두면 여기서 열려요.', {
            status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        });
      })
    );
    return;
  }

  if (req.headers.get('range')) {
    event.respondWith(answerRange(req, url).catch(function () {
      return new Response('', { status: 504, statusText: 'Gateway Timeout' });
    }));
    return;
  }

  /* 그림·타임라인·음원 등: 캐시 우선, 처음 한 번은 받아서 저장 */
  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(req, { ignoreVary: true }).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (res) {
          if (res && res.status === 200) {
            cache.put(req, res.clone()).catch(function () {});
          }
          return res;
        });
      });
    }).catch(function () {
      return new Response('', { status: 504, statusText: 'Gateway Timeout' });
    })
  );
});
