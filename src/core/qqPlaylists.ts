import { setTxSubscribedPlaylists } from '@/store/user/action'
import userState, { type TxPlaylistInfo } from '@/store/user/state'
import txUser from '@/utils/musicSdk/tx/user'
import { captureQQSession, isCurrentQQAccount } from '@/utils/musicSdk/tx/qqSessionAccess'

const forStore = (playlists: TxPlaylistInfo[]) =>
  playlists.map((p) => ({ ...p, id: `tx__${p.id}` }))

export const refreshQQCreatedPlaylists = async (snapshot = captureQQSession()) => {
  const created = await txUser.getUserPlaylists()
  if (!isCurrentQQAccount(snapshot)) return
  const collected = userState.tx_subscribed_playlists.filter((p) => p.isCollected)
  setTxSubscribedPlaylists([...forStore(created), ...collected])
}

const getQQCollectedPlaylists = async (snapshot: ReturnType<typeof captureQQSession>) => {
  const size = 200
  const collected: TxPlaylistInfo[] = []
  for (let page = 1; isCurrentQQAccount(snapshot); page++) {
    const { list, hasMore, total } = await txUser.getFavPlaylists(page, size)
    collected.push(...list)
    if (!hasMore && page * size >= total) break
    if (!list.length) throw new Error('获取收藏歌单失败')
  }
  return collected
}

export const refreshQQPlaylists = async (snapshot = captureQQSession()) => {
  if (!isCurrentQQAccount(snapshot)) return
  const [created, collected] = await Promise.all([
    txUser.getUserPlaylists(),
    getQQCollectedPlaylists(snapshot),
  ])
  if (!isCurrentQQAccount(snapshot)) return
  const playlists = forStore([...created, ...collected])
  setTxSubscribedPlaylists(playlists)
  return playlists
}
