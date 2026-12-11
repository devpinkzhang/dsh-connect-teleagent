import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

export const MIN_TELEAGENT_VERSION = '2.7.1'
const DOWNLOAD_URL = 'https://www.teleai.com.cn/product/TeleAgent'

/**
 * 解析 TeleAgent 凭据目录（不找桌面端 exe——trae 同款思路）。
 *
 * 凭据目录路径由 Electron/XDG 框架决定，不随 app 安装位置变化：
 *   macOS:   ~/Library/Application Support/TeleAgent
 *   Windows: %USERPROFILE%/.local/share/TeleAgent
 *   Linux:   ~/.local/share/TeleAgent
 *
 * 直接检查该目录是否存在——存在即认为 TeleAgent 已安装并登录过。
 */
export function resolveDesktopApp({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const override = env.TELEAGENT_APP_PATH?.trim()
  if (override) return exists(override) ? override : null

  const home = env.USERPROFILE || env.HOME || os.homedir()
  const paths = platform === 'win32' ? path.win32 : path
  // 凭据数据目录（XDG 标准，Electron 框架决定，不随安装位置变化）
  const dataDir = env.TELEAI_TA_DEVICE_DATA_DIR?.trim()
    || paths.join(home, '.local', 'share', 'TeleAgent')

  // 凭据目录存在 → TeleAgent 已安装并登录过
  if (exists(dataDir)) return dataDir
  return null
}

/**
 * 解析 TeleAgent 桌面端可执行文件路径（用于 lifecycle：启动/退出/检测运行）。
 * 与 resolveDesktopApp 分开——后者返回凭据目录（用于 checkDesktopApp），
 * 这里返回 exe 路径（用于 spawn/pgrep）。
 */
export function resolveAppExe({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const override = env.TELEAGENT_APP_PATH?.trim()
  if (override) return exists(override) ? override : null
  if (platform === 'darwin') {
    const home = env.HOME ?? env.HOMEBREW_PREFIX ?? os.homedir()
    const candidates = [
      '/Applications/TeleAgent.app/Contents/MacOS/TeleAgent',
      home && path.join(home, 'Applications', 'TeleAgent.app', 'Contents', 'MacOS', 'TeleAgent'),
    ].filter(Boolean)
    return candidates.find((p) => exists(p)) ?? null
  }
  if (platform !== 'win32') return null
  // Windows：标准安装位置
  const candidates = [
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'TeleAgent', 'TeleAgent.exe'),
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'TeleAgent', 'TeleAgent.exe'),
    ...[env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
      .map((root) => path.win32.join(root, 'TeleAgent', 'TeleAgent.exe')),
    env.USERPROFILE && path.win32.join(env.USERPROFILE, 'AppData', 'Local', 'Programs', 'TeleAgent', 'TeleAgent.exe'),
  ].filter(Boolean)
  return candidates.find((file) => exists(file)) ?? null
}

/** 从 runtimes/.version.json 读版本号（跨平台可靠——TeleAgent 下载内核时写） */
function readVersionJson(home, platform) {
  const paths = platform === 'win32' ? path.win32 : path
  const dataDir = process.env.TELEAI_TA_DEVICE_DATA_DIR?.trim()
    || paths.join(home || os.homedir(), '.local', 'share', 'TeleAgent')
  try {
    const raw = JSON.parse(fs.readFileSync(paths.join(dataDir, 'runtimes', '.version.json'), 'utf8'))
    // superAgentCode 形如 "v3.2.0-release-v3-2-0-20261204162340"
    const m = /v(\d+)\.(\d+)\.(\d+)/.exec(raw.superAgentCode ?? '')
    if (m) return m[0].slice(1)  // 去掉前导 v → "3.2.0"
  } catch { /* 文件不存在或格式不对 */ }
  return null
}

/** 从桌面端 exe 读版本号（macOS Info.plist / Windows exe 元数据） */
function readAppVersion(appExe, platform) {
  try {
    if (platform === 'win32') {
      return execFileSync('powershell', [
        '-NoProfile', '-Command',
        `[Diagnostics.FileVersionInfo]::GetVersionInfo('${appExe}').ProductVersion`,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim()
    }
    // macOS: exe 路径是 .../TeleAgent.app/Contents/MacOS/TeleAgent
    // dirname(dirname(exe)) = .../TeleAgent.app/Contents，plist 就在那一层
    const plist = path.join(path.dirname(path.dirname(appExe)), 'Info.plist')
    return execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print :CFBundleShortVersionString', plist,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim()
  } catch { return null }
}

/** 从版本元数据读版本号（best-effort，不阻塞） */
function readKernelVersion(home, platform) {
  // 优先 runtimes/.version.json（跨平台可靠，JSON 文件）
  const fromJson = readVersionJson(home, platform)
  if (fromJson) return fromJson
  // 回退：桌面端 exe（有版本元数据）
  const appExe = resolveAppExe({ platform })
  if (appExe) {
    const v = readAppVersion(appExe, platform)
    if (v) return v
  }
  // 最后回退：内核二进制（Go 二进制，通常没有版本元数据）
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path
  const dataDir = process.env.TELEAI_TA_DEVICE_DATA_DIR?.trim()
    || paths.join(home || os.homedir(), '.local', 'share', 'TeleAgent')
  const kernelBin = paths.join(dataDir, 'runtimes', 'super-agent-code', 'bin', windows ? 'TeleAgent.exe' : 'TeleAgent')
  try {
    if (windows) {
      return execFileSync('powershell', [
        '-NoProfile', '-Command',
        `[Diagnostics.FileVersionInfo]::GetVersionInfo('${kernelBin}').ProductVersion`,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim()
    }
    return execFileSync('/usr/bin/mdls', [
      '-raw', '-nullMarker', '', '-attr', 'kMDItemVersion', kernelBin,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim()
  } catch { return null }
}

export function checkDesktopApp({
  platform = process.platform, appPath = resolveDesktopApp({ platform }), home = os.homedir(), readVersion,
} = {}) {
  // appPath 是凭据数据目录（不是 exe 路径）——存在即认为已安装登录
  if (!appPath || !fs.existsSync(appPath)) {
    return {
      ok: false, state: 'app_missing', version: null, minVersion: MIN_TELEAGENT_VERSION,
      detail: '未检测到 TeleAgent 凭据目录',
      remedy: `安装 TeleAgent ${MIN_TELEAGENT_VERSION} 或更高版本（${DOWNLOAD_URL}）并登录一次；自定义路径可设置 TELEAGENT_APP_PATH`,
    }
  }

  // 版本号从内核二进制读（best-effort）——服务端会检查版本，过低会拒绝请求
  let version
  try {
    if (readVersion) {
      version = readVersion()
    } else {
      version = readKernelVersion(home, platform)
    }
  } catch { /* 版本读不到就跳过 */ }

  // 版本读不到 → ok=true（不阻塞）；读到了且过低 → ok=false
  if (!version) {
    return { ok: true, state: 'ok', version: null, minVersion: MIN_TELEAGENT_VERSION,
      detail: '凭据目录已检测到（版本号未读取）', remedy: undefined }
  }

  const match = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (!match) {
    return { ok: true, state: 'ok', version: null, minVersion: MIN_TELEAGENT_VERSION,
      detail: '版本号格式未知（可能较新）', remedy: undefined }
  }
  if (match[4] === '0') version = version.replace(/^(\d+\.\d+\.\d+)\.0(?=$|[-+])/, '$1')
  const installed = match.slice(1, 5).map((part) => BigInt(part ?? 0))
  const minimum = [...MIN_TELEAGENT_VERSION.split('.').map(BigInt), 0n]
  const firstDifference = installed.findIndex((part, index) => part !== minimum[index])
  const supported = firstDifference < 0 ? !match[5] : installed[firstDifference] > minimum[firstDifference]
  if (!supported) {
    return { ok: false, state: 'app_version_unsupported', version, minVersion: MIN_TELEAGENT_VERSION,
      detail: `TeleAgent ${version} 低于最低要求 ${MIN_TELEAGENT_VERSION}`,
      remedy: `升级到 TeleAgent ${MIN_TELEAGENT_VERSION} 或更高版本（${DOWNLOAD_URL}）` }
  }
  return { ok: true, state: 'ok', version, minVersion: MIN_TELEAGENT_VERSION,
    detail: `已安装，版本 ${version}`, remedy: undefined }
}
