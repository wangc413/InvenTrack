/* 发货助手 service worker：首次打开把整个应用缓存到手机，之后断网也能开、秒开。
 * 策略：
 *  - 静态资源走「缓存优先 + 后台更新」，在 fetch 时逐个缓存，不依赖 install 时一次性 addAll
 *    （避免某个 URL 失败导致整个 SW 安装失败）。
 *  - 数据不走网络（存 IndexedDB），这里不拦截、不缓存任何数据。
 *  - 版本号变化时旧缓存清理。
 */
const CACHE = 'fahuo-v17'
const INDEX_URL = './index.html'
const FALLBACK_SHARECODE = '7OKMF6TKZ7'

/** 优先用注册 SW 时带上的分享码，取不到就用应用固定的那个 */
function resourceShareCode() {
  try {
    return new URL(self.location.href).searchParams.get('sharecode') || FALLBACK_SHARECODE
  } catch {
    return FALLBACK_SHARECODE
  }
}

/**
 * 桌面图标启动时，URL 常常丢掉 ?sharecode=...（manifest 的 start_url 老版本是 "./"），
 * 网关会直接回 403「链接不完整」。这里在导航请求上把分享码补回去，
 * 让「已经添加到主屏幕的旧图标」不用删了重加也能打开。
 */
function ensureShareCode(req) {
  const url = new URL(req.url)
  if (url.searchParams.has('sharecode')) return req
  url.searchParams.set('sharecode', resourceShareCode())
  return new Request(url.toString(), {
    method: req.method,
    headers: req.headers,
    credentials: req.credentials,
    redirect: req.redirect,
    referrerPolicy: req.referrerPolicy,
    cache: req.cache,
  })
}

self.addEventListener('install', () => {
  // 不预缓存，只声明接管，避免 install 失败；资源在首次 fetch 时落缓存
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return

  // 页面导航：网络优先，失败回退缓存（断网时也能进应用）。
  // 补上 sharecode 后再发，否则桌面图标启动会被网关拦成「链接不完整」。
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(ensureShareCode(req))
        .then((res) => {
          const copy = res.clone()
          caches.open(CACHE).then((c) => c.put(INDEX_URL, copy))
          return res
        })
        .catch(() => caches.match(INDEX_URL)),
    )
    return
  }

  // 其余静态资源：网络优先，拿到最新代码就更新缓存；断网时回退缓存（离线仍可用）
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone()
          caches.open(CACHE).then((c) => c.put(req, copy))
        }
        return res
      })
      .catch(() => caches.match(req)),
  )
})
