/**
 * 局域网下载的端到端检查：配置/开关路由、Range、HEAD，以及 lan_download 工具。
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { apply, resolveConfig, parseDownloadRange } from '../lib/index.js'

const TEST_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), 'dsh-lan-gateway-download-test-'))
process.env.DSH_PROFILE_DIR = TEST_STATE_DIR
process.on('exit', () => {
  try { rmSync(TEST_STATE_DIR, { recursive: true, force: true }) } catch {}
})

const results = []
async function check(name, run) {
  try {
    await run()
    results.push([true, name])
  } catch (error) {
    results.push([false, `${name} :: ${error.message}`])
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function freePort() {
  const probe = http.createServer()
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function waitForListener(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ping`)
      if (response.ok) return
    } catch {}
    if (Date.now() > deadline) throw new Error(`listener ${port} never came up`)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

/** 直接调用 DSH webServer 路由的 handler（不经过 DSH HTTP 服务）。 */
function invoke(handler, method, body) {
  return new Promise((resolve, reject) => {
    const request = new PassThrough()
    request.method = method
    request.headers = {}
    const chunks = []
    const response = {
      status: 0,
      headers: {},
      writeHead(status, headers = {}) { this.status = status; this.headers = { ...this.headers, ...headers } },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk))
        resolve({ status: this.status, headers: this.headers, text: Buffer.concat(chunks).toString('utf8') })
      },
    }
    Promise.resolve(handler(request, response)).catch(reject)
    request.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

await check('parseDownloadRange accepts closed/open/suffix single ranges', () => {
  const closed = parseDownloadRange('bytes=0-3', 10)
  assert(closed.start === 0 && closed.end === 3, JSON.stringify(closed))
  const open = parseDownloadRange('bytes=5-', 10)
  assert(open.start === 5 && open.end === 9, JSON.stringify(open))
  const suffix = parseDownloadRange('bytes=-3', 10)
  assert(suffix.start === 7 && suffix.end === 9, JSON.stringify(suffix))
  assert(parseDownloadRange('bytes=0-1,3-4', 10) === null, 'multi-range must be rejected')
  assert(parseDownloadRange('bytes=99-', 10) === null, 'unsatisfiable range must be rejected')
})

const upstream = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"upstream":true}')
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
const listenerPort = await freePort()
const listenerPortB = await freePort()
const shareDir = path.join(TEST_STATE_DIR, 'share')
mkdirSync(shareDir, { recursive: true })
writeFileSync(path.join(shareDir, '资料 1.txt'), '0123456789')

