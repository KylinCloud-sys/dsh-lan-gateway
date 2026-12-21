/**
 * dsh-lan-gateway — 局域网网关插件
 *
 * 目的：DSH 桌面端本体保持在回环地址（默认 127.0.0.1:3080，也允许 0 让系统
 * 随机分配端口），本插件额外监听用户配置的入口地址，把请求反向代理到本体，
 * 让虚拟局域网和家庭局域网上的设备也能打开同一个 DSH。
 *
 * 为什么不直接让 DSH 绑 0.0.0.0：DSH 的 webserver 显式拒绝通配地址，
 * 只接受单个具体网卡 IP；一次 listen 无法同时覆盖回环和局域网地址。
 *
 * 关于终点：**终点不做成配置项**，而是每次请求从宿主的 webServer 服务读取
 * 实际绑定的地址/端口/协议。这样 DSH 用 port: 0 随机端口、临时换端口、或启用
 * TLS 时，网关都自动跟随，不需要跟着改配置，也没有办法把它指向别处。
 *
 * 关于 Host：DSH 的 /api 和首页都有 Host/Origin 信任栅栏，且浏览器 cookie
 * 是按 Host 头签发的（authority 参与 cookie 名）。网关把上游 Host 统一改写成
 * **稳定的回环 authority**（127.0.0.1:<网关监听端口>），既过栅栏（回环地址
 * 不限端口），又不会因 DSH 本体的随机端口在重启后变化而让所有认证 cookie
 * 失效。
 *
 * @module dsh-lan-gateway
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile, mkdir, readdir, stat, realpath, copyFile } from 'node:fs/promises'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { Schema } from './schema.js'
/** 插件标识，供 profile 配置树引用。 */
export const name = 'lan-gateway'

/**
 * Live settings schema. Only the listener list is editable: the upstream
 * endpoint is derived from the host's own webserver at request time.
 */
const Listener = Schema.object({
  host: Schema.string().min(1).max(253).required(),
  port: Schema.number().min(1).max(65535).step(1).required(),
})
export const Config = Schema.object({
  listeners: Schema.array(Listener).default([{ host: '0.0.0.0', port: 3081 }]).volatile(),
  // Runtime-only action nonce. The settings page increments it to request an immediate retry.
  rebindNonce: Schema.number().min(0).step(1).default(0).volatile(),
  // Read-only echo of each listener's real bind result. The plugin fills this in;
  // the settings page only displays it. Volatile so it can update live.
  bindStates: Schema.array(Schema.any()).default([]).volatile(),
  // Legacy configuration remains honored when the new editable field is absent.
  listenHosts: Schema.array(Schema.string()).default(['0.0.0.0']),
  listenHost: Schema.string(),
  listenPort: Schema.number().default(3081),
})

/** 默认配置；旧版地址列表与共享端口会自动映射为独立的监听入口。 */
export const DEFAULTS = {
  // 默认监听所有网卡。想缩小暴露面时把它改成具体地址列表，例如
  // ['10.x.x.x', '192.168.0.x']，这样只在指定网段可达。
  listenHosts: ['0.0.0.0'],
  listenPort: 3081,
}

/**
 * 归一化监听地址列表。
 *
 * 同时接受 `listenHosts`（数组）与旧版的 `listenHost`（单个字符串），
 * 后者保留是为了不破坏已有配置。去重并保持书写顺序。
 *
 * @param raw - 原始配置对象。
 * @returns 非空的地址数组。
 */
function normalizeHosts(raw) {
  const candidate = raw.listenHosts ?? raw.listenHost ?? DEFAULTS.listenHosts
  const list = Array.isArray(candidate) ? candidate : [candidate]
  const hosts = []
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error('lan-gateway: listenHosts 必须是非空字符串数组')
    }
    const host = item.trim()
    if (!hosts.includes(host)) hosts.push(host)
  }
  if (hosts.length === 0) throw new Error('lan-gateway: listenHosts 至少要提供一个监听地址')
  return hosts
}

/** Validate listeners on the Host before persistence, including cross-row conflicts. */
export function resolveConfig(raw = {}) {
  const config = { ...DEFAULTS, ...raw }
  // 终点在请求时从宿主 webServer 读取，不再是一个配置项。旧配置里的
  // upstreamHost/upstreamPort 过去只能等于 127.0.0.1:3080，这里静默丢弃。
  delete config.upstreamHost
  delete config.upstreamPort
  const value = typeof raw.listeners?.get === 'function' ? raw.listeners.get() : raw.listeners
  const listeners = Array.isArray(value)
    ? value
    : normalizeHosts(raw).map((host) => ({ host, port: Number(config.listenPort) }))
  if (!Array.isArray(listeners)) throw new Error('lan-gateway: listeners 必须是数组')
  config.rebindNonce = Number(readVolatileValue(raw.rebindNonce) ?? 0)
  if (!Number.isInteger(config.rebindNonce) || config.rebindNonce < 0) {
    throw new Error('lan-gateway: rebindNonce 必须是非负整数')
  }
  config.listeners = listeners.map((item) => {
    const host = typeof item?.host === 'string' ? item.host.trim() : ''
    const port = item?.port
    if (!host || /[\s/\\?#@]/u.test(host) || (net.isIP(host) === 0 && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu.test(host))) {
      throw new Error('lan-gateway: 监听地址应为 IP 或主机名，不带协议、路径和端口')
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('lan-gateway: 监听端口必须是 1-65535 的整数')
    }
    return { host: host.toLowerCase(), port }
  })
  for (let i = 0; i < config.listeners.length; i++) {
    const a = config.listeners[i]
    for (const b of config.listeners.slice(0, i)) {
      if (a.port === b.port && (a.host === b.host || ['0.0.0.0', '::'].includes(a.host) || ['0.0.0.0', '::'].includes(b.host))) {
        throw new Error('lan-gateway: 同一端口的监听地址重复或与通配地址冲突')
      }
    }
  }
  return config
}

// Preserve the Schemastery object metadata used by settings, while performing
// migration and full Host-only validation at the Standard Schema boundary.
function readVolatileValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

Object.defineProperty(Config, '~standard', { value: {
  version: 1,
  vendor: 'dsh-lan-gateway',
  validate(raw) {
    try {
      const input = { ...(raw ?? {}) }
      // 终点已改为运行时跟随宿主 webServer：旧的 upstreamHost/upstreamPort
      // 直接丢弃，别让它们留在 fiber.config 里（否则设置页要显示两个永远为
      // 3080 的死字段，保存时还会被判成不可编辑字段）。
      delete input.upstreamHost
      delete input.upstreamPort
      const normalized = resolveConfig(input)
      const result = Config.validate({
        ...input,
        listeners: normalized.listeners,
        rebindNonce: readVolatileValue(input.rebindNonce),
        // 状态由插件回写，用户保存时不应该把它当输入覆盖掉。
        bindStates: readVolatileValue(input.bindStates) ?? [],
      })
      return result.issues ? result : { value: result.value }
    } catch (error) {
      return { issues: [{ message: error.message, path: [] }] }
    }
  },
} })

/** 逐跳（hop-by-hop）头：转发时必须剥离，由两端各自管理。 */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

/** 去掉逐跳头，返回新对象（不改原 headers）。 */
function stripHopByHop(headers) {
  const out = { ...headers }
  for (const key of HOP_BY_HOP) delete out[key]
  return out
}

/**
 * 该响应是否值得 gzip。
 *
 * DSH 的 webserver 带有 compression 配置，但它的客户端 bundle 路由实测**不压缩**：
 * 首页要拉约 11.8MB 原始 JS，经带宽受限的内网穿透隧道往往传到一半就断开。
 * 这些内容压缩率很高（约 4:1），在网关补一层 gzip 是收益最大的一处优化。
 *
 * 只处理文本类内容；已带 content-encoding 的响应、SSE 流、以及客户端未声明
 * 支持 gzip 的请求一律原样透传。
 *
 * @param req - 客户端请求（读取 Accept-Encoding）。
 * @param upstreamRes - 上游响应（读取 Content-Type / Content-Encoding）。
 * @returns 是否应该压缩。
 */
function shouldCompress(req, upstreamRes) {
  if (upstreamRes.headers['content-encoding'] !== undefined) return false
  const type = String(upstreamRes.headers['content-type'] ?? '')
  const compressible = /^(?:text\/|application\/(?:javascript|json|xml|wasm|x-javascript)|image\/svg\+xml)/iu.test(type)
  if (!compressible) return false
  // SSE 是长连接流，压缩会破坏逐条推送的时序。
  if (/text\/event-stream/iu.test(type)) return false
  const accept = String(req.headers['accept-encoding'] ?? '')
  return /\bgzip\b/iu.test(accept)
}

/**
 * DSH 浏览器认证 Cookie 的名称格式：
 * - Token 认证：dsh-auth-<base64url sha256>
 * - Remote 认证：dsh-remote-<base64url sha256>
 * 网关只识别/哈希这两个前缀的 Cookie，不读取 Cookie 内容以外的凭据。
 */
const DEVICE_COOKIE_RE = /^dsh-(?:auth|remote)-[A-Za-z0-9_-]{43}$/u
const DEVICE_ID_COOKIE = 'dsh-lan-device'
const DEVICE_ID_RE = /^[0-9a-f]{16}$/u

/**
 * 从请求头中找出与当前终点 authority 匹配的 DSH 认证 Cookie，并生成设备指纹。
 *
 * DSH 的 Token/Remote Cookie 名都按访问 authority 的 SHA-256 生成；
 * 只匹配当前终点，避免把其他 DSH 地址遗留的 Cookie 误当成当前设备。
 * 指纹不保存原始 Cookie，也不参与 DSH 的认证校验。
 */
function deviceCredential(req, authority) {
  const header = req.headers.cookie
  if (typeof header !== 'string' || header === '') return undefined
  let expectedNames
  if (typeof authority === 'string' && authority !== '') {
    const originDigest = createHash('sha256').update(authority).digest('base64url')
    // Token 的 HTTP Cookie 使用 authority（host:port），HTTPS 使用 origin；
    // Remote 使用 origin。两种都匹配，避免桌面/网页登录方式不同导致漏记。
    const hostOnly = authority.startsWith('http://') ? authority.slice('http://'.length) : authority
    const hostDigest = createHash('sha256').update(hostOnly).digest('base64url')
    expectedNames = new Set([
      `dsh-auth-${hostDigest}`,
      `dsh-auth-${originDigest}`,
      `dsh-remote-${originDigest}`,
    ])
  }
  let pluginDeviceId
  const credentials = []
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    const name = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (name === DEVICE_ID_COOKIE && DEVICE_ID_RE.test(value)) {
      pluginDeviceId = value
      continue
    }
    if (!DEVICE_COOKIE_RE.test(name) || (expectedNames !== undefined && !expectedNames.has(name))) continue
    credentials.push({
      name,
      value,
      method: name.startsWith('dsh-auth-') ? 'token' : 'remote',
    })
  }
  if (credentials.length === 0) return undefined
  const dshIds = credentials
    .map((item) => createHash('sha256').update(`${item.name}=${item.value}`).digest('hex').slice(0, 16))
    .sort()
  return {
    id: pluginDeviceId ?? createHash('sha256').update(dshIds.join('|')).digest('hex').slice(0, 16),
    pluginDeviceId,
    hasPluginCookie: pluginDeviceId !== undefined,
    methods: [...new Set(credentials.map((item) => item.method))],
    dshIds,
    names: [...new Set(credentials.map((item) => item.name))],
  }
}

