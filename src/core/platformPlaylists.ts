import {
  setKgLikedSongs,
  setKgSubscribedPlaylists,
  setTxLikedSongs,
  setTxSubscribedAlbums,
  removeTxSubscribedPlaylist,
  setTxSubscribedPlaylists,
  setWyFollowedArtists,
  setWyLikedSongs,
  setWySubscribedAlbums,
  setWySubscribedPlaylists,
  setWyUid,
  setWyVipType,
} from '@/store/user/action'
import { resetPlatformPlaylistDetail } from '@/core/songlist'
import userState, { type TxPlaylistInfo } from '@/store/user/state'
import wyUser from '@/utils/musicSdk/wy/user'
import txUser from '@/utils/musicSdk/tx/user'
import {
  getPlaylistSongs,
  getUserPlaylists as getKgUserPlaylists,
  subscribePlaylist as kgCreatePlaylist,
  unsubscribePlaylist as kgDeletePlaylist,
} from '@/utils/musicSdk/kg/utils/api'
import {
  capturePlaylistAccount,
  isCurrentPlaylistAccount,
  type PlaylistAccount,
} from './platformPlaylistSession'
import {
  createPlaylistRequests,
  playlistRequests,
  type PlaylistPlatform,
} from './platformPlaylistRequests'

export const playlistPlatformName = {
  wy: 'source_real_wy',
  tx: 'source_real_tx',
  kg: 'source_real_kg',
} as const

const platforms: PlaylistPlatform[] = ['wy', 'tx', 'kg']
const extras = createPlaylistRequests()
const loadedLikes = new Map<PlaylistPlatform, number>()
const cookieKeys = {
  wy: 'common.wy_cookie',
  tx: 'common.tx_cookie',
  kg: 'common.kg_cookie',
} as const

export const observePlatformPlaylistAccounts = () => {
  const versions = new Map(
    platforms.map((source) => [source, capturePlaylistAccount(source).version])
  )
  global.state_event.on('configUpdated', (keys: Array<keyof LX.AppSetting>) => {
    for (const source of platforms) {
      if (!keys.includes(cookieKeys[source])) continue
      const { version } = capturePlaylistAccount(source)
      const previous = versions.get(source)!
      if (previous === version) continue
      versions.set(source, version)
      playlistRequests.invalidate(source, previous)
      extras.invalidate(source, previous)
      loadedLikes.delete(source)
      resetPlatformPlaylistDetail(source)
      switch (source) {
        case 'wy':
          setWyUid('')
          setWyVipType(0)
          setWyLikedSongs([])
          setWyFollowedArtists([])
          setWySubscribedAlbums([])
          setWySubscribedPlaylists([])
          break
        case 'tx':
          setTxLikedSongs([])
          setTxSubscribedAlbums([])
          setTxSubscribedPlaylists([])
          break
        case 'kg':
          setKgLikedSongs([])
          setKgSubscribedPlaylists([])
          break
      }
    }
  })
}

const getQQCollectedPlaylists = async (isFresh: () => boolean) => {
  const size = 30
  const collected = new Map<string, TxPlaylistInfo>()
  for (let page = 1; isFresh(); page++) {
    const { list, hasMore, total } = await txUser.getFavPlaylists(page, size)
    const before = collected.size
    for (const entry of list as TxPlaylistInfo[]) collected.set(entry.id, entry)
    if (!hasMore && !(collected.size < total)) break
    if (collected.size === before) throw new Error('获取收藏歌单失败')
  }
  return [...collected.values()]
}

export const refreshPlatformPlaylists = (
  source: PlaylistPlatform,
  account = capturePlaylistAccount(source)
) => {
  if (!account.cookie) return Promise.resolve()
  return playlistRequests.refresh(
    source,
    account.version,
    () => isCurrentPlaylistAccount(account),
    async (isFresh) => {
      const { cookie } = capturePlaylistAccount(source)
      switch (source) {
        case 'wy': {
          const uid = await wyUser.getUid(cookie)
          if (!uid || !isFresh()) return
          const lists = await wyUser.getUserPlaylists(uid, capturePlaylistAccount(source).cookie)
          return () => {
            setWyUid(uid)
            setWySubscribedPlaylists(lists)
          }
        }
        case 'tx': {
          const [created, collected] = await Promise.all([
            txUser.getUserPlaylists() as Promise<TxPlaylistInfo[]>,
            getQQCollectedPlaylists(isFresh),
          ])
          const lists = [...created, ...collected].map((p) => ({ ...p, id: 'tx__' + p.id }))
          return () => setTxSubscribedPlaylists(lists)
        }
        case 'kg': {
          const result = await getKgUserPlaylists(cookie)
          if (!result.success || !result.data) throw new Error(result.message)
          const lists = [...result.data.createdList, ...result.data.collectedList].map((p) => ({
            ...p,
            id: p.id || 'kg_' + p.listid,
          }))
          return () => setKgSubscribedPlaylists(lists)
        }
      }
    },
    (apply) => apply?.()
  )
}

