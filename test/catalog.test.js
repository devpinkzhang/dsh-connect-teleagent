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
import { normalizeCatalogEntry, mergeModels, loadAllModels, loadAccountModels } from '../lib/catalog.js'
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
test('loadAllModels: 文件缺失时回退内置清单', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'all-missing-'))
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'all-cfg-'))
  const loaded = loadAllModels({ configDir: cfg, dataDir: dir, scope: 'scope-a', builtin: MODELS })
  assert.equal(loaded.sources.account, 0)
  assert.equal(loaded.sources.catalog, 0)
  assert.deepEqual(loaded.models.map((m) => m.id), MODELS.map((m) => m.id))
})

test('loadAllModels: 账号配置（客户端真实清单）→ 合并', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'all-data-'))
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'all-cfg-'))
  fs.mkdirSync(path.join(cfg, 'users', 'scope-a'), { recursive: true })
  // 账号配置里有 chat-lite/chat-nano（目录里没有的），还有一个只有账号配置才有的模型
  fs.writeFileSync(
    path.join(cfg, 'users', 'scope-a', 'TeleAgent.jsonc'),
    `{
      "provider": {
        "NewApi": {
          "models": {
            "chat-lite": { "id": "chat-lite", "name": "轻量", "limit": { "context": 100000, "output": 16384 } },
            "chat-nano": { "id": "chat-nano", "name": "轻速", "limit": { "context": 100000, "output": 16384 } },
            "tele-safety-answer": { "id": "tele-safety-answer", "name": "安全回答", "limit": { "context": 100000, "output": 8192 } }
          }
        }
      }
    }`,
  )
  const loaded = loadAllModels({ configDir: cfg, dataDir: dir, scope: 'scope-a', builtin: MODELS })
  assert.equal(loaded.sources.account, 3)
  assert.equal(loaded.sources.catalog, 0)
  // tele-safety-answer 命中排除名单，不进清单；chat-lite/chat-nano 已在内置中
  assert.deepEqual(loaded.excluded, ['tele-safety-answer'])
  assert.equal(loaded.models.length, 5)
  assert.ok(!loaded.models.some((m) => m.id === 'tele-safety-answer'))
})

test('loadAllModels: 账号配置 + 目录双源合并（内置在前，账号 → 目录追加）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'all-data2-'))
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'all-cfg2-'))
  fs.mkdirSync(path.join(dir, 'users', 'scope-a'), { recursive: true })
  fs.mkdirSync(path.join(cfg, 'users', 'scope-a'), { recursive: true })
  fs.writeFileSync(
    path.join(cfg, 'users', 'scope-a', 'TeleAgent.jsonc'),
    JSON.stringify({ provider: { NewApi: { models: {
      'tele-safety-answer': { id: 'tele-safety-answer', name: '安全回答', limit: { context: 100000, output: 8192 } },
    } } } }),
  )
  fs.writeFileSync(
    path.join(dir, 'users', 'scope-a', 'model-catalog.json'),
    JSON.stringify({ state: { catalog: { groups: [
      { key: 'frontier', title: '尝鲜', models: [
        { modelID: 'xing4.1-preview', displayName: 'Xing4.1 Preview', limits: { context: 200000, output: 32768 }, creditMultiplier: '0.4' },
      ] },
    ] } } }),
  )
  const loaded = loadAllModels({ configDir: cfg, dataDir: dir, scope: 'scope-a', builtin: MODELS })
  assert.equal(loaded.sources.account, 1)
  assert.equal(loaded.sources.catalog, 1)
  assert.equal(loaded.models.length, 6) // 内置 5 + 目录 1（账号的 tele-safety-answer 被排除）
  const tail = loaded.models.slice(5).map((m) => m.id)
  assert.deepEqual(tail, ['xing4.1-preview'])
  assert.equal(loaded.models[5].source, 'catalog')
  assert.equal(loaded.models[5].creditMultiplier, '0.4')
})

test('排除名单：内部专用模型被过滤（支持 foo* 通配）', () => {
  // 名单里放一个通配项单独验证通配分支（生产名单目前是精确 id）
  const merged = mergeModels(MODELS, [
    normalizeCatalogEntry({ id: 'tele-safety-answer', name: '安全回答' }),
    normalizeCatalogEntry({ id: 'xing4.1-preview', name: 'Xing4.1 Preview' }),
  ], [], ['tele-safety*'])
  assert.ok(!merged.some((m) => m.id === 'tele-safety-answer'))
  assert.ok(merged.some((m) => m.id === 'xing4.1-preview'))
})

test('loadAllModels: 返回被排除的模型清单（doctor 据此报告）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exc-data-'))
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'exc-cfg-'))
  fs.mkdirSync(path.join(cfg, 'users', 'scope-a'), { recursive: true })
  fs.writeFileSync(
    path.join(cfg, 'users', 'scope-a', 'TeleAgent.jsonc'),
    JSON.stringify({ provider: { NewApi: { models: {
      'tele-safety-answer': { id: 'tele-safety-answer', name: '安全回答' },
      'xing4.1-preview': { id: 'xing4.1-preview', name: 'Xing4.1' },
    } } } }),
  )
  const loaded = loadAllModels({ configDir: cfg, dataDir: dir, scope: 'scope-a', builtin: MODELS })
  assert.deepEqual(loaded.excluded, ['tele-safety-answer'])
  assert.ok(!loaded.models.some((m) => m.id === 'tele-safety-answer'))
})

test('mergeModels: 内置模型的 limits 优先取目录/账号真实值，vision 保持实测值', () => {
  const merged = mergeModels(MODELS, [
    normalizeCatalogEntry({ id: 'chat-pro', limits: { context: 123456, output: 4096 } }),
  ], [])
  const pro = merged.find((m) => m.id === 'chat-pro')
  assert.equal(pro.contextWindow, 123456)
  assert.equal(pro.maxTokens, 4096)
  assert.equal(pro.vision, true) // 实测结论覆盖一切来源声明
})

test('loadAccountModels: 缺文件/坏 jsonc → 空数组（不影响合并）', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-missing-'))
  assert.deepEqual(loadAccountModels(cfg, 'scope-x'), [])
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