/** 去掉请求头里的 DSH 认证 Cookie，保留其他普通 Cookie。 */
function withoutDeviceCookies(cookieHeader) {
  if (typeof cookieHeader !== 'string' || cookieHeader === '') return cookieHeader
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      const separator = part.indexOf('=')
      return separator <= 0 || !DEVICE_COOKIE_RE.test(part.slice(0, separator).trim())
    })
    .join('; ')
}

/**
 * 读取并限制 JSON 请求体，仅供本插件的本机设备管理路由使用。
 */
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let text = ''
    let done = false
    const fail = (error) => {
      if (done) return
      done = true
      reject(error)
    }
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      text += chunk
      if (text.length > limit) fail(new Error('request body too large'))
    })
    req.on('end', () => {
      if (done) return
      done = true
      try { resolve(text === '' ? {} : JSON.parse(text)) } catch (error) { reject(error) }
    })
    req.on('error', fail)
  })
}

/** 向设备管理路由发送 JSON。 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 返回 DSH profile 下的插件状态文件路径；没有 profile 目录时退回系统临时目录。 */
function profileStatePath(fileName) {
  const base = process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || os.tmpdir()
  return path.join(base, fileName)
}

/**
 * 解析单个 HTTP Range 头（只支持 bytes 范围）。
 * 返回 null 表示范围无效或不可满足；不得回退成整个文件。
 */
function parseDownloadRange(header, total) {
  if (typeof header !== 'string' || !header.startsWith('bytes=')) return null
  const value = header.slice(6).trim()
  if (value === '' || value.includes(',')) return null
  const match = /^(\d*)-(\d*)$/u.exec(value)
  if (match === null || (match[1] === '' && match[2] === '')) return null
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || total <= 0) return null
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? total - 1 : Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
    if (start < 0 || end < start || start >= total) return null
    end = Math.min(end, total - 1)
  }
  if (end < start) return null
  return { start, end }
}

/** 给还没有插件设备标记的已认证浏览器补一个设备 id Cookie，用于合并两种授权方式。 */
function withDeviceCookie(headers, credential) {
  if (credential === undefined || credential.hasPluginCookie === true) return headers
  const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toUTCString()
  const cookie = `${DEVICE_ID_COOKIE}=${credential.id}; Path=/; Expires=${expires}; HttpOnly; SameSite=Lax`
  const current = headers['set-cookie']
  headers['set-cookie'] = current === undefined
    ? [cookie]
    : [...(Array.isArray(current) ? current : [current]), cookie]
  return headers
}

/** 撤销设备时清掉它的插件设备标记和旧 DSH 认证 Cookie，使重新登录后生成新的设备记录。 */
function clearDeviceCookie(headers, credential) {
  const cookies = []
  const expired = ['Max', 'Age=0'].join('-')
  if (credential !== undefined) {
    for (const name of credential.names ?? []) cookies.push(`${name}=; ${expired}; Path=/; HttpOnly; SameSite=Lax`)
  }
  cookies.push(`${DEVICE_ID_COOKIE}=; ${expired}; Path=/; HttpOnly; SameSite=Lax`)
  const current = headers['set-cookie']
  headers['set-cookie'] = current === undefined
    ? cookies
    : [...(Array.isArray(current) ? current : [current]), ...cookies]
  return headers
}

/**
 * 挂载网关。
 * @param ctx - Cordis 插件上下文。
 * @param config - 校验后的配置。
 */
