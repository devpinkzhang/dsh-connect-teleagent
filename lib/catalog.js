/**
 * 动态模型目录：把 TeleAgent 桌面端自己缓存的 `model-catalog.json` 合并进插件清单。
 *
 * ## 为什么需要它
 *
 * `models.js` 里的 5 个内置模型是**逆向时点的快照**。桌面端登录后会把服务端下发的
 * 完整目录（含尝鲜模型，如 Kimi / 千问等）缓存在
 * `~/.local/share/TeleAgent/users/<scope>/model-catalog.json`，但插件此前只把它当作
 * doctor 的"存在与否"检查，从不读内容 —— 于是新模型永远进不了选择器。
 *
 * 本模块负责：
 *   1. 读目录文件（多种已知形状都兼容）
 *   2. 归一化为插件模型形状（缺字段用保守兜底值）
 *   3. 与内置清单合并：内置 5 个保持原位（顺序即选择器顺序），目录里多出的追加在后
 *
 * ## 合并策略（谁说了算）
 *
 * - **id / 顺序**：内置在前，目录新增在后
 * - **limits（contextWindow / maxTokens）**：目录优先（服务端真实值），内置兜底
 * - **name / creditMultiplier / vision**：内置优先。
 *   `vision` 是实测结论（同图实测），目录声明曾实测不可信（chat-pro/chat-flash
 *   目录标 false、实际可用），所以内置实测值永远覆盖目录声明；
 *   目录新增模型没有实测数据，保守按 `vision: false` —— DSH 不会向其发图片，
 *   最多损失图片能力，不会换来上游 400。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 目录条目缺 limits 时的兜底（宁可多报上下文，也别让 DSH 截断可用上下文） */
const FALLBACK_CONTEXT = 400000
const FALLBACK_MAX_TOKENS = 65536
/** 目录条目缺倍率时的兜底（x1.0 = 不打折） */
const FALLBACK_MULTIPLIER = '1.0'

/**
 * 内部专用模型排除名单：账号配置/目录里混进来的非对话模型（安全审核类等），
 * 不进选择器。支持精确 id 与 `foo*` 后缀通配（同工具白名单约定）。
 * 只作用于从 TeleAgent 获取的模型——内置 5 个是插件核心，不受此名单影响。
 */
export const EXCLUDED_MODEL_IDS = ['tele-safety-answer']

function isExcluded(id) {
  return EXCLUDED_MODEL_IDS.some((pattern) =>
    pattern === id || (pattern.endsWith('*') && id.startsWith(pattern.slice(0, -1))))
}

/**
 * 从目录文件里取出数组形态的条目。
 *
 * 已知形状（不同版本客户端格式不同，全部兼容）：
 *   - `[ {...}, ... ]`
 *   - `{ models: [ ... ] }`
 *   - `{ data: [ ... ] }`
 *   - 真实桌面端格式（实测 3.2.0-rc.3）：
 *       `{ state: { catalog: { groups: [{ key, title, models: [...] }] } } }`
 *     —— 模型按组（预置 / 尝鲜）分组，条目字段是 `modelID` / `displayName`
 *   - `{ models: { id: {...} } }`（map 形式，理论上可能出现）
 */
function extractEntries(parsed) {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.models)) return parsed.models
    if (Array.isArray(parsed.data)) return parsed.data
    // 真实桌面端格式：groups[].models[]
    const groups = parsed.state?.catalog?.groups ?? parsed.catalog?.groups
    if (Array.isArray(groups)) {
      const out = []
      for (const g of groups) {
        if (Array.isArray(g?.models)) out.push(...g.models)
      }
      if (out.length > 0) return out
    }
    if (parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)) {
      return Object.values(parsed.models)
    }
  }
  return []
}

/**
 * 单个目录条目 → 插件模型形状。
 *
 * @returns {object|null} 无法识别（没有可用 id）时返回 null，调用方跳过
 */
export function normalizeCatalogEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  // 真实桌面端条目用 modelID / displayName；兼容简写 id / name
  const id = typeof (raw.id ?? raw.modelID) === 'string' ? String(raw.id ?? raw.modelID).trim() : ''
  if (!id) return null

  const limit = raw.limits ?? raw.limit ?? {}
  const ctx = Number(limit.context ?? limit.input ?? raw.contextWindow)
  const out = Number(limit.output ?? raw.maxTokens)

  return {
    id,
    name: (typeof (raw.name ?? raw.displayName) === 'string' && String(raw.name ?? raw.displayName).trim())
      ? String(raw.name ?? raw.displayName).trim()
      : id,
    contextWindow: Number.isFinite(ctx) && ctx > 0 ? Math.round(ctx) : FALLBACK_CONTEXT,
    maxTokens: Number.isFinite(out) && out > 0 ? Math.round(out) : FALLBACK_MAX_TOKENS,
    creditMultiplier:
      (typeof raw.creditMultiplier === 'string' && raw.creditMultiplier.trim())
        ? raw.creditMultiplier.trim()
        : FALLBACK_MULTIPLIER,
    // 目录新增模型没有实测结论：保守声明不支持图片（详见文件头「合并策略」）
    vision: false,
    raw,
  }
}

