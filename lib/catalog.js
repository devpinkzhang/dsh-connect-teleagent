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
 * 合并内置清单与目录条目。
 *
 * @param {Array} builtin  内置模型（models.js 的 MODELS）
 * @param {Array} entries 目录归一化后的条目
 * @returns {Array} 合并后的完整清单（内置在前、目录新增在后）
 */
export function mergeModels(builtin, entries) {
  const out = []
  const seen = new Set()
  for (const m of builtin) {
    const cat = entries.find((c) => c.id === m.id)
    if (cat) {
      // 内置 id：limits 以目录真实值为准，其余以内置（实测）为准
      out.push({
        ...m,
        contextWindow: cat.contextWindow,
        maxTokens: cat.maxTokens,
      })
    } else {
      out.push({ ...m })
    }
    seen.add(m.id)
  }
  for (const c of entries) {
    if (seen.has(c.id)) continue
    out.push({
      id: c.id,
      name: c.name,
      contextWindow: c.contextWindow,
      maxTokens: c.maxTokens,
      creditMultiplier: c.creditMultiplier,
      vision: false,
      // 标记来源：设置页据此区分"内置 5 个"与"桌面端目录新增"，
      // 让用户知道哪些是插件自带、哪些随桌面端目录自动更新
      source: 'catalog',
    })
  }
  return out
}

/**
 * 读目录文件并合并出完整模型清单。
 *
 * @param {string} dataDir  桌面端数据目录（appPaths().data）
 * @param {string} scope   当前账号作用域（appPaths().users/<scope>）
 * @param {Array} builtin 内置模型清单
 * @returns {{models: Array, catalogCount: number, mtimeMs: number}|null}
 *   文件缺失 / 解析失败 / 空目录 → null（调用方退回内置清单）
 */
export function loadCatalogModels(dataDir, scope, builtin) {
  const file = path.join(dataDir, 'users', scope, 'model-catalog.json')
  try {
    const st = fs.statSync(file)
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const entries = extractEntries(parsed)
      .map(normalizeCatalogEntry)
      .filter(Boolean)
    if (entries.length === 0) return null
    return {
      models: mergeModels(builtin, entries),
      catalogCount: entries.length,
      mtimeMs: st.mtimeMs,
    }
  } catch {
    return null
  }
}