export function apply(ctx, rawConfig, options = {}) {
  const config = resolveConfig(rawConfig)
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 128 })
  // 终点是本机回环到本机回环；DSH 启用 TLS 时通常用自签证书，网关不承担
  // 对外证书校验职责（对外由用户自己的反向代理负责），因此不拒绝自签。
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 128, rejectUnauthorized: false })

  /** 终点兜底值：webServer 服务尚未就绪时使用。 */
  const FALLBACK_ENDPOINT = { host: '127.0.0.1', port: 3080, protocol: 'http:', authority: '127.0.0.1:3080' }

  /**
   * 读取宿主 webServer 的实际监听信息。
   *
   * DSH 的 webserver 允许 `port: 0`（内核随机分配），也允许换端口、启用 TLS；
   * 这些都不该让网关跟着改配置，所以终点**不做配置项**，每次请求现取。
   * 插件挂载时 webServer 未必已就绪，因此每次请求都做懒查找。
   *
   * @returns `{host, port, protocol, authority}`，其中 authority 是 Host 头要用的
   * `host:port`；返回 undefined 表示本体还没 listen 完成。
   */
  function upstreamEndpoint(useFallback = true) {
    let server
    try {
      server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    } catch {
      server = undefined
    }
    if (server === undefined) return useFallback ? FALLBACK_ENDPOINT : undefined
    const host = server.host
    const port = server.port
    if (typeof host !== 'string' || typeof port !== 'number') return undefined
    const protocol = server.protocol === 'https:' ? 'https:' : 'http:'
    let authority = `${host}:${String(port)}`
    try {
      authority = new URL(server.getOrigin()).host
    } catch {
      // 带 zone id 的地址无法表达成 URL，退回裸拼接（Host 头仍可用）。
    }
    return { host, port, protocol, authority }
  }

  /**
   * 把「本设备自己来源」的 Origin / Referer 改写成终点权威。
   *
   * DSH 的浏览器信任栅栏会逐字比较 Origin 与 Host：
   *   isSameAuthorityOrigin(origin, host) 要求 origin.host === host.host
   * 网关把 Host 改写成终点 authority 后，浏览器发来的
   * `Origin: http://<局域网IP>:3081` 就对不上了，DSH 判定为跨站请求并返回 **403**。
   * 表现是页面能打开、但所有 POST/RPC 全部失败（插件激活失败、进不去主页）。
   *
   * 只改写与原始 Host 同源的 Origin：第三方来源一律保持原样，不伪造信任。
   *
   * @param headers - 已复制的请求头对象（就地修改）。
   * @param originalHost - 浏览器原始请求的 Host 值。
   * @param target - 本次请求的终点。
   */
  function rewriteSelfOrigin(headers, originalHost, target) {
    const isOurs = (value) => {
      try {
        const parsed = new URL(value)
        const ours = new URL(`http://${originalHost}`)
        return parsed.host === ours.host
      } catch {
        return false
      }
    }
    if (typeof headers.origin === 'string' && isOurs(headers.origin)) {
      headers.origin = `${target.protocol}//${target.authority}`
    }
    if (typeof headers.referer === 'string' && isOurs(headers.referer)) {
      try {
        const referer = new URL(headers.referer)
        referer.host = target.authority
        referer.protocol = target.protocol
        headers.referer = referer.href
      } catch {
        delete headers.referer
      }
    }
  }

  /**
   * 网关请求发往 DSH 时使用的稳定 Host authority。
   *
   * DSH 的 Token/Remote Cookie 把 Host authority 写进 Cookie 名和签名 payload；
   * 如果这里继续使用 DSH 本体的随机 loopback 端口，DSH 每次重启换端口都会让
   * 浏览器持有的认证 Cookie 全部失效。回环地址不要求固定端口，所以改用它。
   */
  function stableRequestAuthority(req) {
    const localPort = req.socket?.localPort
    const port = Number.isInteger(localPort) && localPort > 0
      ? localPort
      : config.listeners[0]?.port ?? 3081
    return `127.0.0.1:${String(port)}`
  }

  /** 改写请求头：Host 统一成稳定回环权威，丢弃浏览器自带的 X-Forwarded-*。 */
  function rewriteHeaders(req, target, dropDeviceCookies = false, hostAuthority = target.authority) {
    const originalHost = req.headers.host
    const headers = stripHopByHop(req.headers)
    // 统一 Host：DSH 按它做信任判定和 cookie 签发，必须使用跨重启稳定的 authority。
    headers.host = hostAuthority
    // 被撤销的设备不伪造凭据，只移除 DSH 认证 Cookie，让 DSH 回到自己的登录页。
    if (dropDeviceCookies) headers.cookie = withoutDeviceCookies(headers.cookie)
    // Origin 必须跟着 Host 一起改，否则信任栅栏会判成跨站（403）。
    if (originalHost) rewriteSelfOrigin(headers, originalHost, { protocol: target.protocol, authority: hostAuthority })
    delete headers['x-forwarded-for']
    delete headers['x-forwarded-host']
    delete headers['x-forwarded-proto']
    return headers
  }

  /** 终点还没 listen 时的统一应答，避免把浏览器晾在那儿。 */
  function respondUpstreamPending(res) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '1' })
    res.end('lan-gateway: DSH 本体尚未监听，请稍后重试')
  }

  /** 单个 HTTP 请求的处理：只转发，认证/登录完全交给 DSH 本体。 */
  function handleRequest(req, res) {
    if (isDownloadRequestUrl(req.url)) {
      void handleDownloadRequest(req, res)
      return
    }
    const target = upstreamEndpoint()
    if (target === undefined) {
      respondUpstreamPending(res)
      return
    }
    const hostAuthority = stableRequestAuthority(req)
    const credential = deviceCredential(req, `${target.protocol}//${hostAuthority}`)
    const revoked = credential !== undefined
      && (revokedDevices.has(credential.id) || credential.dshIds.some((id) => revokedDshIds.has(id)))
    const transport = target.protocol === 'https:' ? https : http
    const upstream = transport.request(
      {
        host: target.host,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: rewriteHeaders(req, target, revoked, hostAuthority),
        agent: target.protocol === 'https:' ? httpsAgent : httpAgent,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502
        const contentType = String(upstreamRes.headers['content-type'] ?? '')
        const authenticatedResponse = status === 200
          && (contentType.includes('text/html') || contentType.includes('application/json') || contentType.includes('text/event-stream'))
        if (credential !== undefined && !revoked && authenticatedResponse) {
          recordDevice(req, credential)
        }
        // 401/403 等认证响应一律原样透传：网关不读取、不生成、不注入、不改写
        // 任何 DSH token 或 Cookie；浏览器 Cookie 作为普通请求头透传，由 DSH 验证。
        // 登录与设备授权全部由 DSH 的远程连接功能完成。
        const responseHeaders = stripHopByHop(upstreamRes.headers)
        if (credential !== undefined && !revoked && authenticatedResponse) {
          withDeviceCookie(responseHeaders, credential)
        }
        if (revoked) clearDeviceCookie(responseHeaders, credential)
        if (shouldCompress(req, upstreamRes)) {
          // DSH 不压缩客户端 bundle（实测首页约 11.8MB 原样下发），
          // 经带宽受限的隧道必然传不完。这里补一层 gzip，约压到 1/4。
          delete responseHeaders['content-length']
          responseHeaders['content-encoding'] = 'gzip'
          responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, Accept-Encoding` : 'Accept-Encoding'
          res.writeHead(status, upstreamRes.statusMessage, responseHeaders)
          const gzip = zlib.createGzip({ level: 6 })
          gzip.on('error', () => {
            upstreamRes.destroy()
            if (!res.destroyed) res.destroy()
          })
          // 客户端提前断开时别继续压缩，省 CPU。
          res.on('close', () => {
            if (!res.writableFinished) gzip.destroy()
          })
          upstreamRes.pipe(gzip).pipe(res)
          return
        }
        res.writeHead(status, upstreamRes.statusMessage, responseHeaders)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      }
      res.end(`lan-gateway: 上游 ${target.authority} 不可用（${error.code ?? error.message}）`)
    })
    // 客户端提前断开时取消上游请求，避免连接泄漏。
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy()
    })
    req.pipe(upstream)
  }

  // WebSocket / SSE 升级：DSH 远程流走 upgrade，必须原样透传头部与首包。
  // 注意：升级请求绝不能剥 hop-by-hop 头——Upgrade 与 Connection 正是升级语义本身。
  function handleUpgrade(req, socket, head) {
    const endpoint = upstreamEndpoint()
    if (endpoint === undefined) {
      socket.destroy()
      return
    }
    const hostAuthority = stableRequestAuthority(req)
    const credential = deviceCredential(req, `${endpoint.protocol}//${hostAuthority}`)
    const revoked = credential !== undefined
      && (revokedDevices.has(credential.id) || credential.dshIds.some((id) => revokedDshIds.has(id)))
    if (credential !== undefined && !revoked) recordDevice(req, credential)
    const originalHost = req.headers.host
    const headers = { ...req.headers }
    headers.host = hostAuthority
    if (revoked) headers.cookie = withoutDeviceCookies(headers.cookie)
    // 升级握手同样过信任栅栏，Origin 必须同步改写。
    if (originalHost) rewriteSelfOrigin(headers, originalHost, { protocol: endpoint.protocol, authority: hostAuthority })
    delete headers['x-forwarded-for']
    delete headers['x-forwarded-host']
    delete headers['x-forwarded-proto']
    const secure = endpoint.protocol === 'https:'
    const peer = secure
      ? tls.connect({
        host: endpoint.host,
        port: endpoint.port,
        servername: net.isIP(endpoint.host) === 0 ? endpoint.host : undefined,
        rejectUnauthorized: false,
      })
      : net.connect(endpoint.port, endpoint.host)
    peer.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [key, value] of Object.entries(headers)) {
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`)
        } else if (value !== undefined) {
          lines.push(`${key}: ${value}`)
        }
      }
      peer.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) peer.write(head)
      socket.pipe(peer).pipe(socket)
    })
    peer.on('error', () => socket.destroy())
    socket.on('error', () => peer.destroy())
    socket.setNoDelay(true)
  }

  // Cordis 的 logger 是按名字取的服务：ctx.logger('name') 返回带 info/warn/error 的 logger。
  const logger = ctx.logger?.('lan-gateway')

  /** 每个配置入口保留一个生命周期对象；失败入口也留在表里，供重试和手动重绑。 */
  const entries = new Map()
  const lastListenErrors = new Map()
  let currentRebindNonce = Number(readVolatileValue(config.rebindNonce) ?? 0)
  let disposed = false
  let pending = Promise.resolve()

  // ---------------------------------------------------------------------------
  // 设备授权记录 / 撤销名单
  //
  // DSH 的 Remote 认证没有按设备区分的列表或撤销 API，所以插件在网关层做一层
  // 旁路记录：
  // - 从 DSH 认证 Cookie（dsh-auth-* / dsh-remote-*）生成不可逆指纹；
  // - 访问成功即记录来源 IP、UA、首次/最近访问时间；
  // - 撤销只把指纹加入拦截名单，并要求重新走 DSH 登录/配对；不伪造 DSH 凭据。
  // ---------------------------------------------------------------------------
  const deviceStatePath = profileStatePath('lan-gateway-devices.json')
  // v2: 设备记录绑定稳定 Host。旧版本的记录来自 DSH 动态回环端口，升级后
  // 第一次启动时不再恢复这些旧行（撤销名单仍保留），避免用户继续看到重复设备。
  const DEVICE_STATE_VERSION = 2
  const devices = new Map()
  const revokedDevices = new Set()
  const revokedDshIds = new Set()
  const deviceAliases = new Map()
  const deviceSockets = new Map()
  let deviceGroups = []
  let deviceSaveTimer
  let deviceStateLoaded = false

  function deviceIp(req) {
    const value = String(req.socket?.remoteAddress ?? '')
    return value.startsWith('::ffff:') ? value.slice(7) : value
  }

  function deviceRow(row) {
    return {
      id: row.id,
      name: row.name ?? '',
      ip: row.ip,
      userAgent: row.userAgent,
      methods: Array.isArray(row.methods) ? row.methods : [],
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      revoked: revokedDevices.has(row.id)
        || (Array.isArray(row.dshIds) && row.dshIds.some((id) => revokedDshIds.has(id))),
    }
  }

  async function loadDeviceState() {
    try {
      const raw = await readFile(deviceStatePath, 'utf8')
      const parsed = JSON.parse(raw)
      const currentVersion = parsed?.version === DEVICE_STATE_VERSION
      if (currentVersion && Array.isArray(parsed?.devices)) {
        for (const item of parsed.devices) {
          if (typeof item?.id !== 'string' || !/^[0-9a-f]{16}$/u.test(item.id)) continue
          devices.set(item.id, {
            id: item.id,
            name: typeof item.name === 'string' ? item.name.slice(0, 64) : '',
            ip: typeof item.ip === 'string' ? item.ip : '',
            userAgent: typeof item.userAgent === 'string' ? item.userAgent : '',
            methods: Array.isArray(item.methods) ? item.methods.filter((method) => method === 'token' || method === 'remote') : [],
            dshIds: Array.isArray(item.dshIds) ? item.dshIds.filter((value) => typeof value === 'string') : [],
            firstSeen: Number.isFinite(item.firstSeen) ? item.firstSeen : Date.now(),
            lastSeen: Number.isFinite(item.lastSeen) ? item.lastSeen : Date.now(),
          })
        }
      }
      if (Array.isArray(parsed?.revoked)) {
        for (const id of parsed.revoked) if (typeof id === 'string') revokedDevices.add(id)
      }
      if (Array.isArray(parsed?.revokedDshIds)) {
        for (const id of parsed.revokedDshIds) if (typeof id === 'string') revokedDshIds.add(id)
      }
      if (currentVersion && Array.isArray(parsed?.aliases)) {
        for (const pair of parsed.aliases) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
            deviceAliases.set(pair[0], pair[1])
          }
        }
      }
      if (currentVersion && Array.isArray(parsed?.groups)) {
        deviceGroups = parsed.groups
          .filter((group) => group !== null && typeof group === 'object'
            && typeof group.id === 'string'
            && Array.isArray(group.deviceIds))
          .map((group) => ({
            id: group.id,
            name: typeof group.name === 'string' ? group.name.slice(0, 64) : '',
            deviceIds: [...new Set(group.deviceIds.filter((id) => typeof id === 'string'))],
            createdAt: Number.isFinite(group.createdAt) ? group.createdAt : Date.now(),
          }))
      }
    } catch {
      // 首次启动没有状态文件，或状态文件损坏：从空列表开始，不影响网关转发。
    } finally {
      deviceStateLoaded = true
    }
  }

  async function saveDeviceState() {
    // 状态还没读完时不要写盘，避免启动早期用空数据覆盖已有的设备/分组记录。
    if (!deviceStateLoaded) return
    if (deviceSaveTimer !== undefined) {
      clearTimeout(deviceSaveTimer)
      deviceSaveTimer = undefined
    }
    try {
      await mkdir(path.dirname(deviceStatePath), { recursive: true })
      await writeFile(deviceStatePath, JSON.stringify({
        version: DEVICE_STATE_VERSION,
        devices: [...devices.values()],
        groups: deviceGroups,
        revoked: [...revokedDevices],
        revokedDshIds: [...revokedDshIds],
        aliases: [...deviceAliases.entries()],
      }, null, 2), 'utf8')
    } catch (error) {
      logger?.warn?.(`设备授权记录写入失败：${error.code ?? error.message}`)
    }
  }

  function scheduleDeviceSave() {
    if (deviceSaveTimer !== undefined) return
    deviceSaveTimer = setTimeout(() => {
      deviceSaveTimer = undefined
      void saveDeviceState()
    }, 500)
    deviceSaveTimer.unref?.()
  }

  function trackDeviceSocket(id, socket) {
    if (socket === undefined || socket === null) return
    let sockets = deviceSockets.get(id)
    if (sockets === undefined) {
      sockets = new Set()
      deviceSockets.set(id, sockets)
    }
    if (sockets.has(socket)) return
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
      if (sockets.size === 0) deviceSockets.delete(id)
    })
  }

  function resolveDeviceId(id) {
    let current = id
    for (let depth = 0; depth < 8; depth++) {
      const next = deviceAliases.get(current)
      if (next === undefined || next === current) return current
      current = next
    }
    return current
  }

  function recordDevice(req, credential) {
    if (credential === undefined) return
    const now = Date.now()
    const targetId = resolveDeviceId(credential.id)
    let row = devices.get(targetId)
    // 同一浏览器先走 Token、后走 Remote 时，插件 Cookie 会生成新的设备 id；
    // 通过 DSH Cookie 指纹找到旧记录并合并，避免同一设备出现两行。
    for (const [oldId, candidate] of [...devices]) {
      if (oldId === targetId) continue
      if (!Array.isArray(candidate.dshIds) || !candidate.dshIds.some((id) => credential.dshIds.includes(id))) continue
      if (row === undefined) {
        devices.delete(oldId)
        if (revokedDevices.has(oldId)) {
          revokedDevices.delete(oldId)
          revokedDevices.add(targetId)
        }
        row = candidate
        row.id = targetId
        devices.set(targetId, row)
        replaceGroupDevice(oldId, targetId)
      } else {
        row.name = row.name || candidate.name || ''
        row.methods = [...new Set([...(Array.isArray(row.methods) ? row.methods : []), ...(Array.isArray(candidate.methods) ? candidate.methods : [])])]
        row.dshIds = [...new Set([...(Array.isArray(row.dshIds) ? row.dshIds : []), ...(Array.isArray(candidate.dshIds) ? candidate.dshIds : [])])]
        row.firstSeen = Math.min(row.firstSeen, candidate.firstSeen)
        row.lastSeen = Math.max(row.lastSeen, candidate.lastSeen)
        if (revokedDevices.has(oldId)) {
          revokedDevices.delete(oldId)
          revokedDevices.add(targetId)
        }
        devices.delete(oldId)
        replaceGroupDevice(oldId, targetId)
      }
      deviceAliases.set(oldId, targetId)
    }
    if (row === undefined) {
      row = {
        id: targetId,
        name: '',
        ip: deviceIp(req),
        userAgent: String(req.headers['user-agent'] ?? '').slice(0, 180),
        methods: [],
        dshIds: [],
        firstSeen: now,
        lastSeen: now,
      }
      devices.set(targetId, row)
    }
    row.methods = [...new Set([...(Array.isArray(row.methods) ? row.methods : []), ...(credential.methods ?? [])])]
    row.dshIds = [...new Set([...(Array.isArray(row.dshIds) ? row.dshIds : []), ...(credential.dshIds ?? [])])]
    row.lastSeen = now
    if (row.ip === '') row.ip = deviceIp(req)
    trackDeviceSocket(targetId, req.socket)
    scheduleDeviceSave()
  }

  function replaceGroupDevice(oldId, targetId) {
    for (const group of deviceGroups) {
      if (!group.deviceIds.includes(oldId)) continue
      group.deviceIds = [...new Set(group.deviceIds.map((id) => id === oldId ? targetId : id))]
    }
  }

  function removeDeviceFromGroups(id) {
    for (const group of deviceGroups) {
      group.deviceIds = group.deviceIds.filter((deviceId) => deviceId !== id)
    }
    deviceGroups = deviceGroups.filter((group) => group.deviceIds.length > 0)
  }

  function createDeviceGroup(ids, name) {
    const unique = [...new Set(ids.map(resolveDeviceId))].filter((id) => devices.has(id))
    if (unique.length < 2) return false
    for (const group of deviceGroups) {
      group.deviceIds = group.deviceIds.filter((id) => !unique.includes(id))
    }
    deviceGroups = deviceGroups.filter((group) => group.deviceIds.length > 0)
    const label = String(name ?? '').trim()
    deviceGroups.push({
      id: `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: (label || `设备组 ${Date.now().toString(36).slice(-4)}`).slice(0, 64),
      deviceIds: unique,
      createdAt: Date.now(),
    })
    scheduleDeviceSave()
    return true
  }

  function renameGroup(id, name) {
    const group = deviceGroups.find((item) => item.id === id)
    if (group === undefined) return false
    group.name = String(name ?? '').trim().slice(0, 64)
    scheduleDeviceSave()
    return true
  }

  function removeDeviceFromGroup(groupId, deviceId) {
    const group = deviceGroups.find((item) => item.id === groupId)
    if (group === undefined) return false
    const targetId = resolveDeviceId(deviceId)
    const nextIds = group.deviceIds.filter((id) => id !== targetId && id !== deviceId)
    if (nextIds.length === group.deviceIds.length) return false
    group.deviceIds = nextIds
    if (group.deviceIds.length === 0) deviceGroups = deviceGroups.filter((item) => item.id !== groupId)
    scheduleDeviceSave()
    return true
  }

  /**
   * 把一个设备加入已有设备组。
   *
   * 与合并不同：这里不新建组，也不删除任何设备记录；同一设备只会属于一个组，
   * 所以先把它从其他组里摘掉，再加入目标组。
   */
  function addDeviceToGroup(groupId, deviceId) {
    const group = deviceGroups.find((item) => item.id === groupId)
    if (group === undefined) return false
    const targetId = resolveDeviceId(deviceId)
    if (!devices.has(targetId)) return false
    if (group.deviceIds.includes(targetId)) return true
    for (const other of deviceGroups) {
      if (other.id === group.id) continue
      other.deviceIds = other.deviceIds.filter((id) => id !== targetId)
    }
    deviceGroups = deviceGroups.filter((item) => item.deviceIds.length > 0 || item.id === group.id)
    group.deviceIds = [...group.deviceIds, targetId]
    scheduleDeviceSave()
    return true
  }

  function deleteGroup(id) {
    const group = deviceGroups.find((item) => item.id === id)
    if (group === undefined) return false
    for (const deviceId of [...group.deviceIds]) revokeDevice(deviceId)
    deviceGroups = deviceGroups.filter((item) => item.id !== id)
    scheduleDeviceSave()
    return true
  }

  function revokeDevice(id) {
    const targetId = resolveDeviceId(id)
    const row = devices.get(targetId)
    if (row === undefined) return false
    revokedDevices.add(targetId)
    for (const dshId of row.dshIds ?? []) revokedDshIds.add(dshId)
    for (const socket of deviceSockets.get(targetId) ?? []) socket.destroy()
    deviceSockets.delete(targetId)
    removeDeviceFromGroups(targetId)
    devices.delete(targetId)
    scheduleDeviceSave()
    return true
  }

  function renameDevice(id, name) {
    const row = devices.get(resolveDeviceId(id))
    if (row === undefined) return false
    row.name = String(name ?? '').trim().slice(0, 64)
    scheduleDeviceSave()
    return true
  }

  function deviceStatePayload() {
    return {
      ok: true,
      devices: [...devices.values()]
        .sort((left, right) => right.lastSeen - left.lastSeen)
        .map(deviceRow),
      groups: deviceGroups.map((group) => ({
        id: group.id,
        name: group.name,
        createdAt: group.createdAt,
        deviceIds: group.deviceIds,
        devices: group.deviceIds
          .map((id) => devices.get(resolveDeviceId(id)) ?? devices.get(id))
          .filter(Boolean)
          .map(deviceRow),
      })).filter((group) => group.devices.length > 0),
    }
  }

  // ---------------------------------------------------------------------------
  // 局域网下载：给同一局域网设备提供一个不依赖 DSH 登录的 HTTP 文件下载入口。
  //
  // 状态与 DSH 设备状态分文件保存；共享目录由设置页指定，AI 工具也可以发布
  // 文件并开启/关闭。此入口的路径在网关最前面匹配，不转发给 DSH 本体。
  // ---------------------------------------------------------------------------
  const downloadStatePath = profileStatePath('lan-gateway-download.json')
  const downloadState = { enabled: false, directory: '' }
  let downloadStateLoaded = false
  let downloadSaveTimer

  async function loadDownloadState() {
    try {
      const raw = await readFile(downloadStatePath, 'utf8')
      const parsed = JSON.parse(raw)
      downloadState.enabled = parsed?.enabled === true
      downloadState.directory = typeof parsed?.directory === 'string' ? parsed.directory : ''
    } catch {
      // 首次启动没有状态文件，或状态文件损坏：保持默认的关闭状态。
    } finally {
      downloadStateLoaded = true
    }
  }

  async function saveDownloadState() {
    if (!downloadStateLoaded) return
    if (downloadSaveTimer !== undefined) {
      clearTimeout(downloadSaveTimer)
      downloadSaveTimer = undefined
    }
    try {
      await mkdir(path.dirname(downloadStatePath), { recursive: true })
      await writeFile(downloadStatePath, JSON.stringify({
        version: 1,
        enabled: downloadState.enabled,
        directory: downloadState.directory,
      }, null, 2), 'utf8')
    } catch (error) {
      logger?.warn?.(`局域网下载状态写入失败：${error.code ?? error.message}`)
    }
  }

  function scheduleDownloadSave() {
    if (downloadSaveTimer !== undefined) return
    downloadSaveTimer = setTimeout(() => {
      downloadSaveTimer = undefined
      void saveDownloadState()
    }, 300)
    downloadSaveTimer.unref?.()
  }

  async function setDownloadDirectory(input) {
    const text = String(input ?? '').trim()
    if (text === '') {
      downloadState.directory = ''
      downloadState.enabled = false
      scheduleDownloadSave()
      return
    }
    if (!path.isAbsolute(text)) throw new Error('共享目录必须是绝对路径')
    const resolved = path.resolve(text)
    if (resolved === path.parse(resolved).root) throw new Error('不能把磁盘根目录设为共享目录')
    await mkdir(resolved, { recursive: true })
    const info = await stat(resolved)
    if (!info.isDirectory()) throw new Error('共享目录不是文件夹')
    downloadState.directory = resolved
    scheduleDownloadSave()
  }

  function downloadBaseUrls() {
    const urls = []
    for (const entry of entries.values()) {
      if (entry.listening === true) urls.push(...listenerUrls(entry.host, entry.port))
    }
    return [...new Set(urls)]
  }

  function downloadLinkFor(base, name) {
    return `${base}/lan-download/${encodeURIComponent(name)}`
  }

  async function listDownloadFiles() {
    if (downloadState.directory === '') return { files: [], error: '' }
    try {
      const directoryEntries = await readdir(downloadState.directory, { withFileTypes: true })
      const files = []
      for (const entry of directoryEntries) {
        if (!entry.isFile()) continue
        try {
          const info = await stat(path.join(downloadState.directory, entry.name))
          if (info.isFile()) files.push({ name: entry.name, size: info.size, modified: info.mtimeMs })
        } catch {
          // 单个文件在列目录后消失，不影响其他文件。
        }
      }
      files.sort((left, right) => left.name.localeCompare(right.name))
      return { files, error: '' }
    } catch (error) {
      return { files: [], error: `读取共享目录失败：${error.code ?? error.message}` }
    }
  }

  function downloadStatusPayload() {
    return {
      ok: true,
      enabled: downloadState.enabled,
      directory: downloadState.directory,
      urls: downloadBaseUrls(),
    }
  }

  async function downloadStatePayload() {
    const list = await listDownloadFiles()
    const urls = downloadBaseUrls()
    return {
      ...downloadStatusPayload(),
      files: list.files.map((file) => ({
        ...file,
        links: urls.map((base) => downloadLinkFor(base, file.name)),
      })),
      ...(list.error === '' ? {} : { error: list.error }),
    }
  }

  function downloadLinksOf(value) {
    const files = Array.isArray(value?.files) ? value.files : []
    return [...new Set(files.flatMap((file) => Array.isArray(file?.links) ? file.links : []))]
  }

  async function publishDownloadFiles(paths) {
    if (downloadState.directory === '') {
      throw new Error('请先在“设置 → 局域网网关 → 局域网下载”设置共享目录')
    }
    const candidates = Array.isArray(paths) ? paths : []
    if (candidates.length === 0) throw new Error('请传入要分享的文件路径')
    await mkdir(downloadState.directory, { recursive: true })
    const names = []
    for (const input of candidates) {
      if (typeof input !== 'string' || input.trim() === '') throw new Error('文件路径不能为空')
      const source = path.resolve(input.trim())
      const info = await stat(source)
      if (!info.isFile()) throw new Error(`不是文件：${source}`)
      const name = path.basename(source)
      const destination = path.join(downloadState.directory, name)
      const same = path.resolve(destination) === source
        || (process.platform === 'win32' && path.resolve(destination).toLowerCase() === source.toLowerCase())
      if (!same) await copyFile(source, destination)
      names.push(name)
    }
    downloadState.enabled = true
    scheduleDownloadSave()
    return [...new Set(names)]
  }

  function downloadErrorMessage(error) {
    return error?.code ? `${error.code}：${error.message}` : String(error?.message ?? error)
  }

  /** 网关自己的下载入口：只读共享目录里的普通文件，支持 HEAD 与单段 Range。 */
  async function handleDownloadRequest(req, res) {
    const method = req.method ?? ''
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
      res.end('method not allowed')
      return
    }
    try {
      if (!downloadState.enabled) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('lan-gateway: 局域网下载未开启')
        return
      }
      const rawUrl = String(req.url ?? '')
      const query = rawUrl.indexOf('?')
      const pathname = query === -1 ? rawUrl : rawUrl.slice(0, query)
      if (!pathname.startsWith('/lan-download/')) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      let name
      try {
        name = decodeURIComponent(pathname.slice('/lan-download/'.length))
      } catch {
        name = ''
      }
      if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')
        || /[\u0000-\u001f\u007f]/u.test(name) || name !== path.basename(name)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      if (downloadState.directory === '') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      let directory
      let file
      let info
      try {
        directory = await realpath(downloadState.directory)
        file = await realpath(path.join(directory, name))
        const relative = path.relative(directory, file)
        if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('outside directory')
        info = await stat(file)
        if (!info.isFile()) throw new Error('not a file')
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      const total = info.size
      const rangeHeader = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range
      const range = rangeHeader === undefined ? undefined : parseDownloadRange(rangeHeader, total)
      if (rangeHeader !== undefined && range === null) {
        res.writeHead(416, {
          'content-type': 'text/plain; charset=utf-8',
          'content-range': `bytes */${total}`,
        })
        res.end('range not satisfiable')
        return
      }
      const start = range === undefined ? 0 : range.start
      const end = range === undefined ? Math.max(0, total - 1) : range.end
      const length = total === 0 ? 0 : end - start + 1
      const fallbackName = name.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_')
      const encodedName = encodeURIComponent(name).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(length),
        'content-disposition': `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }
      if (range !== undefined) headers['content-range'] = `bytes ${start}-${end}/${total}`
      res.writeHead(range === undefined ? 200 : 206, headers)
      if (method === 'HEAD' || total === 0) {
        res.end()
        return
      }
      const stream = createReadStream(file, { start, end })
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.destroy()
      })
      res.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`lan-gateway: 下载失败（${downloadErrorMessage(error)}）`)
    }
  }

  function isDownloadRequestUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false
    const query = rawUrl.indexOf('?')
    const pathname = query === -1 ? rawUrl : rawUrl.slice(0, query)
    return pathname === '/lan-download' || pathname.startsWith('/lan-download/')
  }

  function registerDeviceRoutes(webCtx) {
    webCtx.effect(() => {
      const disposeGet = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/devices',
        auth: 'required',
        handler(request, response) {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          sendJson(response, 200, deviceStatePayload())
        },
      })
      const disposeRevoke = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/devices/revoke',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const id = typeof body?.id === 'string' ? body.id : ''
            if (id === '' || !revokeDevice(id)) {
              sendJson(response, 404, { ok: false, error: 'device not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeRename = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/devices/rename',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const id = typeof body?.id === 'string' ? body.id : ''
            if (id === '' || !renameDevice(id, body?.name)) {
              sendJson(response, 404, { ok: false, error: 'device not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeMerge = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/devices/merge',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const ids = Array.isArray(body?.ids)
              ? body.ids.filter((id) => typeof id === 'string')
              : []
            if (ids.length < 2 || !createDeviceGroup(ids, body?.name)) {
              sendJson(response, 400, { ok: false, error: 'at least two devices are required' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeGroupRename = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/groups/rename',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const id = typeof body?.id === 'string' ? body.id : ''
            if (id === '' || !renameGroup(id, body?.name)) {
              sendJson(response, 404, { ok: false, error: 'group not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeGroupDelete = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/groups/delete',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const id = typeof body?.id === 'string' ? body.id : ''
            if (id === '' || !deleteGroup(id)) {
              sendJson(response, 404, { ok: false, error: 'group not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeGroupRemove = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/groups/remove',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const groupId = typeof body?.groupId === 'string' ? body.groupId : ''
            const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : ''
            if (groupId === '' || deviceId === '' || !removeDeviceFromGroup(groupId, deviceId)) {
              sendJson(response, 404, { ok: false, error: 'group membership not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      const disposeGroupAdd = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/groups/add',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            const groupId = typeof body?.groupId === 'string' ? body.groupId : ''
            const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : ''
            if (groupId === '' || deviceId === '' || !addDeviceToGroup(groupId, deviceId)) {
              sendJson(response, 404, { ok: false, error: 'group or device not found' })
              return
            }
            sendJson(response, 200, deviceStatePayload())
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid body' })
          }
        },
      })
      return () => {
        disposeGet()
        disposeRevoke()
        disposeRename()
        disposeMerge()
        disposeGroupRename()
        disposeGroupDelete()
        disposeGroupRemove()
        disposeGroupAdd()
      }
    }, 'lan-gateway: device management routes')
  }

  function registerDownloadRoutes(webCtx) {
    webCtx.effect(() => {
      const disposeGet = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/download',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          sendJson(response, 200, downloadStatusPayload())
        },
      })
      const disposeConfig = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/download/config',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            if (typeof body?.directory !== 'string') {
              sendJson(response, 400, { ok: false, error: 'invalid body' })
              return
            }
            await setDownloadDirectory(body.directory)
            await saveDownloadState()
            sendJson(response, 200, downloadStatusPayload())
          } catch (error) {
            sendJson(response, 400, { ok: false, error: downloadErrorMessage(error) })
          }
        },
      })
      const disposeToggle = webCtx.webServer.register({
        kind: 'exact',
        path: '/lan-gateway/download/toggle',
        auth: 'required',
        async handler(request, response) {
          if (request.method !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' })
            return
          }
          try {
            const body = await readJsonBody(request)
            if (typeof body?.enabled !== 'boolean') {
              sendJson(response, 400, { ok: false, error: 'invalid body' })
              return
            }
            if (body.enabled && downloadState.directory === '') {
              sendJson(response, 400, { ok: false, error: '请先设置共享目录' })
              return
            }
            downloadState.enabled = body.enabled
            await saveDownloadState()
            sendJson(response, 200, downloadStatusPayload())
          } catch (error) {
            sendJson(response, 400, { ok: false, error: downloadErrorMessage(error) })
          }
        },
      })
      return () => {
        disposeGet()
        disposeConfig()
        disposeToggle()
      }
    }, 'lan-gateway: download routes')
  }

  function downloadToolText(value) {
    if (!value || value.ok !== true) return `局域网下载失败：${value?.error ?? '未知错误'}`
    const lines = [`局域网下载：${value.enabled ? '已开启' : '未开启'}`]
    lines.push(`共享目录：${value.directory === '' ? '（未设置）' : value.directory}`)
    if (value.message) lines.push(value.message)
    if (value.error) lines.push(`错误：${value.error}`)
    if (Array.isArray(value.files) && value.files.length > 0) {
      lines.push('可下载文件：')
      for (const file of value.files) {
        lines.push(`- ${file.name}（${file.size} 字节）`)
        for (const link of file.links ?? []) lines.push(`  ${link}`)
      }
      lines.push('请把上面每个文件的全部下载链接原样发给用户。')
    } else {
      lines.push('共享目录里没有文件。')
    }
    return lines.join('\n')
  }

  function registerDownloadTool() {
    const toolsService = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
    if (typeof toolsService?.register !== 'function') return
    try {
      ctx.effect(() => toolsService.register({
        name: 'lan_download',
        description: '通过 dsh-lan-gateway 向同一局域网内的其他设备提供文件下载。action=status 查看共享目录、开关和下载链接；action=publish 用 path 或 paths 传入一个或多个本机文件，插件会把文件复制到共享目录并开启下载，返回所有监听 IP 的链接；action=stop 关闭下载。共享目录由用户在「设置 → 局域网网关 → 局域网下载」指定。返回的链接要原样、完整地发给用户；这不是发送到手机，也不通过 QQ 发送。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['status', 'publish', 'stop'], description: 'status 查看状态；publish 分享文件并开启下载；stop 关闭下载。' },
            path: { type: 'string', description: '单个要分享的文件本机绝对路径（只用于 publish）。' },
            paths: { type: 'array', items: { type: 'string' }, description: '多个要分享的文件本机绝对路径（只用于 publish）。' },
          },
          required: ['action'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean' },
              action: { type: 'string' },
              enabled: { type: 'boolean' },
              directory: { type: 'string' },
              urls: { type: 'array', items: { type: 'string' } },
              links: { type: 'array', items: { type: 'string' } },
              files: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    name: { type: 'string' },
                    size: { type: 'number' },
                    modified: { type: 'number' },
                    links: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
              message: { type: 'string' },
              error: { type: 'string' },
            },
            required: ['ok', 'action'],
          },
          render(_args, value) {
            return [{ type: 'text', text: downloadToolText(value) }]
          },
        },
        async execute(args) {
          const action = String(args?.action ?? '')
          try {
            if (action === 'status') {
              const value = await downloadStatePayload()
              return { ...value, action, links: downloadLinksOf(value) }
            }
            if (action === 'stop') {
              downloadState.enabled = false
              await saveDownloadState()
              const value = await downloadStatePayload()
              return { ...value, action, links: downloadLinksOf(value), message: '已关闭局域网下载。' }
            }
            if (action === 'publish') {
              const paths = []
              if (typeof args?.path === 'string' && args.path.trim() !== '') paths.push(args.path)
              if (Array.isArray(args?.paths)) paths.push(...args.paths)
              const names = await publishDownloadFiles(paths)
              const value = await downloadStatePayload()
              return { ...value, action, links: downloadLinksOf(value), message: `已发布 ${names.length} 个文件并开启局域网下载：${names.join('、')}` }
            }
            return { ok: false, action: action || 'unknown', error: '未知 action，应为 status、publish 或 stop' }
          } catch (error) {
            return { ok: false, action: action || 'unknown', error: downloadErrorMessage(error) }
          }
        },
      }), 'lan-gateway: lan download tool')
    } catch (error) {
      logger?.warn?.(`lan_download 工具注册失败：${error.code ?? error.message}`)
    }
  }

  void loadDeviceState()
  void loadDownloadState()
  registerDownloadTool()
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        registerDeviceRoutes(webCtx)
      } catch (error) {
        logger?.warn?.(`设备管理路由注册失败：${error.code ?? error.message}`)
      }
      try {
        registerDownloadRoutes(webCtx)
      } catch (error) {
        logger?.warn?.(`局域网下载路由注册失败：${error.code ?? error.message}`)
      }
    })
  }

  const createServer = options.createServer ?? ((handler) => http.createServer(handler))
  const retryDelay = options.retryDelay ?? ((attempt) => Math.min(30_000, 1_000 * (2 ** Math.max(0, attempt - 1))))
  const retryableError = (error) => error?.code === 'EADDRNOTAVAIL' || error?.code === 'EAI_AGAIN'

  function entryKey(host, port) {
    return JSON.stringify([host, port])
  }

  /**
   * 计算一个监听入口可供其他设备打开的 URL。
   *
   * 通配地址无法直接给浏览器使用，所以枚举本机非回环 IPv4 地址；
   * 具体地址则直接使用。网关本身只提供 HTTP。
   */
  function listenerUrls(host, port) {
    const urls = []
    const push = (value) => {
      const address = value.includes(':') && !value.startsWith('[') ? `[${value}]` : value
      urls.push(`http://${address}:${port}`)
    }
    if (host === '0.0.0.0' || host === '::') {
      for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses ?? []) {
          if (address.family === 'IPv4' && address.internal !== true) push(address.address)
        }
      }
      if (urls.length === 0) push('127.0.0.1')
    } else {
      push(host)
    }
    return [...new Set(urls)]
  }

  function clearRetry(entry) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  function closeEntry(entry) {
    clearRetry(entry)
    entry.generation++
    const server = entry.server
    entry.server = undefined
    entry.listening = false
    for (const socket of entry.sockets) socket.destroy()
    entry.sockets.clear()
    if (server === undefined) return Promise.resolve()
    server.closeAllConnections?.()
    if (!entry.wasListening) {
      try { server.close() } catch { /* server.listen 失败后可能不是 running */ }
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      try { server.close(() => resolve()) } catch { resolve() }
    })
  }

  /** DSH 本体未 ready 时的 fallback 不能用于冲突判断。 */
  function upstreamConflict(host, port) {
    // 必须用"真实终点"：本体还没就绪时 upstreamEndpoint() 会返回兜底值，
    // 拿兜底值判冲突会把用户配置的 3080 入口误判成重复而永久跳过。
    const endpoint = upstreamEndpoint(false)
    if (endpoint === undefined || endpoint.port !== port) return undefined
    const wildcard = (value) => value === '0.0.0.0' || value === '::'
    if (endpoint.host === host || wildcard(host) || wildcard(endpoint.host)) return endpoint
    return undefined
  }

  /** 把每个入口的真实绑定结果回写给配置树，供设置页显示。 */
  function publishBindStates() {
    const box = rawConfig?.bindStates
    if (box === null || typeof box !== 'object') return
    const write = box[Symbol.for('cosmokit.volatile.write')]
    if (typeof write !== 'function') return
    const rows = []
    for (const entry of entries.values()) {
      rows.push({
        host: entry.host,
        port: entry.port,
        bound: entry.listening === true,
        // pending = 还在后台重试；error 说明重试也不会自己好
        reason: entry.listening === true ? 'bound' : entry.server === undefined && entry.timer !== undefined ? 'retrying' : 'failed',
        // 供设置页「远程连接」列出其他设备可访问的 URL（通配地址会展开为本机网卡地址）
        urls: listenerUrls(entry.host, entry.port),
      })
    }
    try {
      write(rows)
    } catch {
      // 配置树不可写时只影响显示，不影响实际监听。
    }
  }

  function reportListenFailure(key, signature, level, message) {
    if (lastListenErrors.get(key) === signature) return
    lastListenErrors.set(key, signature)
    logger?.[level]?.(message)
  }

  function scheduleRetry(entry) {
    if (disposed || entry.timer !== undefined || entry.listening || entry.server !== undefined) return
    const generation = entry.generation
    entry.attempt += 1
    // 退避计算必须是"纯"的：retryDelay 抛错或返回非法值时不能让异常逃出
    // error 事件调用栈，否则该入口会卡在既没监听、也没定时器的状态。
    let delay
    try {
      delay = Number(retryDelay(entry.attempt))
    } catch {
      delay = 30_000
    }
    if (!Number.isFinite(delay) || delay < 0) delay = 30_000
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (disposed || entries.get(entry.key) !== entry || entry.generation !== generation) return
      pending = pending.then(() => attemptBind(entry)).catch((error) => logger?.error?.(error))
    }, delay)
    entry.timer.unref?.()
  }

  /**
   * 为一条监听入口发起一次绑定尝试。
   *
   * 失败分三类：
   * - 地址暂时不可用（`EADDRNOTAVAIL` / `EAI_AGAIN`）：网卡/VPN 还没上线，
   *   安排退避重试，入口保留在表里；
   * - 端口被占（`EADDRINUSE`）或权限/参数错误：重试无意义，只记一次日志，
   *   入口保留但不再自动重试，等改配置或手动重建；
   * - 本次尝试已经过期（入口被删除、被替换、插件已卸载）：静默收尾。
   *
   * 无论走哪条路径，`entry.server` 都会被清空、Promise 都会 resolve，
   * `reconcile()` 的串行队列不会被一次失败的绑定卡死。
   */
  function attemptBind(entry) {
    if (disposed || entries.get(entry.key) !== entry || entry.listening || entry.server !== undefined) return Promise.resolve()
    const conflict = upstreamConflict(entry.host, entry.port)
    if (conflict !== undefined) {
      reportListenFailure(entry.key, `conflict:${conflict.authority}`, 'warn', `监听入口 ${entry.host}:${entry.port} 与 DSH 本体地址重复（本体本次为 ${conflict.authority}），该入口已跳过，请换一个端口`)
      return Promise.resolve()
    }
    let server
    try {
      server = createServer(handleRequest)
    } catch (error) {
      reportListenFailure(entry.key, error.code ?? error.message, 'error', `监听 ${entry.host}:${entry.port} 失败：${error.code ?? error.message}（其余地址不受影响）`)
      return Promise.resolve()
    }

    entry.server = server
    entry.wasListening = false
    const generation = entry.generation
    const sockets = entry.sockets

    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }

      /** 本次尝试是否仍然代表当前配置。 */
      const stillCurrent = () => !disposed && entries.get(entry.key) === entry && entry.generation === generation

      const onListening = () => {
        if (!stillCurrent()) {
          try { server.close() } catch { /* 过期尝试，忽略关闭失败 */ }
          finish()
          return
        }
        // 成功时清掉可能残留的重试定时器：error 与 listening 理论上互斥，
        // 但定时器一旦留下，之后就会重绑一次已经健康的入口。
        clearRetry(entry)
        const recovered = entry.attempt > 0
        entry.server = server
        entry.listening = true
        entry.wasListening = true
        entry.attempt = 0
        lastListenErrors.delete(entry.key)
        publishBindStates()
        const endpoint = upstreamEndpoint()
        logger?.info?.(recovered
          ? `网关监听已恢复：${entry.host}:${entry.port} -> ${endpoint?.authority ?? 'DSH 本体（尚未监听）'}`
          : `网关已启动：${entry.host}:${entry.port} -> ${endpoint?.authority ?? 'DSH 本体（尚未监听）'}`)
        finish()
      }

      /** 统一的失败收尾：清理状态、按错误类型决定是否重试。 */
      const onBindError = (error) => {
        // 已监听成功后的运行期错误：不拆掉 server，避免打断 SSE/WebSocket。
        if (entry.listening) {
          reportListenFailure(entry.key, `runtime:${error.code ?? error.message}`, 'error', `监听 ${entry.host}:${entry.port} 运行时错误：${error.code ?? error.message}`)
          return
        }
        if (!stillCurrent()) {
          try { server.close() } catch { /* 过期尝试，忽略关闭失败 */ }
          finish()
          return
        }
        if (entry.server === server) entry.server = undefined
        const code = error.code ?? error.message
        if (error.code === 'EADDRINUSE') {
          const endpoint = upstreamEndpoint()
          const message = endpoint !== undefined && endpoint.port === entry.port
            ? `监听 ${entry.host}:${entry.port} 失败：该端口正被 DSH 本体占用（本次 ${endpoint.authority}），请换一个监听端口`
            : `监听 ${entry.host}:${entry.port} 失败：${code}（不会自动重试，请检查端口占用）`
          reportListenFailure(entry.key, `permanent:${code}:${endpoint?.authority ?? ''}`, 'error', message)
        } else if (retryableError(error)) {
          reportListenFailure(entry.key, `retry:${code}`, 'error', `监听 ${entry.host}:${entry.port} 失败：${code}；将在后台自动重试`)
          scheduleRetry(entry)
        } else {
          reportListenFailure(entry.key, `permanent:${code}`, 'error', `监听 ${entry.host}:${entry.port} 失败：${code}（不会自动重试，请检查地址/权限）`)
        }
        publishBindStates()
        try { server.close() } catch { /* listen 失败后通常已经不是 running */ }
        finish()
      }

      server.on('connection', (socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })
      server.on('upgrade', handleUpgrade)
      server.keepAliveTimeout = 65_000
      server.headersTimeout = 70_000
      server.on('error', onBindError)

      try {
        server.listen(entry.port, entry.host, onListening)
      } catch (error) {
        // listen() 也能同步抛错（非法端口、已 destroy 的 server 等）。
        // 不接住就会留下 entry.server 已赋值但永不回调的"假绑定"，
        // 重试和关闭都会被它挡住。
        onBindError(error)
      }
    })
  }
  async function reconcile(listeners, forceRetry = false) {
    const desired = new Map(listeners.map((item) => [entryKey(item.host, item.port), item]))
    const closing = []
    for (const [key, entry] of entries) {
      if (desired.has(key)) continue
      entries.delete(key)
      lastListenErrors.delete(key)
      closing.push(closeEntry(entry))
    }
    await Promise.all(closing)
    if (disposed) return
    for (const [key, { host, port }] of desired) {
      let entry = entries.get(key)
      if (entry === undefined) {
        entry = { key, host, port, server: undefined, sockets: new Set(), listening: false, wasListening: false, timer: undefined, attempt: 0, generation: 0 }
        entries.set(key, entry)
      }
      if (forceRetry && !entry.listening) {
        clearRetry(entry)
        entry.attempt = 0
      }
      if (!entry.listening && entry.server === undefined && entry.timer === undefined) await attemptBind(entry)
    }
  }

  pending = reconcile(config.listeners).catch((error) => logger?.error?.(error))
  ctx.on('loader/volatile-update', () => {
    try {
      const nextConfig = resolveConfig(rawConfig)
      const nextListeners = nextConfig.listeners
      const nextNonce = Number(readVolatileValue(rawConfig.rebindNonce) ?? 0)
      const forceRetry = nextNonce !== currentRebindNonce
      currentRebindNonce = nextNonce
      pending = pending.then(() => reconcile(nextListeners, forceRetry)).catch((error) => logger?.error?.(error))
    } catch (error) {
      logger?.error?.(error)
    }
  })

  ctx.effect(() => async () => {
    disposed = true
    for (const entry of entries.values()) clearRetry(entry)
    // 先关服务再等队列：在途的 listen 会因为 close 立刻收到错误回调，
    // attemptBind 里 disposed 的判断会把它静默收尾，await pending 才不会挂住。
    await Promise.all([...entries.values()].map(closeEntry))
    entries.clear()
    lastListenErrors.clear()
    await pending
    httpAgent.destroy()
    httpsAgent.destroy()
    await saveDeviceState()
    await saveDownloadState()
  }, 'lan-gateway: servers')
}

export default { name, Config, apply, inject: [] }
export { deviceCredential, withoutDeviceCookies, parseDownloadRange }
