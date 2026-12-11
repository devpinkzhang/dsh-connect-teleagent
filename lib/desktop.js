import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const MIN_TELEAGENT_VERSION = '2.7.1'
const DOWNLOAD_URL = 'https://www.teleai.com.cn/product/TeleAgent'

/**
 * 解析 TeleAgent 凭据目录（不找可执行文件——trae 同款思路）。
 *
 * 凭据目录路径由 Electron/XDG 框架决定，不随 app 安装位置变化：
 *   macOS:   ~/Library/Application Support/TeleAgent
 *   Windows: %USERPROFILE%/.local/share/TeleAgent
 *   Linux:   ~/.local/share/TeleAgent
 *
 * 直接检查该目录是否存在——存在即认为 TeleAgent 已安装并登录过。
 * 版本号是 best-effort（找不到 exe 就跳过版本检查，不阻塞使用）。
 */
export function resolveDesktopApp({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const override = env.TELEAGENT_APP_PATH?.trim()
  if (override) return exists(override) ? override : null

  const home = env.USERPROFILE || env.HOME || os.homedir()
  const paths = platform === 'win32' ? path.win32 : path
  // 凭据数据目录（XDG 标准，Electron 框架决定，不随安装位置变化）
  const dataDir = env.TELEAI_TA_DEVICE_DATA_DIR?.trim()
    || (platform === 'win32'
      ? paths.join(home, '.local', 'share', 'TeleAgent')
      : paths.join(home, '.local', 'share', 'TeleAgent'))

  // 凭据目录存在 → TeleAgent 已安装并登录过
  if (exists(dataDir)) return dataDir
  return null
}

export function checkDesktopApp({
  platform = process.platform, appPath = resolveDesktopApp({ platform }), readVersion,
} = {}) {
  // appPath 是凭据数据目录（不是 exe 路径）——存在即认为已安装登录
  if (!appPath || !fs.existsSync(appPath)) {
    return {
      ok: false, state: 'app_missing', version: null, minVersion: MIN_TELEAGENT_VERSION,
      detail: '未检测到 TeleAgent 凭据目录',
      remedy: `安装 TeleAgent ${MIN_TELEAGENT_VERSION} 或更高版本（${DOWNLOAD_URL}）并登录一次；自定义路径可设置 TELEAGENT_APP_PATH`,
    }
  }

  // 版本号 best-effort：找不到 exe 路径就跳过版本检查，不阻塞使用
  // （trae 同款——不依赖可执行文件，凭据目录存在即可用）
  return {
    ok: true, state: 'ok', version: null, minVersion: MIN_TELEAGENT_VERSION,
    detail: '凭据目录已检测到',
    remedy: undefined,
  }
}
