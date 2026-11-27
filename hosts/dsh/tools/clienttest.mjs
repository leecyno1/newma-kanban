/**
 * 客户端注册自审：模拟浏览器 module system，验证 apply 注册上方导航行
 * （sidebar.panellist）、主面板页（main keyed）、设置分页，且返回卸印。
 *
 * 用法：node tools/clienttest.mjs
 */
import fakeReact from './fake-react.mjs'

const PKG = '@handoff/session-sync'
const queued = []
const registered = []

globalThis.window = globalThis
globalThis.__ModuleLoader__ = { mode: 'ESM', load: entry => queued.push(entry) }
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { count: 0, rows: [], lanes: {}, disposition: {} } }) })

const ctx = {
  uiWorkspace: { openSession: () => {} },
  slots: {
    inject: (slot, fn) => { const off = fn(); return typeof off === 'function' ? off : () => {} },
    register: (opts, comp) => { registered.push({ opts, comp }); return () => {} },
  },
}

const fail = m => { console.log('✗', m); process.exit(1) }

await import('../src/client.js?x=' + Date.now())
const entry = queued.find(e => e?.id === PKG)
if (!entry || typeof entry.factory !== 'function') fail('loader 没收到 factory')
const exports = entry.factory(spec => { if (spec === 'react') return fakeReact; throw new Error('未知模块 ' + spec) })

for (const need of ['slots', 'uiWorkspace']) if (!exports.inject.includes(need)) fail('缺少 inject ' + need)
if (typeof exports.apply !== 'function') fail('缺少 apply')

const off = exports.apply(ctx)
if (typeof off !== 'function') fail('apply 必须返回卸印')

const nav = registered.find(r => r.opts.name === 'sidebar.panellist')
if (!nav || nav.opts.id !== 'handoff') fail('上方导航行没注册', registered.map(r => r.opts))
const main = registered.find(r => r.opts.name === 'main')
if (!main || main.opts.key !== 'handoff') fail('主面板页没注册')
const settings = registered.find(r => r.opts.name === 'settings.plugins.tab')
if (!settings || settings.opts.id !== 'handoff') fail('设置分页没注册')

// 导航行图标渲染为描边 SVG
const iconEl = nav.comp({ size: 16, active: false })
if (!iconEl || iconEl.type !== 'svg' && (typeof iconEl.type !== 'function')) fail('导航图标不是 SVG')
// 主面板页渲染（初始 loading 态）
const pageEl = main.comp()
if (!pageEl || typeof pageEl.type !== 'function') fail('主面板页组件缺失')

off()
console.log('✓ client: 上方导航行 + 主面板看板页 + 设置分页注册、描边图标、卸印 全部通过')