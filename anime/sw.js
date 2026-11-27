// dango static build: routes /api/* to the tab that runs the backend, rewrites
// root-relative asset paths into the app's folder, and serves index.html for
// client-side routes.
const BASE = new URL(self.registration.scope).pathname // e.g. /anime/
const SHELL = BASE + 'index.html'
const CACHE = 'dango-shell-v1'
let leaderId = null

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.add(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting())
  )
})
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('message', (e) => {
  if (e.data?.type === 'dango-leader' && e.source) leaderId = e.source.id
})

function ask(client, msg, transfer, ms) {
  return new Promise((resolve) => {
    const ch = new MessageChannel()
    const t = setTimeout(() => resolve(null), ms)
    ch.port1.onmessage = (ev) => {
      clearTimeout(t)
      resolve(ev.data)
    }
    client.postMessage(msg, [ch.port2, ...(transfer || [])])
  })
}

async function findLeader() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (leaderId) {
      const c = await self.clients.get(leaderId)
      if (c) return c
      leaderId = null
    }
    const all = await self.clients.matchAll({ type: 'window' })
    const answers = await Promise.all(all.map((c) => ask(c, { type: 'dango-who-leads' }, [], 1000).then((a) => (a?.leader ? c : null))))
    const found = answers.find(Boolean)
    if (found) {
      leaderId = found.id
      return found
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
}

async function toBackend(request, body, retries = 3) {
  if (body === undefined) body = ['GET', 'HEAD'].includes(request.method) ? null : await request.arrayBuffer()
  const leader = await findLeader()
  if (!leader) return new Response(JSON.stringify({ error: 'Backend is starting up' }), { status: 503, headers: { 'content-type': 'application/json', 'x-dango-not-ready': '1' } })
  const ch = new MessageChannel()
  const port = ch.port1
  let watch
  const head = new Promise((resolve) => {
    port.onmessage = (ev) => {
      if (ev.data?.type === 'head' || ev.data?.type === 'not-leader') resolve(ev.data)
    }
    // a leader tab that closes before answering never replies; notice and move on
    watch = setInterval(async () => {
      if (!(await self.clients.get(leader.id))) resolve({ type: 'not-leader' })
    }, 2000)
  }).finally(() => clearInterval(watch))
  // copy: transferring would detach the body needed for a retry
  const payload = body ? body.slice(0) : null
  leader.postMessage(
    { type: 'dango-api', url: request.url, method: request.method, headers: [...request.headers], body: payload },
    [ch.port2, ...(payload ? [payload] : [])]
  )
  const h = await head
  if (h.type === 'not-leader') {
    leaderId = null
    if (retries <= 0) return new Response(JSON.stringify({ error: 'Backend is starting up' }), { status: 503, headers: { 'content-type': 'application/json', 'x-dango-not-ready': '1' } })
    return toBackend(request, body, retries - 1)
  }
  let waiting = null
  let closed = false
  const stream = h.hasBody
    ? new ReadableStream({
        start(controller) {
          port.onmessage = (ev) => {
            const m = ev.data
            const w = waiting
            waiting = null
            if (m.type === 'chunk') controller.enqueue(new Uint8Array(m.data))
            else if (m.type === 'end') {
              closed = true
              controller.close()
            } else if (m.type === 'error') {
              closed = true
              controller.error(new Error(m.error))
            }
            w?.()
          }
          request.signal?.addEventListener('abort', () => {
            if (!closed) port.postMessage({ type: 'cancel' })
          })
        },
        pull() {
          if (closed) return
          return new Promise((resolve) => {
            waiting = resolve
            port.postMessage({ type: 'pull' })
          })
        },
        cancel() {
          closed = true
          port.postMessage({ type: 'cancel' })
        },
      })
    : null
  const nullBody = [101, 204, 205, 304].includes(h.status) || request.method === 'HEAD'
  return new Response(nullBody ? null : stream, { status: h.status, statusText: h.statusText, headers: h.headers })
}

async function shell(request) {
  try {
    const res = await fetch(request)
    if (res.status !== 404) return res
    // a client-side route: GitHub Pages has no such file, so serve the app shell
    const fresh = await fetch(SHELL, { cache: 'no-cache' })
    if (fresh.ok) {
      caches.open(CACHE).then((c) => c.put(SHELL, fresh.clone())).catch(() => {})
      return fresh
    }
  } catch {
    // offline: fall through to the cached shell
  }
  const cached = await caches.match(SHELL)
  return cached || new Response('dango is offline', { status: 503, headers: { 'content-type': 'text/plain' } })
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(toBackend(e.request))
    return
  }
  if (e.request.mode === 'navigate') {
    if (url.pathname.startsWith(BASE) || url.pathname + '/' === BASE) e.respondWith(shell(e.request))
    return
  }
  // root-relative assets the client hard-codes (e.g. /logo-mascot.png) live under BASE
  if (!url.pathname.startsWith(BASE)) {
    e.respondWith(fetch(BASE + url.pathname.slice(1) + url.search))
  }
})
