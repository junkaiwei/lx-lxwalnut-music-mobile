import { playlistRequests } from '@/core/platformPlaylistRequests'
/**
 * QQ Music user API module
 * Based on QQMusicApi-source project implementation
 * Used to fetch user playlists, collected playlists, collected music, etc.
 */

import { httpFetch } from '../../request'
import { zzcSign } from './utils/crypto'
import { log as errorLog } from '@/utils/log'
import { txLog } from '@/utils/log'
import { extractAccountInfo } from '@/utils/accountInfo'
import { buildQQComm, createQQDevice, getQQQimei, parseQQCookieCredential } from './login'
import {
  getQQCookieValue as getCookieValue,
  normalizeQQAccountId,
  QQAuthenticationError,
  readQQCookie,
} from './qqCookie'
import {
  captureQQSession,
  hasQQAuthenticationRejection,
  isCurrentQQAccount,
  isCurrentQQSession,
  withQQBusinessAuth,
} from './qqSessionAccess'
import { postQQAuth } from './qqAuthRequest'
import musicSearch from './musicSearch'
import type { TxSearchFixInfo } from '@/utils/txSongMetaFix'
import { rememberQQTrackId } from './qqTrackIdentity'

const TX_API_HOST = 'c.y.qq.com'
/*
  Song-count normalization shared with the wy/kg mappers: first POSITIVE candidate wins.
  A plain `||` chain stops at a truthy string such as "0" and hands a fake zero (typed as
  number) to the caller, which no display-side fallback can recover from.
*/
const SONG_COUNT_KEYS = [
  'song_cnt',
  'songCount',
  'songNum',
  'songnum',
  'music_num',
  'count',
] as const
const pickSongCount = (source: any): number => {
  for (const key of SONG_COUNT_KEYS) {
    const value = Number(source?.[key])
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}
const buildAuthComm = (cookie: string, base: Record<string, unknown> = {}) => {
  const credential = parseQQCookieCredential(cookie)
  const comm: Record<string, unknown> = { ct: 24, cv: 1800, ...base }
  if (credential) {
    comm.qq = String(credential.musicid)
    comm.authst = credential.musickey
    comm.tmeLoginType = credential.legacyLoginType
  }
  return comm
}

const hash33 = (value: string) => {
  let hash = 5381
  for (let index = 0; index < value.length; index++) hash += (hash << 5) + value.charCodeAt(index)
  return hash & 0x7fffffff
}

const TX_MUSIC_U_FCG = 'https://u.y.qq.com/cgi-bin/musics.fcg'

interface QQJsonResponse {
  statusCode: number
  body: any
}
const receiveQQJson = (response: Promise<unknown>) => response as Promise<QQJsonResponse>

const positiveWireId = (value: unknown) => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

type PlaylistWriteMethod = 'AddSonglist' | 'DelSonglist'
type PlaylistTarget = { dirId: number; tid: number }
type WriteTrack = { mid: string; songId: number; fix?: TxSearchFixInfo }

export default {
  /**
   * Extract uin from Cookie
   * Supports QQ login (uin=xxx) and WeChat login (wxUin=xxx or wxuin=xxx)
   */
  extractUin(cookie: string): string | null {
    return readQQCookie(cookie).musicid || getCookieValue(cookie, 'euin') || null
  },

  async getUserInfo(
    cookie = captureQQSession().cookie,
    mode: 'profile' | 'renewed-key' = 'profile'
  ): Promise<{ name: string; avatar: string; uin: string }> {
    const { kind, loginType, musicid, musickey, skey } = readQQCookie(cookie)
    if (!musicid || (!musickey && !skey)) throw new Error('QQ音乐凭证不完整')

    if (musickey && (!skey || mode === 'renewed-key')) {
      const native = kind === 'phone'
      // Upstream vip_login_base uses type 1 for MusicKey verification.
      const device = native ? createQQDevice() : undefined
      const comm = device
        ? buildQQComm(device, await getQQQimei(device), { musicid, musickey, loginType: 1 })
        : { ...buildAuthComm(cookie), uin: musicid, cv: 0, format: 'json', tmeLoginType: loginType }
      const payload = {
        comm,
        req_0: native
          ? { module: 'VipLogin.VipLoginInter', method: 'vip_login_base', param: {} }
          : { module: 'music.UserInfo.userInfoServer', method: 'GetLoginUserInfo', param: {} },
      }
      let requestBody = JSON.stringify(payload)
      if (!native && /^\d+$/.test(musicid)) {
        requestBody = JSON.stringify({ ...payload, comm: { ...comm, uin: 0 } }).replace(
          '"uin":0',
          `"uin":${musicid}`
        )
      }
      const sign = native ? await zzcSign(requestBody) : undefined
      const query = sign ? `?sign=${encodeURIComponent(sign)}&_=${Date.now()}` : ''
      const { body, statusCode } = await postQQAuth(cookie, requestBody, query)
      if (statusCode === 200 && hasQQAuthenticationRejection(body))
        throw new QQAuthenticationError()
      const data = body?.req_0?.data
      const ownInfo = native ? data : data?.info
      if (
        statusCode !== 200 ||
        body?.code !== 0 ||
        body?.req_0?.code !== 0 ||
        (!native && (
          !ownInfo ||
          typeof ownInfo !== 'object' ||
          Array.isArray(ownInfo) ||
          !Object.keys(ownInfo).length
        ))
      ) {
        throw new Error('QQ音乐用户信息验证失败')
      }
      const info = extractAccountInfo(ownInfo ?? {})
      let nickname = typeof ownInfo?.nick === 'string' ? ownInfo.nick.trim() : info.name
      let avatar = info.avatar
      const suppliedId = ownInfo?.str_musicid ?? ownInfo?.uin ?? ownInfo?.musicid
      const returnedId = typeof suppliedId === 'string' || Number.isSafeInteger(suppliedId)
        ? normalizeQQAccountId(String(suppliedId).trim())
        : ''
      if (!native && suppliedId != null && !returnedId) throw new Error('QQ音乐用户信息验证失败')
      if (
        /^\d+$/.test(returnedId) &&
        returnedId !== musicid &&
        kind !== 'wechat'
      ) {
        throw new QQAuthenticationError()
      }
      if (!native && !returnedId && !nickname) throw new Error('QQ音乐用户信息验证失败')
      if (native && mode === 'profile' && (!nickname || !avatar)) {
        try {
          const homepage = {
            comm,
            req_0: {
              module: 'music.UnifiedHomepage.UnifiedHomepageSrv',
              method: 'GetHomepageHeader',
              param: { uin: this.extractEuin(cookie) || musicid, IsQueryTabDetail: 1 },
            },
          }
          const homepageSign = await zzcSign(JSON.stringify(homepage))
          const response = await receiveQQJson(httpFetch(TX_MUSIC_U_FCG, {
            method: 'post',
            params: { sign: homepageSign, _: String(Date.now()) },
            headers: { Cookie: cookie },
            body: homepage,
          }).promise)
          const base = response.body?.req_0?.data?.Info?.BaseInfo
          if (response.statusCode === 200 && response.body?.code === 0 && response.body?.req_0?.code === 0) {
            if (typeof base?.Name === 'string' && base.Name.trim()) nickname = base.Name
            if (typeof base?.Avatar === 'string' && base.Avatar.trim()) avatar = base.Avatar
          }
        } catch {
          txLog?.warn('user_profile_fetch_failed method=GetHomepageHeader action=keep_default')
        }
      }
      return {
        name: nickname || `QQ音乐用户 ${musicid}`,
        avatar:
          avatar ||
          (kind !== 'wechat' && /^\d+$/.test(musicid)
            ? `https://q1.qlogo.cn/g?b=qq&nk=${musicid}&s=640`
            : ''),
        uin: musicid,
      }
    }

    // Preserve the original skey-first profile route, including mixed Web cookies.
    const { body, statusCode } = await receiveQQJson(
      httpFetch(`https://${TX_API_HOST}/rsc/fcgi-bin/fcg_get_profile_homepage.fcg`, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Referer: 'https://y.qq.com/',
          Cookie: cookie,
          Accept: 'application/json',
        },
        params: {
          g_tk: String(hash33(skey)),
          format: 'json',
          inCharset: 'utf-8',
          outCharset: 'utf-8',
          notice: '0',
          cid: '205360838',
          needNewCode: '0',
          loginUin: musicid,
          hostUin: '0',
          userid: musicid,
          reqfrom: '1',
        },
      }).promise
    )
    if (statusCode === 200 && hasQQAuthenticationRejection(body)) throw new QQAuthenticationError()
    const info = extractAccountInfo(body)
    if (statusCode !== 200 || body?.code !== 0) {
      throw new Error('QQ音乐用户信息验证失败')
    }
    return {
      name: info.name || `QQ音乐用户 ${musicid}`,
      avatar: info.avatar || (/^\d+$/.test(musicid) ? `https://q1.qlogo.cn/g?b=qq&nk=${musicid}&s=640` : ''),
      uin: musicid,
    }
  },

  /**
   * Get user-created playlists
   * Including self-created playlists and "My Favorites" collection
   */
  async getUserPlaylists(retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    const musickeyCred = parseQQCookieCredential(cookie)
    const hasSkey = Boolean(getCookieValue(cookie, 'skey') || getCookieValue(cookie, 'p_skey'))
    if (musickeyCred && !hasSkey) {
      return this.getCreatedPlaylists(retryNum)
    }

    try {
      const uin = this.extractUin(cookie)
      if (!uin) {
        throw new Error('Cookie中未找到uin')
      }

      const size = 200
      const entries = new Map()
      let offset = 0
      for (;;) {
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        const bodyData =
          'hostUin=0&hostuin=' +
          uin +
          '&sin=' +
          offset +
          '&size=' +
          size +
          '&g_tk=5381&loginUin=' +
          uin +
          '&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0'
        const { body } = await withQQBusinessAuth(
          captureQQSession(),
          true,
          async (currentCookie) =>
            receiveQQJson(
              httpFetch(`https://${TX_API_HOST}/rsc/fcgi-bin/fcg_user_created_diss`, {
                method: 'POST',
                headers: {
                  'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                  Referer: 'https://y.qq.com/portal/profile.html',
                  Cookie: currentCookie,
                  'Content-Type': 'application/x-www-form-urlencoded',
                  Accept: 'application/json',
                },
                body: bodyData,
              }).promise
            ),
          (response) => response.statusCode === 200 && hasQQAuthenticationRejection(response.body)
        )
        const data = body?.data
        const page =
          data?.diss_list ?? data?.disslist ?? (data?.hostname && offset === 0 ? [] : null)
        if (!Array.isArray(page)) throw new Error('获取用户歌单失败')
        const before = entries.size
        for (const diss of page) entries.set(String(diss.dissid || diss.tid || diss.id), diss)
        offset += page.length
        const total = Number(data?.total ?? data?.totalnum ?? 0)
        if (!data?.hasmore && !(total > offset) && page.length < size) break
        if (entries.size === before) throw new Error('获取完整 QQ 自建歌单失败')
      }
      const dissList = [...entries.values()]

      const excludeDirids = [202, 205, 206]
      const filteredCreatedList = dissList.filter(
        (diss: any) => !excludeDirids.includes(diss.dirid)
      )

      const createdPlaylists = filteredCreatedList.map((diss: any) => {
        let cover = diss.disslogo || diss.diss_cover || diss.cover || ''
        if (diss.dirid === 201) {
          cover =
            cover && cover !== '?n=1'
              ? cover
              : 'https://y.gtimg.cn/mediastyle/yqq/img/icon_favorite.png'
        }
        return {
          id: String(diss.dissid || diss.tid || diss.id),
          tid: diss.dissid || diss.tid || diss.id,
          dirid: diss.dirid,
          name: diss.dissname || diss.diss_name || diss.title || '未知歌单',
          cover: cover,
          songCount: pickSongCount(diss),
          desc: diss.dissdesc || diss.desc || '',
          isFavorites: diss.dirid === 201,
          isCollected: false,
        }
      })

      return createdPlaylists
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getUserPlaylists(retryNum + 1)
      } else {
        throw error
      }
    }
  },

  /**
   * Get playlist detail (including song list)
   */
  async getPlaylistDetail(disstid: string, retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const bodyData = `type=1&utf8=1&disstid=${disstid}&loginUin=0&hostUin=0&format=json&inCharset=utf8`

      const { body } = await withQQBusinessAuth(
        snapshot,
        true,
        (currentCookie) =>
          receiveQQJson(
            httpFetch(`https://${TX_API_HOST}/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg`, {
              method: 'POST',
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                Referer: 'https://y.qq.com/n/yqq/playlist',
                Cookie: currentCookie,
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
              },
              body: bodyData,
            }).promise
          ),
        (response) => response.statusCode === 200 && hasQQAuthenticationRejection(response.body)
      )

      if (!body.cdlist || !body.cdlist[0]) {
        throw new Error('获取歌单详情失败')
      }

      const playlist = body.cdlist[0]

      return {
        id: playlist.dissid || disstid,
        songCount: playlist.songnum ?? playlist.song_cnt ?? playlist.total_song_num,
        name: playlist.dissname || playlist.title || '未知歌单',
        cover: playlist.logo || playlist.cover || '',
        desc: playlist.desc || '',
        creator: {
          name: playlist.nick || playlist.creator?.name || '',
          avatar: playlist.creator?.avatar || '',
        },
        songs: (playlist.songlist || []).map((song: any) => ({
          id: song.songid || song.id,
          name: song.title || song.songname || song.name || '',
          artists: (song.singer || []).map((s: any) => ({
            id: s.id || '',
            name: s.name || '',
          })),
          album: {
            id: song.albumid || song.album?.id || '',
            name: song.albumname || song.album?.name || '',
          },
          strMediaMid: song.strMediaMid || song.media_mid || '',
          songmid: song.songmid || song.mid || '',
          interval: song.interval || 0,
        })),
      }
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getPlaylistDetail(disstid, retryNum + 1)
      } else {
        throw error
      }
    }
  },

  async resolvePlaylistWriteTarget(listId: string, snapshot: ReturnType<typeof captureQQSession>): Promise<PlaylistTarget> {
    if (readQQCookie(snapshot.cookie).identityConflict) {
      throw new Error('QQ音乐凭证中的账号标识冲突，请重新登录后再写入歌单')
    }
    const playlists = await this.getUserPlaylists()
    if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
    const target = playlists.find(
      (entry: any) => !entry.isCollected && (String(entry.id) === listId || String(entry.tid) === listId)
    )
    const dirId = positiveWireId(target?.dirid)
    const tid = positiveWireId(target?.tid ?? target?.id)
    if (!dirId || !tid) throw new Error('无法确认此 QQ 歌单属于当前账号，未写入')
    return { dirId, tid }
  },

  async resolvePlaylistWriteTracks(
    songMids: string[],
    snapshot: ReturnType<typeof captureQQSession>,
    songMeta?: Record<string, { name: string; singer: string }>
  ) {
    const tracks: WriteTrack[] = []
    const failedMids: string[] = []
    const seen = new Set<number>()
    const candidates: Array<{ oldMid: string; fix: TxSearchFixInfo }> = []
    const resolvedMids = new Set<string>()
    for (const value of songMids) {
      const mid = value.trim()
      if (mid && resolvedMids.has(mid)) continue
      if (mid) resolvedMids.add(mid)
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      let songId: number | undefined
      let fix: TxSearchFixInfo | undefined
      if (/^\d+$/.test(mid)) {
        songId = positiveWireId(mid)
      } else if (mid) {
        songId = positiveWireId(await this.getSongIdByMid(mid))
        const meta = songMeta?.[mid]
        if (!songId && meta?.name) {
          const candidate = await this.searchSongIdByName(meta.name, meta.singer)
          if (candidate?.songmid === mid) {
            songId = positiveWireId(candidate.songId)
            fix = candidate
          } else if (candidate) {
            // A title/artist match can be another recording; it is a suggestion, not a write target.
            candidates.push({ oldMid: mid, fix: candidate })
          }
        }
      }
      if (!songId) {
        failedMids.push(mid)
      } else if (!seen.has(songId)) {
        seen.add(songId)
        tracks.push({ mid, songId, fix })
      }
    }
    return { tracks, failedMids, candidates }
  },

  async confirmPlaylistBatch(
    method: PlaylistWriteMethod,
    tid: number,
    batch: WriteTrack[],
    snapshot: ReturnType<typeof captureQQSession>
  ) {
    try {
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      const detail = await this.getPlaylistDetail(String(tid))
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      if (String(detail.id) !== String(tid) || !Array.isArray(detail.songs)) return false
      const ids = new Set(detail.songs.map((entry: any) => positiveWireId(entry.id)))
      if (method === 'AddSonglist') return batch.every((track) => ids.has(track.songId))
      // Absence is evidence only when the service reported the complete list.
      return (
        detail.songCount != null && Number(detail.songCount) === detail.songs.length &&
        !ids.has(undefined) &&
        batch.every((track) => !ids.has(track.songId))
      )
    } catch {
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      return false
    }
  },

  async confirmLikedPlaylistBatch(
    method: PlaylistWriteMethod,
    batch: WriteTrack[],
    snapshot: ReturnType<typeof captureQQSession>
  ) {
    const pageSize = 100
    const ids = new Set<number>()
    let total: number | undefined
    try {
      for (let page = 1; page <= 1000; page++) {
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        const result = await this.getFavSongs(page, pageSize)
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        if (!Array.isArray(result.list) || result.readbackTotal === undefined) return false
        if (total !== undefined && total !== result.readbackTotal) return false
        total = result.readbackTotal as number
        for (const song of result.list) {
          const id = positiveWireId(song.id)
          if (!id || ids.has(id)) return false
          ids.add(id)
        }
        if (ids.size > total || result.list.length > pageSize) return false
        if (method === 'AddSonglist' && batch.every(track => ids.has(track.songId))) return true
        if (ids.size === total) {
          return method === 'DelSonglist' && batch.every(track => !ids.has(track.songId))
        }
        if (result.list.length !== pageSize) return false
      }
    } catch {
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
    }
    return false
  },

  async writePlaylistTracks(
    method: PlaylistWriteMethod,
    listId: string,
    songMids: string[],
    songMeta?: Record<string, { name: string; singer: string }>
  ) {
    const snapshot = captureQQSession()
    if (!snapshot.cookie) throw new Error('未设置QQ音乐Cookie')
    const target = await this.resolvePlaylistWriteTarget(listId, snapshot)
    const { tracks, failedMids, candidates } = await this.resolvePlaylistWriteTracks(
      songMids,
      snapshot,
      songMeta
    )
    const adding = method === 'AddSonglist'
    const label = adding ? '添加歌曲' : '删除歌曲'
    if (!tracks.length) throw new Error(adding ? '没有有效的歌曲可以添加' : '没有有效的歌曲可以删除')

    let confirmed = 0
    const confirmedIds: string[] = []
    const fixedSongs: Array<{ oldMid: string; fix: TxSearchFixInfo }> = []
    for (let offset = 0; offset < tracks.length; offset += 100) {
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      const batch = tracks.slice(offset, offset + 100)
      const isLikedPlaylist = target.dirId === 201
      const confirmBatch = () => isLikedPlaylist
        ? this.confirmLikedPlaylistBatch(method, batch, snapshot)
        : this.confirmPlaylistBatch(method, target.tid, batch, snapshot)
      if (isLikedPlaylist && await confirmBatch()) {
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        confirmed += batch.length
        confirmedIds.push(...batch.map(({ songId }) => String(songId)))
        for (const track of batch) rememberQQTrackId(track.mid, track.songId)
        playlistRequests.invalidate('tx', snapshot.accountVersion)
        continue
      }
      const payload = {
        comm: adding
          ? { ct: 11, cv: 14090008, v: 14090008, chid: '10003505', tmeAppID: 'qqmusic' }
          : { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistDetailWrite',
          method,
          param: {
            ...target,
            bFmtUtf8: true,
            // Do not enable the proposed read→write type mapping before real-account verification.
            v_songInfo: batch.map(({ songId }) => ({ songId, songType: 13 })),
          },
        },
      }

      let body
      let received = false
      let failure: Error | undefined
      try {
        body = await this.sendSignedRequest(payload, snapshot)
        received = true
      } catch (error) {
        if (error instanceof QQAuthenticationError) {
          failure = error
        } else if (!(await confirmBatch())) {
          failure = new Error(`${label}结果未确认；未自动重试`)
        }
      }
      if (body) {
        const reply = body.req_0
        const data = reply?.data
        const retCode = data?.retCode
        const errorCodes = [body.code, reply?.code, retCode]
        const errorIndex = errorCodes.findIndex((code) => code != null && code !== 0)
        const explicitError = errorCodes[errorIndex]
        if (errorIndex !== -1) {
          const safeCode = (code: unknown) => typeof code === 'number' && Number.isSafeInteger(code) ? code : '-'
          txLog.warn(
            `playlist_write_rejected method=${method} target=${isLikedPlaylist ? 'liked' : 'playlist'} layer=${['outer', 'inner', 'retCode'][errorIndex]} outer=${safeCode(body.code)} inner=${safeCode(reply?.code)} retCode=${safeCode(retCode)}`
          )
          failure = explicitError === 1000 || explicitError === 1001
            ? new QQAuthenticationError()
            : new Error(`${label}失败，错误码: ${explicitError}`)
        } else if (isLikedPlaylist || retCode !== 0 || (adding && positiveWireId(data?.result?.dirId) !== target.dirId)) {
          if (!(await confirmBatch())) {
            failure = new Error(`${label}结果未确认；未自动重试`)
          }
        }
      } else if (received) {
        if (!(await confirmBatch())) {
          failure = new Error(`${label}结果未确认；未自动重试`)
        }
      }
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      if (failure) {
        txLog.warn(`playlist_write_failed method=${method} submitted=${batch.length} confirmed=${confirmed}`)
        if (!confirmed) throw failure
        failedMids.push(...tracks.slice(offset).map((track) => track.mid))
        break
      }

      confirmed += batch.length
      confirmedIds.push(...batch.map(({ songId }) => String(songId)))
      for (const track of batch) {
        rememberQQTrackId(track.mid, track.songId)
        if (track.fix) fixedSongs.push({ oldMid: track.mid, fix: track.fix })
      }
      playlistRequests.invalidate('tx', snapshot.accountVersion)
    }
    return { confirmed, confirmedIds, failedMids, fixedSongs, candidates }
  },

  async addSongToPlaylist(
    listId: string,
    songMids: string[],
    _retryNum = 0,
    songMeta?: Record<string, { name: string; singer: string }>
  ): Promise<any> {
    const result = await this.writePlaylistTracks('AddSonglist', listId, songMids, songMeta)
    return {
      success: true,
      message: '添加成功',
      resolvedCount: result.confirmed,
      confirmedIds: result.confirmedIds,
      failedCount: result.failedMids.length,
      failedMids: result.failedMids,
      fixedSongs: result.fixedSongs,
      candidates: result.candidates,
    }
  },

  /**
   * Get "My Favorites" collected music
   */
  async getFavoritesMusic(page = 1, pageSize = 30, retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const uin = this.extractUin(cookie)
      if (!uin) {
        throw new Error('Cookie中未找到uin')
      }

      const playlists = await this.getUserPlaylists()
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      const favoritesPlaylist = playlists.find((p: any) => p.isFavorites)

      if (!favoritesPlaylist) {
        return {
          list: [],
          total: 0,
          page,
          pageSize,
          hasMore: false,
        }
      }

      const detail = await this.getPlaylistDetail(favoritesPlaylist.id)
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()

      const startIndex = (page - 1) * pageSize
      const endIndex = startIndex + pageSize
      const pagedList = detail.songs.slice(startIndex, endIndex)

      return {
        list: pagedList,
        total: detail.songs.length,
        page,
        pageSize,
        hasMore: endIndex < detail.songs.length,
      }
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getFavoritesMusic(page, pageSize, retryNum + 1)
      } else {
        throw error
      }
    }
  },

  /**
   * Extract euin (encrypted UIN) from Cookie
   */
  extractEuin(cookie: string): string | null {
    if (!cookie) return null
    return getCookieValue(cookie, 'euin') || null
  },

  /**
   * Send signed request
   */
  async sendSignedRequest(payload: any, snapshot = captureQQSession()): Promise<any> {
    const module = payload?.req_0?.module || ''
    const method = payload?.req_0?.method || ''
    const readOnly = [
      'music.musicasset.PlaylistBaseRead',
      'music.musicasset.PlaylistFavRead',
      'music.musicasset.AlbumFavRead',
      'music.srfDissInfo.DissInfo',
    ].includes(module)
    if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
    const response = await withQQBusinessAuth(
      captureQQSession(),
      readOnly,
      async (cookie, requestedSession) => {
        const signedPayload = { ...payload, comm: buildAuthComm(cookie, payload?.comm || {}) }
        const sign = await zzcSign(JSON.stringify(signedPayload))
        if (!isCurrentQQSession(requestedSession)) throw new QQAuthenticationError()
        return receiveQQJson(
          httpFetch(`${TX_MUSIC_U_FCG}?sign=${sign}`, {
            method: 'POST',
            headers: {
              'User-Agent': 'QQMusic 14090508(android 12)',
              Referer: 'https://y.qq.com/',
              Cookie: cookie,
            },
            body: signedPayload,
          }).promise
        )
      },
      (response) => response.statusCode === 200 && hasQQAuthenticationRejection(response.body)
    )
    const { body, statusCode } = response
    if (statusCode !== 200 || (body?.code !== undefined && body.code !== 0) || body?.req_0?.code) {
      txLog.warn(
        `request_failed module=${module} method=${method} status=${statusCode} outer=${typeof body?.code === 'number' ? body.code : '-'} inner=${typeof body?.req_0?.code === 'number' ? body.req_0.code : '-'}`
      )
    }
    if (statusCode !== 200) throw new Error(`HTTP请求失败，状态码: ${statusCode}`)
    return body
  },

  /**
   * Get user-created playlists (using new API)
   */
  async getCreatedPlaylists(retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const uin = this.extractUin(cookie)
      if (!uin) {
        txLog.warn(
          `user_playlists_request_failed stage=extract_uin reason=parse_failed hasUin=${cookie.includes('uin=')} hasQqmusicUin=${cookie.includes('qqmusic_uin=')} attempt=${retryNum + 1} maxAttempts=3`
        )
        throw new Error('Cookie中未找到uin')
      }
      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistBaseRead',
          method: 'GetPlaylistByUin',
          param: { uin: String(uin) },
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      if (body.code !== 0 || body.req_0?.code !== 0) {
        txLog.warn(
          `user_playlists_request_failed stage=api_response outerCode=${body.code ?? 'none'} innerCode=${body.req_0?.code ?? 'none'} reason=unknown attempt=${retryNum + 1} maxAttempts=3`
        )
        throw new Error('获取用户自建歌单失败')
      }

      const data = body.req_0.data
      if (!data) throw new Error('获取用户自建歌单失败')
      const playlists = data.v_playlist || []

      const excludeDirids = [202, 205, 206]
      const filteredPlaylists = playlists.filter((p: any) => !excludeDirids.includes(p.dirId))

      return filteredPlaylists.map((p: any) => ({
        id: String(p.tid),
        tid: p.tid,
        dirid: p.dirId,
        name: p.dirName,
        cover: p.picUrl || p.bigpicUrl || '',
        songCount: pickSongCount(p),
        desc: p.desc || '',
        isFavorites: p.dirId === 201,
        isCollected: false,
        createTime: p.createTime,
        updateTime: p.updateTime,
      }))
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getCreatedPlaylists(retryNum + 1)
      }
      throw error
    }
  },

  /**
   * Get user's favorited songs (My Favorites)
   */
  async getFavSongs(page = 1, pageSize = 30, retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const euin = this.extractEuin(cookie)

      const param: Record<string, unknown> = {
        disstid: 0,
        dirid: 201,
        tag: true,
        song_begin: (page - 1) * pageSize,
        song_num: pageSize,
        userinfo: true,
        orderlist: true,
      }
      if (euin) param.enc_host_uin = euin

      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.srfDissInfo.DissInfo',
          method: 'CgiGetDiss',
          param,
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      if (body.code !== 0 || body.req_0?.code !== 0) {
        txLog.warn(
          `user_fav_songs_request_failed stage=api_response outerCode=${body.code ?? 'none'} innerCode=${body.req_0?.code ?? 'none'} hasEuin=${Boolean(euin)} reason=unknown attempt=${retryNum + 1} maxAttempts=3`
        )
        throw new Error('获取收藏歌曲失败')
      }

      const data = body.req_0?.data || {}
      const songs = data.songlist || []
      for (const song of songs) rememberQQTrackId(song.songmid || song.mid, song.id)
      const total = pickSongCount(data.dirinfo)
      // An absent count must not look like an authoritatively empty favorite list.
      const declaredCounts = [
        data.total_song_num,
        data.dirinfo?.total_song_num,
        ...SONG_COUNT_KEYS.map(key => data.dirinfo?.[key]),
      ].filter(value => value != null && value !== '')
      const counts = declaredCounts.map(value =>
        typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
          ? Number(value)
          : NaN
      )
      const directory = data.dirinfo?.dirid ?? data.dirinfo?.dirId
      const readbackTotal = Array.isArray(data.songlist) &&
        (data.retCode == null || data.retCode === 0) &&
        (directory == null || Number(directory) === 201) &&
        counts.length && counts.every(count => Number.isSafeInteger(count) && count >= 0 && count === counts[0])
        ? counts[0]
        : undefined

      return {
        readbackTotal,
        list: songs.map((song: any) => ({
          id: song.id,
          mid: String(song.id),
          songType: song.songType ?? song.songtype ?? song.type,
          songmid: song.songmid || song.mid,
          name: song.title || song.name,
          singer: (song.singer || []).map((s: any) => s.name).join('/'),
          albumName: song.album?.name || '',
          albumMid: song.album?.mid || '',
          interval: song.interval || 0,
          source: 'tx',
        })),
        total,
        page,
        pageSize,
        hasMore: page * pageSize < total,
        dirInfo: {
          id: data.dirinfo?.id,
          name: data.dirinfo?.title,
          songCount: pickSongCount(data.dirinfo),
        },
      }
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getFavSongs(page, pageSize, retryNum + 1)
      }
      throw error
    }
  },

  /**
   * Get user's collected playlists
   */
  async getFavPlaylists(page = 1, pageSize = 30, retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const euin = this.extractEuin(cookie)

      const param: Record<string, unknown> = {
        offset: (page - 1) * pageSize,
        size: pageSize,
      }
      if (euin) param.uin = euin

      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistFavRead',
          method: 'CgiGetPlaylistFavInfo',
          param,
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      if (body.code !== 0 || body.req_0?.code !== 0) {
        txLog.warn(
          `user_fav_playlists_request_failed stage=api_response outerCode=${body.code ?? 'none'} innerCode=${body.req_0?.code ?? 'none'} hasEuin=${Boolean(euin)} reason=unknown attempt=${retryNum + 1} maxAttempts=3`
        )
        throw new Error('获取收藏歌单失败')
      }

      const data = body.req_0.data
      if (!data) throw new Error('获取收藏歌单失败')
      const playlists = data.v_list || []
      const total = data.total || data.number || 0

      return {
        list: playlists.map((p: any) => ({
          id: String(p.tid),
          tid: p.tid,
          dirid: p.dirId,
          name: p.name,
          cover: p.logo || p.albumPicUrl || '',
          songCount: pickSongCount(p),
          desc: '',
          isFavorites: false,
          isCollected: true,
          nickname: p.nickname || '',
          createTime: p.createtime,
          updateTime: p.updateTime,
        })),
        total,
        page,
        pageSize,
        hasMore: data.hasmore === 1 || data.hasmore === true,
      }
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getFavPlaylists(page, pageSize, retryNum + 1)
      }
      throw error
    }
  },

  /**
   * Remove songs from playlist
   * @param listId Playlist ID
   * @param songMids Song mid list
   */
  async removeSongFromPlaylist(listId: string, songMids: string[], _retryNum = 0): Promise<any> {
    const result = await this.writePlaylistTracks('DelSonglist', listId, songMids)
    return {
      success: true,
      message: '删除成功',
      removedCount: result.confirmed,
      confirmedIds: result.confirmedIds,
      failedCount: result.failedMids.length,
      failedMids: result.failedMids,
    }
  },

  /**
   * Delete playlist
   */
  async deletePlaylist(dirid: number, retryNum = 0): Promise<any> {
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    if (dirid === 201) {
      throw new Error('不能删除"我喜欢"歌单')
    }

    try {
      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistBaseWrite',
          method: 'DelPlaylist',
          param: { dirId: dirid },
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      const retCode = body?.req_0?.data?.retCode
      if (retCode === 1000 || retCode === 1001) {
        throw new Error('QQ音乐登录已过期，请重新登录QQ音乐')
      }
      if (retCode !== 0) {
        if (retCode === undefined || retCode === null) {
          throw new Error('删除歌单失败')
        }
        throw new Error(`删除歌单失败，错误码: ${retCode}`)
      }

      playlistRequests.invalidate('tx', snapshot.accountVersion)
      return {
        success: true,
        message: '删除成功',
        dirid: body?.req_0?.data?.dirid,
      }
    } catch (error: any) {
      txLog.error(
        `playlist_delete_failed stage=api_request reason=unknown dirid=${dirid} attempt=${retryNum + 1} maxAttempts=3`
      )
      errorLog.error(
        `ACCOUNT playlist_delete_failed platform=tx stage=api_request reason=unknown dirid=${dirid}`
      )

      throw error
    }
  },

  /**
   * Create playlist
   * @param name Playlist name
   */
  async createPlaylist(name: string, retryNum = 0): Promise<any> {
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistBaseWrite',
          method: 'AddPlaylist',
          param: { dirName: name },
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      const retCode = body?.req_0?.data?.retCode
      if (retCode === 1000 || retCode === 1001) {
        throw new Error('QQ音乐登录已过期，请重新登录QQ音乐')
      }
      if (retCode !== 0) {
        throw new Error(`创建歌单失败，错误码: ${retCode}`)
      }

      const newDirid = body?.req_0?.data?.dirid

      playlistRequests.invalidate('tx', snapshot.accountVersion)
      return {
        success: true,
        message: '创建成功',
        dirid: newDirid,
        name: name,
      }
    } catch (error: any) {
      txLog.error(
        `playlist_create_failed stage=api_request reason=unknown name="${name}" attempt=${retryNum + 1} maxAttempts=3`
      )
      errorLog.error(`ACCOUNT playlist_create_failed platform=tx stage=api_request reason=unknown`)

      throw error
    }
  },

  /**
   * Get "My Favorites" playlist ID
   */
  async getLikedListId(): Promise<string | null> {
    try {
      const playlists = await this.getUserPlaylists()
      const likedList = playlists.find((p: any) => p.dirid === 201 || p.isFavorites)
      return likedList ? String(likedList.id || likedList.tid) : null
    } catch (error: any) {
      txLog.error(`user_liked_list_fetch_failed stage=api_request reason=unknown`)
      return null
    }
  },

  async searchSongIdByName(name: string, singer: string): Promise<TxSearchFixInfo | null> {
    try {
      const keyword = singer ? `${name} ${singer}` : name
      const result = await musicSearch.search(keyword, 1, 5)
      const normalize = (s: string) =>
        String(s)
          .replace(/\s+/g, '')
          .toLowerCase()
          .replace(/[（(][^（）()]*[）)]/g, '')
      const targetName = normalize(name)
      const localSinger = normalize(singer)
      const hit = (result?.list ?? []).find((item: any) => {
        if (!item.songId || !targetName) return false
        const resultName = normalize(item.name)
        if (!resultName || resultName !== targetName) return false
        if (!localSinger) return true
        const resultSingers = String(item.singer ?? '')
          .split('、')
          .map((s: string) => normalize(s))
        return resultSingers.some((s: string) => s && localSinger.includes(s))
      })
      if (hit) return hit
      const candidates = (result?.list ?? [])
        .slice(0, 3)
        .map((s: any) => `${s.name}-${s.singer}-${s.songId}`)
      console.log(
        `[TX][batch_add] search_fallback_no_exact_match | keyword=${keyword} candidates=${JSON.stringify(candidates)}`
      )
      return null
    } catch (err: any) {
      console.log(`[TX][batch_add] search_fallback_error | name=${name} err=${err?.message}`)
      return null
    }
  },

  async getSongIdByMid(songmid: string, _dumpDetail = false): Promise<number | null> {
    try {
      const requestObj = httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
        method: 'post',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)',
        },
        body: {
          comm: { ct: '19', cv: '1859', uin: '0' },
          req: {
            module: 'music.pf_song_detail_svr',
            method: 'get_song_detail_yqq',
            param: { song_type: 0, song_mid: songmid },
          },
        },
      })
      const { body } = await requestObj.promise
      if (!body || body.code !== 0 || body.req?.code !== 0) {
        console.log(
          `[TX][batch_add] get_song_id_by_mid_api_error | mid=${songmid} | code=${body?.code} reqCode=${body?.req?.code}`
        )
        return null
      }
      const trackInfo = body.req?.data?.track_info
      if (!trackInfo) {
        console.log(`[TX][batch_add] get_song_id_by_mid no_track_info | mid=${songmid}`)
        return null
      }
      const id = positiveWireId(trackInfo.id)
      if (!id || ((trackInfo.songmid || trackInfo.mid) && (trackInfo.songmid || trackInfo.mid) !== songmid)) return null
      rememberQQTrackId(songmid, id)
      return id
    } catch (error: any) {
      console.log(`[TX][batch_add] get_song_id_by_mid error | mid=${songmid} | ${error.message}`)
      return null
    }
  },

  /**
   * Like/unlike a song
   * @param songMid Song mid
   * @param like true=like, false=unlike
   */
  async likeSong(songMid: string, like: boolean): Promise<boolean> {
    const snapshot = captureQQSession()
    const likedListId = await this.getLikedListId()
    if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
    if (!likedListId) {
      throw new Error('未找到"我喜欢"歌单')
    }

    if (like) {
      await this.addSongToPlaylist(likedListId, [songMid])
    } else {
      await this.removeSongFromPlaylist(likedListId, [songMid])
    }

    return true
  },

  async favAlbum(albumId: number | string, isFav: boolean, retryNum = 0): Promise<any> {
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    const numericId = Number(albumId)
    if (!Number.isFinite(numericId) || numericId <= 0) {
      throw new Error('专辑ID无效（QQ收藏专辑需要数字专辑ID）')
    }

    try {
      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.AlbumFavWrite',
          method: isFav ? 'FavAlbum' : 'CancelFavAlbum',
          param: { v_albumId: [numericId] },
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      const outerCode = body?.code
      const innerCode = body?.req_0?.code
      const data = body?.req_0?.data || {}
      const result = data.result
      const failedIds: number[] = data.v_failedAlbumId || []

      if (outerCode === 1000 || innerCode === 1000 || result === 1000 || result === 1001) {
        throw new Error('QQ音乐登录已过期，请重新登录QQ音乐')
      }
      if (outerCode !== undefined && outerCode !== 0) {
        throw new Error(`收藏专辑失败，服务端拒绝(外层code=${outerCode})`)
      }
      if (innerCode !== 0) {
        throw new Error(`收藏专辑失败(错误码: ${innerCode})`)
      }
      if (result !== undefined && result !== 0) {
        throw new Error(`收藏专辑失败，错误码: ${result}`)
      }
      if (failedIds.length) {
        throw new Error('收藏专辑失败：服务器未确认写入')
      }

      return { success: true, message: isFav ? '收藏成功' : '取消收藏成功' }
    } catch (error: any) {
      txLog.error(
        `album_fav_failed stage=api_request reason=unknown albumId=${numericId} isFav=${isFav} attempt=${retryNum + 1} maxAttempts=3`
      )
      errorLog.error(
        `ACCOUNT album_fav_failed platform=tx stage=api_request reason=unknown albumId=${numericId}`
      )

      throw error
    }
  },

  async getFavAlbums(page = 1, num = 30, retryNum = 0): Promise<any> {
    const maxRetries = 3
    const retryDelay = 200
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    try {
      const euin = this.extractEuin(cookie)

      const param: Record<string, unknown> = {
        offset: (page - 1) * num,
        size: num,
      }
      if (euin) param.euin = euin

      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.AlbumFavRead',
          method: 'CgiGetAlbumFavInfo',
          param,
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      if (body.code !== 0 || body.req_0?.code !== 0) {
        txLog.warn(
          `user_fav_albums_request_failed stage=api_response outerCode=${body.code ?? 'none'} innerCode=${body.req_0?.code ?? 'none'} hasEuin=${Boolean(euin)} reason=unknown attempt=${retryNum + 1} maxAttempts=3`
        )
        throw new Error('获取收藏专辑失败')
      }

      const data = body.req_0?.data || {}
      const rawList = data.v_list || []
      const total = data.total || 0

      return {
        list: rawList.map((item: any) => ({
          id: item.id,
          mid: item.mid || item.albumMid || '',
          name: item.name || item.title || '',
          picUrl: item.mid
            ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${item.mid}.jpg`
            : '',
          artists: (item.v_singer || item.singers || []).map((s: any) => ({
            id: s.id ?? s.singerID ?? s.singerId,
            mid: s.mid ?? s.singerMid,
            name: s.name ?? s.singerName ?? '',
          })),
          publishTime: item.pubtime
            ? new Date(Number(item.pubtime) * 1000).toISOString().slice(0, 10)
            : item.time_public || '',
          size: pickSongCount(item),
          source: 'tx',
        })),
        total,
        page,
        pageSize: num,
        hasMore: data.hasmore === 1 || data.hasmore === true,
      }
    } catch (error: any) {
      if (
        retryNum < maxRetries &&
        isCurrentQQAccount(snapshot) &&
        !(error instanceof QQAuthenticationError)
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
        return this.getFavAlbums(page, num, retryNum + 1)
      }
      throw error
    }
  },

  async favPlaylist(playlistId: number | string, isFav: boolean, retryNum = 0): Promise<any> {
    const snapshot = captureQQSession()
    const cookie = snapshot.cookie

    if (!cookie) {
      throw new Error('未设置QQ音乐Cookie')
    }

    const numericId = Number(playlistId)
    if (!Number.isFinite(numericId) || numericId <= 0) {
      throw new Error('歌单ID无效（QQ收藏歌单需要数字 tid）')
    }

    try {
      const euin = this.extractEuin(cookie)
      const param: Record<string, unknown> = { v_playlistId: [numericId] }
      if (euin) param.uin = euin

      const payload = {
        comm: { ct: 24, cv: 1800 },
        req_0: {
          module: 'music.musicasset.PlaylistFavWrite',
          method: isFav ? 'FavPlaylist' : 'CancelFavPlaylist',
          param,
        },
      }

      const body = await this.sendSignedRequest(payload, snapshot)

      const outerCode = body?.code
      const innerCode = body?.req_0?.code
      const data = body?.req_0?.data || {}
      const result = data.result
      const failedIds: number[] = data.v_failedPlaylistId || []

      if (outerCode === 1000 || innerCode === 1000 || result === 1000 || result === 1001) {
        throw new Error('QQ音乐登录已过期，请重新登录QQ音乐')
      }
      if (outerCode !== undefined && outerCode !== 0) {
        throw new Error(`${isFav ? '收藏' : '取消收藏'}歌单失败，服务端拒绝(外层code=${outerCode})`)
      }
      if (innerCode !== 0) {
        throw new Error(`${isFav ? '收藏' : '取消收藏'}歌单失败(错误码: ${innerCode})`)
      }
      if (result !== undefined && result !== 0) {
        throw new Error(`${isFav ? '收藏' : '取消收藏'}歌单失败，错误码: ${result}`)
      }
      if (failedIds.length) {
        throw new Error(`${isFav ? '收藏' : '取消收藏'}歌单失败：服务器未确认写入`)
      }

      playlistRequests.invalidate('tx', snapshot.accountVersion)
      return { success: true, message: isFav ? '收藏成功' : '已取消收藏' }
    } catch (error: any) {
      txLog.error(
        `playlist_fav_failed stage=api_request reason=unknown playlistId=${numericId} isFav=${isFav} attempt=${retryNum + 1} maxAttempts=3`
      )
      errorLog.error(
        `ACCOUNT playlist_fav_failed platform=tx stage=api_request reason=unknown playlistId=${numericId}`
      )

      throw error
    }
  },

  async getAllFavAlbums(): Promise<any[]> {
    const limit = 50
    const maxPages = 20
    let allAlbums: any[] = []
    let page = 1
    const snapshot = captureQQSession()
    while (page <= maxPages) {
      if (!isCurrentQQAccount(snapshot)) throw new QQAuthenticationError()
      const result = await this.getFavAlbums(page, limit)
      const list = result?.list || []
      allAlbums = allAlbums.concat(list)
      if (!result?.hasMore || list.length < limit) break
      page += 1
    }
    return allAlbums
  },
}