export const refreshPlatformExtras = (
  source: PlaylistPlatform,
  account = capturePlaylistAccount(source)
) => {
  if (!account.cookie) return Promise.resolve()
  return extras.refresh(
    source,
    account.version,
    () => isCurrentPlaylistAccount(account),
    async (isFresh) => {
      const { cookie } = capturePlaylistAccount(source)
      if (source === 'wy') {
        const uid = await wyUser.getUid(cookie)
        if (!isFresh()) return
        const [likes, artists, albums] = await Promise.allSettled([
          wyUser.getLikedSongList(uid, cookie),
          wyUser.getAllSublist(),
          wyUser.getAllSubAlbumList(),
        ])
        return () => {
          setWyUid(uid)
          if (likes.status === 'fulfilled') {
            loadedLikes.set(source, account.version)
            setWyLikedSongs(likes.value)
          }
          if (artists.status === 'fulfilled') setWyFollowedArtists(artists.value)
          if (albums.status === 'fulfilled') setWySubscribedAlbums(albums.value)
        }
      }
      if (source === 'tx') {
        const [likes, albums] = await Promise.allSettled([
          (async () => {
            const mids: string[] = []
            for (let page = 1; isFresh(); page++) {
              const { list, hasMore } = await txUser.getFavSongs(page, 100)
              mids.push(...list.map((song: { mid: string }) => song.mid))
              if (!hasMore) break
              if (!list.length) throw new Error('获取喜欢歌曲失败')
            }
            return mids
          })(),
          txUser.getAllFavAlbums(),
        ])
        return () => {
          if (likes.status === 'fulfilled') {
            loadedLikes.set(source, account.version)
            setTxLikedSongs(likes.value)
          }
          if (albums.status === 'fulfilled') setTxSubscribedAlbums(albums.value)
        }
      }

      const favorite = userState.kg_subscribed_playlists.find((p) => p.isFavorites)
      const ids: string[] = []
      if (favorite) {
        const size = 500
        for (let page = 1; isFresh(); page++) {
          const result = await getPlaylistSongs(cookie, String(favorite.id), page, size)
          if (!result.success || !result.data) throw new Error(result.message)
          const { list } = result.data
          for (const song of list) {
            const id = song.hash || song.songmid || song.audio_id
            if (id) ids.push(String(id))
          }
          if (list.length < size) break
        }
      }
      return () => {
        loadedLikes.set(source, account.version)
        setKgLikedSongs(ids)
      }
    },
    (apply) => apply?.()
  )
}

export const refreshPlatformLibrary = (source: PlaylistPlatform) => {
  const account = capturePlaylistAccount(source)
  const playlists = refreshPlatformPlaylists(source, account)
  const auxiliary =
    source === 'kg'
      ? playlists.then(() => refreshPlatformExtras(source, account))
      : refreshPlatformExtras(source, account)
  return Promise.all([playlists, auxiliary])
}

export const ensurePlatformLikes = async (account: PlaylistAccount) => {
  const { source, version } = account
  if (loadedLikes.get(source) !== version) {
    if (source === 'kg') await refreshPlatformPlaylists(source, account)
    await refreshPlatformExtras(source, account)
  }
  if (!isCurrentPlaylistAccount(account)) return false
  if (loadedLikes.get(source) !== version) throw new Error('无法读取当前账号的喜欢歌曲')
  return true
}

export const commitPlaylistWrite = (account: PlaylistAccount, apply?: () => void) => {
  if (!isCurrentPlaylistAccount(account)) return false
  playlistRequests.invalidate(account.source, account.version)
  apply?.()
  return true
}

export const removePlatformPlaylistFromStore = (
  source: PlaylistPlatform,
  id: string | number,
  isCollected: boolean
) => {
  const key = String(id).replace(/^tx__/, '')
  switch (source) {
    case 'wy':
      setWySubscribedPlaylists(
        userState.wy_subscribed_playlists.filter((p) => String(p.id) !== key)
      )
      break
    case 'tx':
      removeTxSubscribedPlaylist(key, isCollected)
      break
    case 'kg':
      setKgSubscribedPlaylists(
        userState.kg_subscribed_playlists.filter((p) => String(p.id) !== key)
      )
      break
  }
}

export const createPlatformPlaylist = async (
  account: PlaylistAccount,
  name: string,
  onRefreshError: (error: unknown) => void
) => {
  if (!isCurrentPlaylistAccount(account)) return false
  const { source } = account
  if (source === 'wy') {
    await wyUser.createPlaylist(name)
  } else if (source === 'tx') {
    await txUser.createPlaylist(name)
  } else {
    const { cookie } = capturePlaylistAccount(source)
    const userid = Number(/(?:^|;\s*)(?:userid|KugooID)=([^;]+)/.exec(cookie)?.[1] ?? 0)
    if (!userid) throw new Error('酷狗 Cookie 缺少用户 ID')
    const result = await kgCreatePlaylist(cookie, {
      name,
      list_create_userid: userid,
      list_create_listid: Date.now(),
      type: 0,
    })
    if (!result.success) throw new Error(result.message)
  }
  if (!commitPlaylistWrite(account)) return false
  void refreshPlatformPlaylists(source, account).catch((error) => {
    if (isCurrentPlaylistAccount(account)) onRefreshError(error)
  })
  return true
}

export const deletePlatformPlaylist = async (
  account: PlaylistAccount,
  entry: { id: string | number; dirid?: number; listid?: number },
  collected: boolean
) => {
  if (!isCurrentPlaylistAccount(account)) return false
  const { source } = account
  const id = String(entry.id).replace(/^tx__/, '')
  if (source === 'wy') {
    if (collected) await wyUser.subPlaylist(id, false)
    else await wyUser.deletePlaylist(id)
  } else if (source === 'tx') {
    if (collected) await txUser.favPlaylist(id, false)
    else {
      const dirid = Number(entry.dirid)
      if (!Number.isFinite(dirid) || dirid <= 0) throw new Error('歌单缺少 QQ 目录 ID')
      await txUser.deletePlaylist(dirid)
    }
  } else {
    const result = await kgDeletePlaylist(
      capturePlaylistAccount(source).cookie,
      Number(entry.listid)
    )
    if (!result.success) throw new Error(result.message)
  }
  return commitPlaylistWrite(account, () => removePlatformPlaylistFromStore(source, id, collected))
}
