/**
 * 设置页客户端代码的行为测试。
 *
 * 重点验证局域网 HTTP 下的剪贴板兼容层：普通 HTTP 访问时页面不是安全上下文，
 * navigator.clipboard 不存在，DSH 自带的复制按钮会因此失败。插件在
 * lib/client.js 里补了一个基于 document.execCommand('copy') 的实现。
 *
 * 这里用假的 navigator/document 执行真实的 client.js 工厂函数，验证：
 * - 原生 clipboard 缺失时会安装兼容实现；
 * - 调用 writeText 会真正走 execCommand('copy')，并清理临时节点；
 * - execCommand 返回 false 时会 reject；
 * - 原生 clipboard 已存在时完全不碰它。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createContext, runInContext } from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'lib', 'client.js'), 'utf8')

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

class FakeElement {
  constructor(tag) {
    this.tagName = tag
    this.style = {}
    this.attributes = {}
    this.value = ''
  }
  setAttribute(key, value) { this.attributes[key] = value }
  select() { this.selected = true }
  setSelectionRange(start, end) { this.range = [start, end] }
}

function makeDocument(execResult) {
  const appended = []
  const state = { lastCommand: undefined, appended }
  const body = {
    appendChild(element) { element.parent = body; appended.push(element) },
    removeChild(element) {
      const index = appended.indexOf(element)
      if (index >= 0) appended.splice(index, 1)
    },
  }
  return {
    state,
    document: {
      body,
      documentElement: {},
      createElement(tag) { return new FakeElement(tag) },
      execCommand(command) { state.lastCommand = command; return execResult },
    },
  }
}

/** 在隔离的 vm 上下文里执行 client.js 工厂，返回它安装后的 navigator。 */
function runClientFactory({ clipboard, execResult = true, desktop = false } = {}) {
  let definition
  const window = { __ModuleLoader__: { load: (value) => { definition = value } } }
  const { document, state } = makeDocument(execResult)
  const navigator = clipboard === undefined ? {} : { clipboard }

  const context = createContext({
    window,
    document,
    navigator,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    ...(desktop ? { dshDesktop: { protocolVersion: 1 } } : {}),
  })
  runInContext(source, context, { filename: 'client.js' })
  assert(definition !== undefined, 'client.js 没有注册模块定义')

  const React = { createElement: () => ({}), Component: class {} }
  const created = definition.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
  assert(created && typeof created.apply === 'function', '插件没有返回 apply')
  return { navigator, state, created }
}

/** 记录 settings.section 注册的假 Cordis 客户端上下文。 */
function makePluginContext(uiWorkspace) {
  const registrations = []
  const slots = {
    inject(_name, register) { register() },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  }
  const scope = {
    slots,
    effect(factory) { factory(); return () => {} },
    remote: { remoteConnection: {} },
  }
  const ctx = {
    configForms: {
      get() { return {} },
      whileServed(_namespaces, register) { return register([]) },
    },
    slots,
    uiWorkspace,
    effect(factory) { factory(); return () => {} },
    inject(dependencies, callback) {
      if (dependencies.includes('remote.remoteConnection')) callback(scope)
    },
  }
  return { ctx, registrations }
}

await check('client.js 在原生 clipboard 缺失时安装兼容实现', () => {
  const { navigator } = runClientFactory({ clipboard: undefined })
  assert(navigator.clipboard !== undefined, '没有安装 navigator.clipboard')
  assert(typeof navigator.clipboard.writeText === 'function', 'writeText 不是函数')
})

await check('writeText 走 execCommand("copy") 并清理临时节点', async () => {
  const { navigator, state } = runClientFactory({ clipboard: undefined, execResult: true })
  await navigator.clipboard.writeText('https://example.com/path')
  assert(state.lastCommand === 'copy', `调用了 ${String(state.lastCommand)} 而不是 copy`)
  assert(state.appended.length === 0, '临时 textarea 没有被清理')
})

await check('execCommand 失败时 writeText 会 reject', async () => {
  const { navigator } = runClientFactory({ clipboard: undefined, execResult: false })
  let rejected = false
  try {
    await navigator.clipboard.writeText('x')
  } catch {
    rejected = true
  }
  assert(rejected, 'execCommand 返回 false 时 writeText 应该 reject')
})

await check('原生 clipboard 可用时不做任何替换', () => {
  const native = { writeText: async () => {} }
  const { navigator } = runClientFactory({ clipboard: native })
  assert(navigator.clipboard === native, '原生 clipboard 被替换了')
})

await check('桌面端会额外注册「远程连接」设置项', () => {
  const { created } = runClientFactory({ clipboard: undefined, desktop: true })
  const { ctx, registrations } = makePluginContext()
  created.apply(ctx)
  const ids = registrations.map(({ options }) => options.id)
  assert(ids.includes('lan-gateway'), `缺少局域网网关设置项，实际 = ${ids.join(', ')}`)
  assert(ids.includes('lan-gateway-remote'), `缺少远程连接设置项，实际 = ${ids.join(', ')}`)
})

await check('非桌面端不会重复注册「远程连接」设置项', () => {
  const { created } = runClientFactory({ clipboard: undefined })
  const { ctx, registrations } = makePluginContext()
  created.apply(ctx)
  const ids = registrations.map(({ options }) => options.id)
  assert(ids.includes('lan-gateway'), `缺少局域网网关设置项，实际 = ${ids.join(', ')}`)
  assert(!ids.includes('lan-gateway-remote'), `不应在浏览器端重复注册远程连接设置项，实际 = ${ids.join(', ')}`)
})

await check('局域网下载的共享目录使用客户端目录选择服务', () => {
  const uiWorkspace = { pickDirectory: async () => null }
  const { created } = runClientFactory({ clipboard: undefined })
  const { ctx, registrations } = makePluginContext(uiWorkspace)
  assert(Array.isArray(created.inject) && created.inject.includes('uiWorkspace'), '客户端插件没有声明 uiWorkspace 依赖')
  created.apply(ctx)
  const gateway = registrations.find(({ options }) => options.id === 'lan-gateway')
  const injected = gateway.options.inject()
  assert(injected.uiWorkspace === uiWorkspace, '设置页没有拿到 uiWorkspace 目录选择服务')
  assert(source.includes('uiWorkspace.pickDirectory()'), '客户端没有调用 uiWorkspace.pickDirectory()')
  assert(!source.includes("placeholder: '共享目录绝对路径'"), '共享目录输入框仍然存在')
})

for (const [ok, name] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
const failed = results.filter(([ok]) => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
if (failed) process.exitCode = 1