const routes = new Map()
const tools = []
const cleanups = []
const webCtx = {
  effect(factory) { const dispose = factory(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose },
  webServer: {
    register(definition) {
      routes.set(definition.path, definition)
      return () => routes.delete(definition.path)
    },
  },
}
const ctx = {
  get(name) {
    if (name === 'webServer') return webServerRef.current
    if (name === 'tools') return ctx.tools
    return undefined
  },
  on() {},
  effect(factory) { const dispose = factory(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose },
  logger: () => ({ info() {}, warn() {}, error() {} }),
  inject(_names, callback) { callback(webCtx) },
  tools: {
    register(definition) { tools.push(definition); return () => {} },
  },
}
const webServerRef = {
  current: {
    host: '127.0.0.1',
    port: upstreamPort,
    protocol: 'http:',
    getOrigin: () => `http://127.0.0.1:${upstreamPort}`,
  },
}
apply(ctx, resolveConfig({
  listeners: [
    { host: '127.0.0.1', port: listenerPort },
    { host: '127.0.0.1', port: listenerPortB },
  ],
}))
await waitForListener(listenerPort)
await waitForListener(listenerPortB)

try {
  const getStatus = () => invoke(routes.get('/lan-gateway/download').handler, 'GET')
  const initial = await getStatus()
  await check('download route starts disabled with the listener URLs', () => {
    const value = JSON.parse(initial.text)
    assert(initial.status === 200 && value.enabled === false, initial.text)
    assert(value.urls.includes(`http://127.0.0.1:${listenerPort}`), JSON.stringify(value.urls))
    assert(value.urls.includes(`http://127.0.0.1:${listenerPortB}`), JSON.stringify(value.urls))
    assert(!('files' in value), 'settings status must not include the file list')
  })

  const configured = await invoke(routes.get('/lan-gateway/download/config').handler, 'POST', { directory: shareDir })
  const configuredValue = JSON.parse(configured.text)
  await check('setting the shared directory persists without returning a file list', () => {
    assert(configured.status === 200 && configuredValue.directory === shareDir, configured.text)
    assert(!('files' in configuredValue), configured.text)
  })

  const toggled = await invoke(routes.get('/lan-gateway/download/toggle').handler, 'POST', { enabled: true })
  await check('download can be enabled through the route', () => JSON.parse(toggled.text).enabled === true)

  const url = `http://127.0.0.1:${listenerPort}/lan-download/${encodeURIComponent('资料 1.txt')}`
  const full = await fetch(url)
  await check('download route serves the file without DSH login', async () => {
    assert(full.status === 200, String(full.status))
    assert(await full.text() === '0123456789', 'unexpected body')
    assert(full.headers.get('accept-ranges') === 'bytes', full.headers.get('accept-ranges'))
  })
  const partial = await fetch(url, { headers: { range: 'bytes=2-5' } })
  await check('download route honors a byte range with 206', async () => {
    assert(partial.status === 206, String(partial.status))
    assert(partial.headers.get('content-range') === 'bytes 2-5/10', partial.headers.get('content-range'))
    assert(await partial.text() === '2345', 'unexpected partial body')
  })
  const invalid = await fetch(url, { headers: { range: 'bytes=99-100' } })
  await check('download route rejects an unsatisfiable range with 416', async () => {
    assert(invalid.status === 416, String(invalid.status))
    assert(invalid.headers.get('content-range') === 'bytes */10', invalid.headers.get('content-range'))
  })
  const head = await fetch(url, { method: 'HEAD' })
  await check('download route answers HEAD with the same metadata and no body', async () => {
    assert(head.status === 200 && await head.text() === '', 'unexpected HEAD response')
    assert(head.headers.get('content-length') === '10', head.headers.get('content-length'))
  })

  const tool = tools.find((definition) => definition.name === 'lan_download')
  await check('lan_download tool is registered with status/publish/stop actions', () => {
    assert(tool !== undefined, 'missing lan_download tool')
    assert(JSON.stringify(tool.parameters.properties.action.enum) === JSON.stringify(['status', 'publish', 'stop']), JSON.stringify(tool.parameters))
  })
  const source = path.join(TEST_STATE_DIR, '外部文件.txt')
  writeFileSync(source, 'hello')
  const beforePublish = await tool.execute({ action: 'status' })
  await check('lan_download status returns lightweight state without files', () => {
    assert(beforePublish.ok === true && !('files' in beforePublish), JSON.stringify(beforePublish))
  })
  const published = await tool.execute({ action: 'publish', path: source })
  await check('lan_download publish copies the file and returns all links', () => {
    assert(published.ok === true && published.enabled === true, JSON.stringify(published))
    assert(!('files' in published), 'publish must not return a file listing')
    assert(published.links.some((link) => link.endsWith(`/lan-download/${encodeURIComponent('外部文件.txt')}`)), JSON.stringify(published.links))
    assert(tool.output.render({ action: 'publish' }, published)[0].text.includes(published.links[0]), 'render omits links')
  })
  const stopped = await tool.execute({ action: 'stop' })
  const afterStop = await fetch(url)
  await check('lan_download stop disables the public download route', async () => {
    assert(stopped.ok === true && stopped.enabled === false, JSON.stringify(stopped))
    assert(!('files' in stopped), 'stop must not return a file listing')
    assert(afterStop.status === 404, String(afterStop.status))
  })
} finally {
  for (const dispose of cleanups.reverse()) {
    try { await dispose() } catch {}
  }
  upstream.closeAllConnections?.()
  await new Promise((resolve) => upstream.close(resolve))
}

for (const [ok, name] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
const failed = results.filter(([ok]) => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
if (failed) process.exitCode = 1
setTimeout(() => process.exit(failed ? 1 : 0), 50)