/**
 * 合并内置清单、账号配置、桌面端目录。
 *
 * 来源权威性（模型**是否存在**以客户端为准）：
 *   1. 账号配置 TeleAgent.jsonc 的 provider.NewApi.models —— 客户端真正在用的清单，
 *      最全（含 chat-lite/chat-nano 等目录里没有的）
 *   2. model-catalog.json —— 服务端下发的目录缓存
 *   3. 内置 5 个 —— 逆向快照，仅作为**元数据来源**（vision 是实测结论，
 *      目录/配置声明曾实测不可信）与**兜底**（两个文件都缺失时插件仍可用）
 *
 * 顺序：内置在前（选择器顺序稳定），其余按「账号配置 → 目录」追加。
 *
 * @param {Array} builtin    内置模型（models.js 的 MODELS）
 * @param {Array} accountEntries 账号配置归一化后的条目（可空）
 * @param {Array} entries    目录归一化后的条目（可空）
 */
export function mergeModels(builtin, accountEntries = [], entries = []) {
  const out = []
  const seen = new Set()
  for (const m of builtin) {
    const cat = entries.find((c) => c.id === m.id)
    const acc = accountEntries.find((c) => c.id === m.id)
    // limits 以服务端/账号真实值为准（哪个有就用哪个），其余以内置（实测）为准
    out.push({
      ...m,
      ...(cat ?? acc ? {
        contextWindow: cat?.contextWindow ?? acc?.contextWindow,
        maxTokens: cat?.maxTokens ?? acc?.maxTokens,
      } : {}),
    })
    seen.add(m.id)
  }
  for (const list of [accountEntries, entries]) {
    for (const c of list) {
      if (seen.has(c.id)) continue
      if (isExcluded(c.id)) continue // 内部专用模型不进选择器
      seen.add(c.id)
      // 倍率：账号配置优先（客户端真在用），缺失时回退目录值，再兜底 x1.0。
      // ⚠️ 账号配置条目常缺 creditMultiplier（实测），若直接取账号值会把它兜底成
      // 1.0，覆盖掉目录里的真实倍率（qwen4-max x2.1 / kimi x4.3 曾因此全显示 x1.0）。
      const twin = list === accountEntries
        ? entries.find((e) => e.id === c.id)
        : accountEntries.find((a) => a.id === c.id)
      const multiplier = c.creditMultiplier !== FALLBACK_MULTIPLIER
        ? c.creditMultiplier
        : (twin?.creditMultiplier !== undefined ? twin.creditMultiplier : FALLBACK_MULTIPLIER)
      out.push({
        id: c.id,
        name: c.name,
        contextWindow: c.contextWindow,
        maxTokens: c.maxTokens,
        creditMultiplier: multiplier,
        vision: false,
        // 标记来源：设置页据此区分"内置"与"从 TeleAgent 获取的"
        source: list === accountEntries ? 'account' : 'catalog',
      })
    }
  }
  return out
}

/**
 * 读账号自己的 provider 配置（`~/.config/TeleAgent/users/<scope>/TeleAgent.jsonc`）。
 *
 * 这是客户端真正在用的配置：provider.NewApi.models 里是客户端可选的全部模型
 * （含 chat-lite/chat-nano 等目录里没有的）。jsonc 里可能有注释，先剥掉再解析。
 */
export function loadAccountModels(configDir, scope) {
  const file = path.join(configDir, 'users', scope, 'TeleAgent.jsonc')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const stripped = raw.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    const parsed = JSON.parse(stripped)
    const models = parsed?.provider?.NewApi?.models
    if (!models || typeof models !== 'object') return []
    const entries = Object.values(models).map(normalizeCatalogEntry).filter(Boolean)
    return entries.length > 0 ? entries : []
  } catch {
    return []
  }
}

/**
 * 读目录文件并归一化。
 *
 * @returns {Array|null} 条目数组；文件缺失/解析失败/空目录 → null
 */
export function loadCatalogEntries(dataDir, scope) {
  const file = path.join(dataDir, 'users', scope, 'model-catalog.json')
  try {
    const st = fs.statSync(file)
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const entries = extractEntries(parsed)
      .map(normalizeCatalogEntry)
      .filter(Boolean)
    if (entries.length === 0) return null
    return { entries, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

/**
 * 三源合并出完整模型清单：内置（元数据+兜底）+ 账号配置 + 桌面端目录。
 * 排除名单（内部专用模型）在合并时过滤。
 *
 * @returns {{models: Array, sources: {account: number, catalog: number},
 *            excluded: Array}} excluded = 被排除名单过滤掉的模型 id
 */
export function loadAllModels({ configDir, dataDir, scope, builtin }) {
  const accountEntries = loadAccountModels(configDir, scope)
  const catalog = loadCatalogEntries(dataDir, scope)
  const entries = catalog?.entries ?? []
  const excluded = []
  const seen = new Set(builtin.map((m) => m.id))
  for (const list of [accountEntries, entries]) {
    for (const c of list) {
      if (seen.has(c.id)) continue
      if (isExcluded(c.id)) { excluded.push(c.id); continue }
      seen.add(c.id)
    }
  }
  return {
    models: mergeModels(builtin, accountEntries, entries),
    sources: { account: accountEntries.length, catalog: entries.length },
    excluded: [...new Set(excluded)],
  }
}
