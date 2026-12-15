import { stringMd5 } from 'react-native-quick-md5'
import { getData, saveData } from '@/plugins/storage'
import settingState from '@/store/setting/state'
import { downloadFile } from '@/utils/webdav'
import {
  parsePlatformPlaylistPreferences,
  PLATFORM_PLAYLIST_PREFERENCES_FILE,
  type PlatformPlaylistPreferences,
} from './platformPlaylistPreferences'

export interface CachedPlatformPlaylistPreferences {
  restoredAt: number
  preferences: PlatformPlaylistPreferences
}

const getConfig = () => {
  const setting = settingState.setting
  const url = setting['sync.webdav.url']
  const username = setting['sync.webdav.username']
  const password = setting['sync.webdav.password']
  const folder = '/' + (setting['sync.webdav.path'] || '/LX_Music/').replace(/^\/+|\/+$/g, '')
  if (!url || !username) return null
  const path = (folder === '/' ? '' : folder) + '/' + PLATFORM_PLAYLIST_PREFERENCES_FILE
  const key = '@lx_platform_playlist_preferences_' + stringMd5(JSON.stringify([url, username, path]))
  return { key, path, password }
}

export const getCachedPlatformPlaylistPreferences = async () => {
  const config = getConfig()
  if (!config) return null
  const snapshot = await getData<CachedPlatformPlaylistPreferences>(config.key)
  if (!snapshot || !Number.isFinite(snapshot.restoredAt)) return null
  if (config.key !== getConfig()?.key) return null
  return {
    restoredAt: snapshot.restoredAt,
    preferences: parsePlatformPlaylistPreferences(snapshot.preferences),
  }
}

export const restorePlatformPlaylistPreferences = async (): Promise<
  | { status: 'restored'; snapshot: CachedPlatformPlaylistPreferences }
  | { status: 'missing' | 'invalid' | 'disabled' | 'changed' }
> => {
  const config = getConfig()
  if (!config) return { status: 'disabled' }
  const isCurrent = () => {
    const next = getConfig()
    return config.key === next?.key && config.password === next.password
  }
  const text = await downloadFile(config.path)
  if (!isCurrent()) return { status: 'changed' }
  if (text == null) return { status: 'missing' }
  let preferences: PlatformPlaylistPreferences
  try {
    preferences = parsePlatformPlaylistPreferences(text)
  } catch {
    return { status: 'invalid' }
  }
  const snapshot = { restoredAt: Date.now(), preferences }
  await saveData(config.key, snapshot)
  return isCurrent() ? { status: 'restored', snapshot } : { status: 'changed' }
}
