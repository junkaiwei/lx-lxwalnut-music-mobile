import txUser from '@/utils/musicSdk/tx/user'
import { readQQCookie } from '@/utils/musicSdk/tx/qqCookie'
import { captureQQSession, isCurrentQQSession } from '@/utils/musicSdk/tx/qqSessionAccess'
import {
  setTxLikedSongs,
  setTxSubscribedAlbums,
  setTxSubscribedPlaylists,
} from '@/store/user/action'
import { devLog } from '@/utils/log'

let account = ''
let lastStartedVersion = -1

export const refreshQQUserData = () => {
  const snapshot = captureQQSession()
  // A rotated cookie can recover a failed initial load without changing accounts.
  if (snapshot.version === lastStartedVersion) return
  lastStartedVersion = snapshot.version
  const { kind, musicid } = readQQCookie(snapshot.cookie)
  const nextAccount = musicid ? `${kind}:${musicid}` : ''
  if (nextAccount !== account) {
    account = nextAccount
    setTxLikedSongs([])
    setTxSubscribedAlbums([])
    setTxSubscribedPlaylists([])
  }
  if (!snapshot.cookie) return

  const failed = (scope: string) => {
    if (isCurrentQQSession(snapshot))
      devLog(`ACCOUNT data_refresh platform=tx scope=${scope} result=failed`)
  }
  void (async () => {
    const mids: string[] = []
    let page = 1
    while (isCurrentQQSession(snapshot)) {
      const result = await txUser.getFavSongs(page++, 100)
      mids.push(...(result.list ?? []).map((song: { mid: string }) => song.mid))
      if (!result.hasMore) {
        if (isCurrentQQSession(snapshot)) setTxLikedSongs(mids)
        return
      }
    }
  })().catch(() => failed('liked_songs'))
  void txUser
    .getAllFavAlbums()
    .then((albums) => {
      if (isCurrentQQSession(snapshot)) setTxSubscribedAlbums(albums)
    })
    .catch(() => failed('albums'))
  void txUser
    .getUserPlaylists()
    .then((playlists) => {
      if (!isCurrentQQSession(snapshot)) return
      setTxSubscribedPlaylists(
        playlists.map((p: any) => ({
          id: `tx__${p.id}`,
          name: p.name,
          cover: p.cover,
          songCount: p.songCount,
          creator: { nickname: 'QQ音乐' },
          dirid: p.dirid,
          tid: p.tid,
          desc: p.desc,
          isFavorites: p.isFavorites,
          isCollected: p.isCollected,
        }))
      )
    })
    .catch(() => failed('playlists'))
}
