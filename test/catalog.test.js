/**
 * 动态模型目录测试：model-catalog.json 读取、归一化、合并，以及 shim 对
 * 目录内模型（含尝鲜模型）的放行。
 *
 * 不依赖真实 TeleAgent / 网络：目录文件写到临时目录，shim 用假上游。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { MODELS } from '../lib/models.js'
import { normalizeCatalogEntry, mergeModels, loadCatalogModels } from '../lib/catalog.js'
import { createShim } from '../lib/shim.js'

// ------------------------------------------------------------ normalizeCatalogEntry
test('normalizeCatalogEntry: 完整条目归一化', () => {
  const out = normalizeCatalogEntry({
    id: 'kimi-k2',
    name: 'Kimi K2',
    limit: { context: 256000, output: 16384 },
    creditMultiplier: '0.8',
  })
  assert.deepEqual(out, {
    id: 'kimi-k2',
    name: 'Kimi K2',
    contextWindow: 256000,
    maxTokens: 16384,
    creditMultiplier: '0.8',
    vision: false,
    raw: { id: 'kimi-k2', name: 'Kimi K2', limit: { context: 256000, output: 16384 }, creditMultiplier: '0.8' },
  })
})

test('normalizeCatalogEntry: 缺字段走保守兜底', () => {
  const out = normalizeCatalogEntry({ id: 'qwen-3', name: '千问3' })
  assert.equal(out.contextWindow, 400000)
  assert.equal(out.maxTokens, 65536)
  assert.equal(out.creditMultiplier, '1.0')
  assert.equal(out.vision, false)
})

test('normalizeCatalogEntry: 无可用 id 返回 null', () => {
  assert.equal(normalizeCatalogEntry(null), null)
  assert.equal(normalizeCatalogEntry({}), null)
  assert.equal(normalizeCatalogEntry({ id: '  ' }), null)
})

// ------------------------------------------------------------ mergeModels
test('mergeModels: 内置在前、目录新增在后', () => {
  const merged = mergeModels(MODELS, [
    normalizeCatalogEntry({ id: 'chat-pro', name: '智能(目录)', limit: { context: 300000, output: 4096 }, creditMultiplier: '0.5' }),
    normalizeCatalogEntry({ id: 'kimi-k2', name: 'Kimi K2', limit: { context: 256000, output: 16384 }, creditMultiplier: '0.8' }),
  ])
  assert.equal(merged.length, 6)
  // 内置 5 个保持原顺序
  assert.deepEqual(merged.slice(0, 5).map((m) => m.id), MODELS.map((m) => m.id))
  // 目录新增追加在后
  assert.equal(merged[5].id, 'kimi-k2')
  assert.equal(merged[5].name, 'Kimi K2')
  assert.equal(merged[5].creditMultiplier, '0.8')
  // 目录新增没有实测结论：图片必须保守声明为不支持
  assert.equal(merged[5].vision, false)
})

test('mergeModels: 内置模型的 limits 以目录真实值为准，其余以内置（实测）为准', () => {
  const merged = mergeModels(MODELS, [
    normalizeCatalogEntry({ id: 'chat-pro', name: '智能(目录)', limit: { context: 123456, output: 4096 }, creditMultiplier: '0.5' }),
  ])
  const pro = merged.find((m) => m.id === 'chat-pro')
  assert.equal(pro.contextWindow, 123456)
  assert.equal(pro.maxTokens, 4096)
  // vision 是实测结论，目录声明不可信（曾标 false 实际可用）——内置覆盖
  assert.equal(pro.vision, true)
  assert.equal(pro.name, '智能')
  assert.equal(pro.creditMultiplier, '0.6')
})

test('mergeModels: 目录条目与内置重复时只保留一个', () => {
  const merged = mergeModels(MODELS, [
    normalizeCatalogEntry({ id: 'chat-flash', name: '极速(目录)', limit: { context: 1, output: 1 } }),
  ])
  assert.equal(merged.filter((m) => m.id === 'chat-flash').length, 1)
})

// ------------------------------------------------------------ loadCatalogModels
test('loadCatalogModels: 文件缺失返回 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-missing-'))
  assert.equal(loadCatalogModels(dir, 'scope-a', MODELS), null)
})

test('loadCatalogModels: 数组形态目录 → 合并', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-arr-'))
  fs.mkdirSync(path.join(dir, 'users', 'scope-a'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'users', 'scope-a', 'model-catalog.json'),
    JSON.stringify([
      { id: 'kimi-k2', name: 'Kimi K2', limit: { context: 256000, output: 16384 }, creditMultiplier: '0.8' },
      { id: 'qwen-3', name: '千问3', limit: { context: 131072, output: 8192 }, creditMultiplier: '0.3' },
    ]),
  )
  const loaded = loadCatalogModels(dir, 'scope-a', MODELS)
  assert.equal(loaded.catalogCount, 2)
  assert.equal(loaded.models.length, 7)
  const ids = loaded.models.map((m) => m.id)
  assert.ok(ids.includes('kimi-k2') && ids.includes('qwen-3'))
  assert.ok(ids.slice(0, 5).join() === MODELS.map((m) => m.id).join())
})

test('loadCatalogModels: 真实桌面端格式（state.catalog.groups[].models，modelID/displayName）→ 合并', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-real-'))
  fs.mkdirSync(path.join(dir, 'users', 'scope-a'), { recursive: true })
  // 实测自 TeleAgent 3.2.0-rc.3 的 users/<scope>/model-catalog.json
  fs.writeFileSync(
    path.join(dir, 'users', 'scope-a', 'model-catalog.json'),
    JSON.stringify({
      state: {
        catalog: {
          schemaVersion: 1,
          groups: [
            { key: 'preset', title: '预置模型', models: [{ modelID: 'chat-pro', displayName: '智能', limits: { context: 400000, output: 65536 }, creditMultiplier: '0.6' }] },
            { key: 'frontier', title: '尝鲜', models: [
              { modelID: 'xing4.1-preview', displayName: 'Xing4.1 Preview', limits: { context: 200000, output: 32768 }, creditMultiplier: '0.4' },
              { modelID: 'qwen4-max', displayName: '千问4 Max', limits: { context: 262144, output: 32768 }, creditMultiplier: '0.5' },
              { modelID: 'kimi-k3.1-pro-a', displayName: 'Kimi K3.1 Pro', limits: { context: 256000, output: 16384 }, creditMultiplier: '0.9' },
            ] },
          ],
          catalogDiscard: null,
        },
      },
      version: 5,
    }),
  )
  const loaded = loadCatalogModels(dir, 'scope-a', MODELS)
  assert.equal(loaded.catalogCount, 4)
  assert.equal(loaded.models.length, 8) // 内置 5 + 目录新增 3（chat-pro 已在内置中）
  const frontier = loaded.models.filter((m) => ['xing4.1-preview', 'qwen4-max', 'kimi-k3.1-pro-a'].includes(m.id))
  assert.equal(frontier.length, 3)
  assert.deepEqual(frontier.map((m) => m.id), ['xing4.1-preview', 'qwen4-max', 'kimi-k3.1-pro-a'])
  assert.equal(frontier[0].name, 'Xing4.1 Preview')
  assert.equal(frontier[0].creditMultiplier, '0.4')
  assert.equal(frontier[0].contextWindow, 200000)
  assert.equal(frontier[0].vision, false) // 尝鲜模型保守按不支持图片
})

test('loadCatalogModels: 对象形态（{models:[...]} / {data:[...]}）→ 合并', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-obj-'))
  fs.mkdirSync(path.join(dir, 'users', 'scope-a'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'users', 'scope-a', 'model-catalog.json'),
    JSON.stringify({ models: [{ id: 'kimi-k2', name: 'Kimi K2' }] }),
  )
  assert.equal(loadCatalogModels(dir, 'scope-a', MODELS).catalogCount, 1)

  fs.writeFileSync(
    path.join(dir, 'users', 'scope-a', 'model-catalog.json'),
    JSON.stringify({ data: [{ id: 'qwen-3' }] }),
  )
  assert.equal(loadCatalogModels(dir, 'scope-a', MODELS).catalogCount, 1)
})

test('loadCatalogModels: 空目录 / 坏 JSON → null（回退内置清单）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-bad-'))
  fs.mkdirSync(path.join(dir, 'users', 'scope-a'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'users', 'scope-a', 'model-catalog.json'), '[]')
  assert.equal(loadCatalogModels(dir, 'scope-a', MODELS), null)
  fs.writeFileSync(path.join(dir, 'users', 'scope-a', 'model-catalog.json'), '{oops')
  assert.equal(loadCatalogModels(dir, 'scope-a', MODELS), null)
})

// ------------------------------------------------------------ shim 放行目录模型
// 用 node:http 而不是全局 fetch：老版本 Node（<18）没有全局 fetch，
// 这样本文件在任意 Node 上都能跑。
function httpJson(baseUrl, method, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(baseUrl, { method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* 非 JSON 响应原样保留 */ }
        resolve({ status: res.statusCode, json, text })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('shim: getModels 传入目录模型后，/v1/models 与 POST 均放行', async () => {
  const catalogOnly = [
    ...MODELS,
    { id: 'kimi-k2', name: 'Kimi K2', contextWindow: 256000, maxTokens: 16384, creditMultiplier: '0.8', vision: false },
  ]
  let seenBody = null
  // 用最小 Response 替身（不依赖 web streams / Response 全局，任意 Node 版本可跑）
  const fakeUpstream = {
    async chat() { throw new Error('不该走') },
    async chatStream(body) {
      seenBody = body
      const encoder = new TextEncoder()
      const chunks = [
        encoder.encode('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}\n\n'),
        encoder.encode('data: [DONE]\n\n'),
      ]
      let i = 0
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (i < chunks.length ? { value: chunks[i++] } : { value: undefined, done: true }),
            cancel: async () => {},
          }),
        },
      }
    },
  }
  const shim = await createShim({ getUpstream: () => fakeUpstream, getModels: () => catalogOnly })
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${shim.token()}` }

  const list = await httpJson(shim.baseUrl() + '/v1/models', 'GET', { headers: H })
  assert.equal(list.status, 200)
  assert.ok(list.json?.data?.some((m) => m.id === 'kimi-k2'))

  const r = await httpJson(shim.baseUrl() + '/v1/chat/completions', 'POST', {
    headers: H,
    body: JSON.stringify({ model: 'kimi-k2', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(r.status, 200)
  assert.ok(seenBody !== null)
  assert.equal(seenBody.model, 'kimi-k2')
  // 目录模型缺省 max_tokens 也由目录条目补上
  assert.equal(seenBody.max_tokens, 16384)

  // 未知模型仍然拒绝
  const bad = await httpJson(shim.baseUrl() + '/v1/chat/completions', 'POST', {
    headers: H,
    body: JSON.stringify({ model: 'not-a-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(bad.status, 400)
  await shim.close()
})

test('shim: 不传 getModels 时保持内置 5 个（向后兼容）', async () => {
  const shim = await createShim({ getUpstream: () => { throw new Error('不该被调用') } })
  const list = await httpJson(shim.baseUrl() + '/v1/models', 'GET')
  assert.equal(list.status, 200)
  assert.equal(list.json?.data?.length, 5)
  await shim.close()
})
