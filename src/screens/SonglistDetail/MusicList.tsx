import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import OnlineList, { type OnlineListType, type OnlineListProps } from '@/components/OnlineList'
import {
  clearListDetail,
  applyCachedPlaylistMetadata,

  getListDetail,
  getListDetailAll,
  getFreshPlaylistPrefix,
  getPlaylistDetailGeneration,
  needsPlaylistPageRebuild,
  setListDetail,
  setListDetailInfo,
} from '@/core/songlist'
import songlistState, { type ListDetailInfo } from '@/store/songlist/state'
import { handlePlay, playLocalList } from './listAction'
import { useListInfo } from './state'
import { type DetailInfo } from './state'
import { projectPlaylistDetail } from './detailDisplay'
import playerState from '@/store/player/state'
import { LIST_IDS } from '@/config/constant'
import listState from '@/store/list/state'
import { getListMusics } from '@/core/list'
import { useKgSubscribedPlaylists, useTxSubscribedPlaylists, useWySubscribedPlaylists } from '@/store/user/hook'
import { applyPlaylistTrackChanges, isFirstPlaylistTrackRemoved, isSameWrittenPlaylist, recordPlaylistTrackChanges, type PlaylistTrackChanges } from '@/core/playlistTrackChanges'
import { isOwnFavoriteList, refreshPlaylistDirectoryMetadata, type PlaylistDirectoryMetadata } from '@/core/platformPlaylists'
import { capturePlaylistAccount, isCurrentPlaylistAccount } from '@/core/platformPlaylistSession'
import { log } from '@/utils/log'
import { logListHead } from '@/utils/debugLog'
import { toast } from '@/utils/tools'
import { filterOnlineList } from '@/utils/listSearch'
import { getActiveNavId, registerListLocator, scrollWhenReady } from '@/core/listLocator'
import { useSettingValue } from '@/store/setting/hook'

export interface PlaylistLoader {
  getPage: (page: number, isRefresh?: boolean) => Promise<ListDetailInfo>
  getAll: () => Promise<LX.Music.MusicInfoOnline[]>
}

export interface MusicListProps {
  componentId: string
  isCreator: boolean
  onListUpdate: OnlineListProps['onListUpdate']
  onDetailLoaded?: (detail: DetailInfo) => void
  onPlaylistMetadata?: (metadata: PlaylistDirectoryMetadata) => void
  playingId: string | null
  searchText: string
  isFuzzySearch: boolean
  ListHeaderComponent?: OnlineListProps['ListHeaderComponent']
  useLocalData?: boolean
  loader?: PlaylistLoader
  /** Which setting decides whether a pressed song joins the whole list into the play list. */
  playListContext?: 'playlist' | 'leaderboard'
  /** Rendered as an in-page overlay, so the host nav page owns it. */
  isOverlay?: boolean
  onChangePosition?: OnlineListProps['onChangePosition']
  onToggleSource?: OnlineListProps['onToggleSource']
}

export interface MusicListType {
  loadList: (source: LX.OnlineSource, listId: string, isRefresh?: boolean) => Promise<DetailInfo | undefined>
  loadLocalList: (musics: LX.Music.MusicInfoOnline[]) => DetailInfo
  scrollToInfo: (info: LX.Music.MusicInfoOnline) => void
  scrollToTop: (animated?: boolean) => void
  exitMultiSelectMode: () => void
  enterMultiSelectMode: () => void
  addAllToSheet: () => void
  batchDownload: () => void
}

export default forwardRef<MusicListType, MusicListProps>(
  (
    {
      componentId,
      isCreator,
      playingId,
      searchText,
      isFuzzySearch,
      ListHeaderComponent,
      onDetailLoaded,
      useLocalData,
      loader,
      onPlaylistMetadata,
      playListContext = 'playlist',
      isOverlay,
      onChangePosition,
      onToggleSource,
    },
    ref
  ) => {
    const listRef = useRef<OnlineListType>(null)
    const isUnmountedRef = useRef(false)
    const info = useListInfo()
    const clickPlaylistAdd = useSettingValue('list.isClickPlaylistAdd')
    const clickLeaderboardAdd = useSettingValue('list.isClickLeaderboardAdd')
    const playListOnPress =
      playListContext === 'leaderboard' ? clickLeaderboardAdd : clickPlaylistAdd
    const fetchPage = useCallback(
      (page: number, isRefresh = false) =>
        loader
          ? loader.getPage(page, isRefresh)
          : getListDetail(info.id, info.source, page, isRefresh),
      [loader, info.id, info.source]
    )
    const fetchAll = useCallback(
      () => (loader ? loader.getAll() : getListDetailAll(info.source, info.id)),
      [loader, info.source, info.id]
    )
    const txPlaylists = useTxSubscribedPlaylists()
    useWySubscribedPlaylists()
    useKgSubscribedPlaylists()
    useSettingValue(
      info.source === 'wy' ? 'common.wy_cookie' : info.source === 'kg' ? 'common.kg_cookie' : 'common.tx_cookie'
    )
    const heartSource = info.source === 'wy' || info.source === 'tx' || info.source === 'kg' ? info.source : null
    const favoriteRowsSource =
      !useLocalData && heartSource && isOwnFavoriteList(capturePlaylistAccount(heartSource), `${heartSource}__${info.id}`)
        ? heartSource
        : undefined
    const txId = 'tx__' + info.id.replace(/^tx__/, '')
    const txIsUserCreated =
      info.source === 'tx' && txPlaylists.some((p) => p.id === txId && !p.isCollected)
    const [kgIsUserCreated, setKgIsUserCreated] = useState(false)
    const fullListRef = useRef<LX.Music.MusicInfoOnline[]>([])

    const fullLoadRef = useRef<Promise<LX.Music.MusicInfoOnline[]> | null>(null)

    const fullLoadedRef = useRef(false)

    const searchTextRef = useRef(searchText)
    searchTextRef.current = searchText

    const filterList = filterOnlineList

    const detailAccountVersion = heartSource ? capturePlaylistAccount(heartSource).version : -1
    const fuzzySearchRef = useRef(isFuzzySearch)
    fuzzySearchRef.current = isFuzzySearch
    const journal = useRef(new Map<string, LX.Music.MusicInfoOnline | null>())
    const readGeneration = useRef(0)
    const silentGeneration = useRef<number>()
    const metadataRevision = useRef(0)
    const acceptedMetadata = useRef<{ generation: number; value: PlaylistDirectoryMetadata }>()
    const acceptedMetadataGeneration = useRef(0)
    const displayedGeneration = useRef<object | undefined>(undefined)
    const canUseRead = (generation: number) =>
      !isUnmountedRef.current && generation === readGeneration.current
    const beginDetailRefresh = () => {
      journal.current.clear()
      return ++readGeneration.current
    }
    const applyLocalWrites = <T extends LX.Music.MusicInfoOnline[]>(list: T) =>
      heartSource && journal.current.size ? applyPlaylistTrackChanges(list, heartSource, journal.current) : list

    useLayoutEffect(() => {
      beginDetailRefresh()
      metadataRevision.current++
      acceptedMetadata.current = undefined
      displayedGeneration.current = undefined
      if (!heartSource || useLocalData || loader) return
      const account = capturePlaylistAccount(heartSource)
      const onWrite = (change: PlaylistTrackChanges) => {
        if (change.source !== heartSource || !isCurrentPlaylistAccount(account) ||
            !isSameWrittenPlaylist(heartSource, info.id, change.listId)) return
        listRef.current?.deferAutoLoadMore()
        recordPlaylistTrackChanges(change, journal.current)
        const previous = fullListRef.current
        if (isFirstPlaylistTrackRemoved(previous[0], change)) {
          const revision = ++metadataRevision.current
          const stillNeeded = () => metadataRevision.current === revision && !isUnmountedRef.current
          void refreshPlaylistDirectoryMetadata(account, info.id, stillNeeded).then((metadata) => {
            if (!metadata || !stillNeeded() || !isCurrentPlaylistAccount(account)) return
            acceptedMetadata.current = { generation: ++acceptedMetadataGeneration.current, value: metadata }
            applyCachedPlaylistMetadata(heartSource, info.id, metadata)
            onPlaylistMetadata?.(metadata)
          }).catch(() => {})
        }
        const next = applyLocalWrites(previous)
        if (next === previous) return
        fullListRef.current = next
        const detail = songlistState.listDetailInfo
        if (detail.source === info.source && detail.id === info.id) {
          detail.list = next
          detail.total = Math.max(0, detail.total + next.length - previous.length)
        }
        const text = searchTextRef.current.trim()
        listRef.current?.setList(text ? filterList(next, text, fuzzySearchRef.current) : next)
      }
      global.app_event.on('playlist_updated', onWrite)
      return () => {
        global.app_event.off('playlist_updated', onWrite)
      }
    }, [heartSource, info.id, useLocalData, loader, detailAccountVersion, onPlaylistMetadata])

    const mergeLoadedWrites = (detail: typeof songlistState.listDetailInfo) => {
      const next = applyLocalWrites(detail.list)
      detail.total = Math.max(0, detail.total + next.length - detail.list.length)
      detail.list = next
      return detail
    }

    const preserveMetadataAfterRead = (generation: number) => {
      const metadata = acceptedMetadata.current
      if (!metadata) return
      if (metadata.generation > generation) applyCachedPlaylistMetadata(info.source, info.id, metadata.value)
      else acceptedMetadata.current = undefined
    }

    const isFullLoaded = useCallback(() => {
      if (useLocalData || fullLoadedRef.current) return true
      const total = songlistState.listDetailInfo.total
      return total > 0 && fullListRef.current.length >= total
    }, [useLocalData])

    const ensureFullList = useCallback(() => {
      if (isFullLoaded()) return Promise.resolve(fullListRef.current)
      if (fullLoadRef.current) return fullLoadRef.current
      const generation = readGeneration.current
      const request = fetchAll()
      const fetchedGeneration = getPlaylistDetailGeneration(info.source, info.id)
      const task = request
        .then((fetched) => {
          if (!canUseRead(generation)) return fullListRef.current
          displayedGeneration.current = fetchedGeneration
          const list = applyLocalWrites(fetched)
          fullListRef.current = list
          songlistState.listDetailInfo.list = list
          songlistState.listDetailInfo.total = list.length
          fullLoadedRef.current = true
          listRef.current?.setStatus('end')
          /*
            2026-11-05: after loading the full list it must be **set on the list itself**.
            Otherwise "select all" picks 45 ids while the UI renders 30 rows, the next
            `onListUpdate` runs `pruneSelection` and drops the 15 invisible ids, and the user
            sees "I selected everything and still only 30 songs".
          */
          if (!searchTextRef.current.trim()) {
            requestAnimationFrame(() => listRef.current?.setList(list))
          }
          return list
        })
        .finally(() => {
          if (fullLoadRef.current === task) fullLoadRef.current = null
        })
      fullLoadRef.current = task
      return task
    }, [isFullLoaded, fetchAll])

    useEffect(() => {
      if (!fullListRef.current.length) return
      const text = searchText.trim()
      if (!text) {
        listRef.current?.setList(fullListRef.current)
        if (isFullLoaded()) listRef.current?.setStatus('end')
        return
      }
      listRef.current?.setList(filterList(fullListRef.current, text, isFuzzySearch))
      if (isFullLoaded()) return
      void ensureFullList()
        .then((all) => {
          if (searchTextRef.current.trim() !== text) return
          listRef.current?.setList(filterList(all, text, isFuzzySearch))
        })
        .catch(() => {})
    }, [searchText, isFuzzySearch, filterList, isFullLoaded, ensureFullList])

    useEffect(() => {
      if (info.source === 'kg') {
        setKgIsUserCreated(true)
      } else {
        setKgIsUserCreated(false)
      }
    }, [info.source, info.id])

    const finalIsCreator =
      info.source === 'tx' ? txIsUserCreated : info.source === 'kg' ? kgIsUserCreated : isCreator

    const locateKey = useLocalData ? info.id : `${info.source}__${info.id}`

    useEffect(() => {
      /** The play queue holds the whole playlist while this page may only have its first page. */
      const fillFromQueue = () => {
        const currentList = songlistState.listDetailInfo.list
        void getListMusics(LIST_IDS.TEMP).then((fullList) => {
          if (fullList.length <= currentList.length) return
          const castedList = fullList as LX.Music.MusicInfoOnline[]
          if (!castedList.length || !currentList.length) return
          if (castedList[0].id !== currentList[0].id) return
          songlistState.listDetailInfo.list = castedList
          fullListRef.current = castedList
          listRef.current?.setList(castedList)
        })
      }

      /*
        A list rebuilt by a long-press is still loading its first page when the scroll is
        dispatched, so keep polling for the song instead of giving up on the first try.
      */
      const scrollToPlaying = (musicInfo: LX.Music.MusicInfo) => {
        const contains = () => !!listRef.current?.getList()?.some((m) => m.id === musicInfo.id)
        if (!contains()) fillFromQueue()
        return scrollWhenReady(
          () => listRef.current?.getList() ?? [],
          (target) => listRef.current?.scrollToInfo(target as LX.Music.MusicInfoOnline),
          musicInfo
        )
      }

      return registerListLocator(locateKey, {
        navId: isOverlay ? getActiveNavId() : undefined,
        priority: isOverlay ? 5 : 10,
        scroll: scrollToPlaying,
      })
    }, [locateKey, isOverlay])

    const createDetailInfo = useCallback(
      (detail?: typeof songlistState.listDetailInfo.info, total?: number) =>
        projectPlaylistDetail(info, detail, total),
      [info]
    )

    useImperativeHandle(
      ref,
      () => ({
        async loadList(source, id, isRefresh = false) {
          const store = songlistState.listDetailInfo
          const hasCurrent = store.id === id && store.source === source
          if (!loader && hasCurrent && (isRefresh || store.list.length || store.info.img)) {
            const generation = ++readGeneration.current
            const metadataAtStart = acceptedMetadataGeneration.current
            silentGeneration.current = generation
            const cachedDetail = createDetailInfo(store.info, store.total)
            const current = store.list
            if (!isRefresh) {
              fullListRef.current = current
              listRef.current?.setList(filterList(current, searchTextRef.current, fuzzySearchRef.current))
            }
            const throughPage = fullLoadedRef.current || searchTextRef.current.trim()
              ? Infinity
              : Math.max(1, store.page, Math.ceil(current.length / (store.limit || 30)))
            const request = getFreshPlaylistPrefix(source, id, throughPage, true)
            const fetchedGeneration = getPlaylistDetailGeneration(source, id)
            void request.then((fresh) => {
              if (!canUseRead(generation)) return
              if (!fresh.list.length && fresh.total !== 0) return
              displayedGeneration.current = fetchedGeneration
              const result = mergeLoadedWrites(setListDetail(fresh, id, 1))
              preserveMetadataAfterRead(metadataAtStart)
              result.page = fresh.page
              fullListRef.current = result.list
              fullLoadedRef.current = result.page >= result.maxPage
              listRef.current?.deferAutoLoadMore()
              listRef.current?.setList(filterList(result.list, searchTextRef.current, fuzzySearchRef.current))
              listRef.current?.setStatus(fullLoadedRef.current ? 'end' : 'idle')
              if (acceptedMetadataGeneration.current === metadataAtStart)
                onDetailLoaded?.(createDetailInfo(result.info, result.total))
            }).catch(() => {
              if (canUseRead(generation)) toast('歌单更新失败，当前显示的是缓存内容')
            }).finally(() => {
              if (silentGeneration.current === generation) silentGeneration.current = undefined
            })
            return isRefresh ? undefined : cachedDetail
          }
          const generation = beginDetailRefresh()
          const metadataAtStart = acceptedMetadataGeneration.current
          if (!hasCurrent) {
            clearListDetail()
            fullListRef.current = []
            listRef.current?.setList([])
          }
          listRef.current?.setStatus('loading')
          const page = 1

          fullLoadedRef.current = false
          fullLoadRef.current = null
          setListDetailInfo(info.source, info.id)
          const request = fetchPage(page, isRefresh || (!loader && !!heartSource))
          const fetchedGeneration = getPlaylistDetailGeneration(source, id)
          return request.then((listDetail) => {
              if (!canUseRead(generation)) return undefined
              displayedGeneration.current = fetchedGeneration
              const result = mergeLoadedWrites(setListDetail(listDetail, id, page))
              preserveMetadataAfterRead(metadataAtStart)
              requestAnimationFrame(() => {
                if (!canUseRead(generation)) return
                fullListRef.current = applyLocalWrites(result.list)
                listRef.current?.setList(filterList(fullListRef.current, searchTextRef.current, fuzzySearchRef.current))
                listRef.current?.setStatus(
                  songlistState.listDetailInfo.maxPage <= page ? 'end' : 'idle'
                )
              })
              return acceptedMetadataGeneration.current === metadataAtStart
                ? createDetailInfo(result.info, result.total) : undefined
            })
            .catch((err) => {
              if (!canUseRead(generation)) return undefined
              if (global.lx.isEnableLog)
                log.error(
                  `SEARCH list_load_failed source=${source} listId=${id} page=${page} stage=fetch_page reason=${err?.message ?? 'unknown'}`
                )
              console.error(
                `[LIST][detail] load_list_failed source=${source} id=${id} isRefresh=${isRefresh} name=${
                  err?.name
                } message=${err?.message} stack=${err?.stack}`,
                err instanceof Error ? err.message : err
              )
              if (songlistState.listDetailInfo.list.length && page === 1) clearListDetail()
              listRef.current?.setStatus('error')
              throw err
            })
        },
        loadLocalList(musics) {
          const listDetailInfo = songlistState.listDetailInfo
          logListHead(
            'loadLocalList feed',
            musics,
            `store.id=${listDetailInfo.id} store.total=${listDetailInfo.total}`
          )
          fullListRef.current = musics
          songlistState.listDetailInfo.total = musics.length
          const filtered = searchText.trim()
            ? filterList(musics, searchText, isFuzzySearch)
            : musics
          listRef.current?.setList(filtered)
          listRef.current?.setStatus('end')
          return createDetailInfo(undefined, musics.length)
        },
        scrollToInfo(targetInfo) {
          const currentList = songlistState.listDetailInfo.list
          if (currentList.some((s) => s.id === targetInfo.id)) {
            listRef.current?.scrollToInfo(targetInfo)
            return
          }

          const currentListId = `${songlistState.listDetailInfo.source}__${songlistState.listDetailInfo.id}`
          let playingListId = playerState.playMusicInfo.listId
          if (playingListId === LIST_IDS.TEMP) playingListId = listState.tempListMeta.id

          if (playingListId === currentListId) {
            void getListMusics(LIST_IDS.TEMP).then((fullList) => {
              const castedList = fullList as LX.Music.MusicInfoOnline[]
              if (castedList.some((s) => s.id === targetInfo.id)) {
                songlistState.listDetailInfo.list = castedList
                fullListRef.current = castedList
                const filtered = filterList(castedList, searchText)
                listRef.current?.setList(filtered)
                setTimeout(() => {
                  listRef.current?.scrollToInfo(targetInfo)
                }, 200)
              }
            })
          }
        },
        scrollToTop(animated = false) {
          listRef.current?.scrollToTop(animated)
        },
        exitMultiSelectMode() {
          listRef.current?.exitMultiSelectMode()
        },
        enterMultiSelectMode() {
          listRef.current?.enterMultiSelectMode()
        },
        async addAllToSheet() {
          try {
            if (!isFullLoaded()) toast('正在获取完整歌单…')
            const fullList = await ensureFullList()
            if (!fullList.length) {
              toast('歌单为空')
              return
            }
            listRef.current?.addAllToSheet(fullList)
          } catch (err: any) {
            toast(`获取完整歌单失败: ${err?.message ?? err}`)
          }
        },
        batchDownload() {
          listRef.current?.batchDownload()
        },
      }),
      [info.source, info.id, searchText, isFuzzySearch, useLocalData, loader, detailAccountVersion, onDetailLoaded, createDetailInfo]
    )

    useEffect(() => {
      isUnmountedRef.current = false
      return () => {
        isUnmountedRef.current = true
      }
    }, [])

    const handlePlayList: OnlineListProps['onPlayList'] = (index) => {
      const listDetailInfo = songlistState.listDetailInfo
      const clicked = listDetailInfo.list[index]
      const fullList = fullListRef.current
      const fullIndex = clicked ? fullList.findIndex((m) => m.id === clicked.id) : -1
      const playIndex = fullIndex > -1 ? fullIndex : index
      console.log(
        `[LIST][detail][play_index_map] search=${searchText.trim() ? 'Y' : 'N'} clicked_index=${index} clicked="${clicked?.name}" full_index=${fullIndex} play_index=${playIndex}`
      )

      if (useLocalData) {
        void playLocalList(
          listDetailInfo.id,
          fullList.length ? fullList : listDetailInfo.list,
          playIndex
        )
        return
      }
      void handlePlay(
        listDetailInfo.id,
        listDetailInfo.source,
        fullList.length ? fullList : listDetailInfo.list,
        playIndex
      )
    }

    const handleRefresh: OnlineListProps['onRefresh'] = () => {
      if (useLocalData) return
      const page = 1
      const generation = beginDetailRefresh()
      const metadataAtStart = acceptedMetadataGeneration.current
      fullLoadedRef.current = false
      fullLoadRef.current = null
      listRef.current?.setStatus('refreshing')
      const source = info.source
      const id = info.id
      console.log(`[LIST][detail] pull_to_refresh source=${source} id=${id} page=${page}`)
      const request = fetchPage(page, true)
      const fetchedGeneration = getPlaylistDetailGeneration(source, id)
      request.then((listDetail) => {
          if (!canUseRead(generation)) return
          displayedGeneration.current = fetchedGeneration
          const result = mergeLoadedWrites(setListDetail(listDetail, id, page))
              preserveMetadataAfterRead(metadataAtStart)
          logListHead(
            'refresh_done (display_order)',
            result.list,
            `source=${source} id=${id} page=${page} maxPage=${result.maxPage}`
          )
          fullListRef.current = result.list
          const filtered = filterList(result.list, searchText)
          listRef.current?.setList(filtered)
          listRef.current?.setStatus(result.maxPage <= result.page ? 'end' : 'idle')
          if (acceptedMetadataGeneration.current === metadataAtStart)
            onDetailLoaded?.(createDetailInfo(result.info, result.total))
        })
        .catch((err) => {
          if (!canUseRead(generation)) return
          console.error(
            `[LIST][detail] refresh_failed id=${id} source=${source} page=${page} name=${err?.name} message=${err?.message} stack=${err?.stack}`,
            err instanceof Error ? err.message : err
          )
          if (songlistState.listDetailInfo.list.length && page == 1) clearListDetail()
          listRef.current?.setStatus('error')
        })
    }

    const handleLoadMore: OnlineListProps['onLoadMore'] = () => {
      if (useLocalData || silentGeneration.current === readGeneration.current) return
      listRef.current?.setStatus('loading')
      const source = info.source
      const id = info.id
      const storeIsThisList =
        songlistState.listDetailInfo.source === source && songlistState.listDetailInfo.id === id
      const loadedCount = storeIsThisList ? songlistState.listDetailInfo.list.length : 0
      const page = loadedCount ? songlistState.listDetailInfo.page + 1 : 1
      console.log(
        `[LIST][detail] load_more_or_retry source=${source} id=${id} page=${page} loaded=${loadedCount} store_is_this_list=${storeIsThisList}`
      )
      const rebuild = !loader && needsPlaylistPageRebuild(source, id, page, displayedGeneration.current)
      const generation = rebuild ? beginDetailRefresh() : readGeneration.current
      const request = rebuild ? getFreshPlaylistPrefix(source, id, page) : fetchPage(page)
      const fetchedGeneration = getPlaylistDetailGeneration(source, id)
      request
        .then((listDetail) => {
          if (!canUseRead(generation)) return
          displayedGeneration.current = fetchedGeneration
          const cachedMetadata = { cover: songlistState.listDetailInfo.info.img || '', total: songlistState.listDetailInfo.total }
          const result = mergeLoadedWrites(setListDetail(listDetail, id, rebuild ? 1 : page))
          if (!rebuild && acceptedMetadata.current) applyCachedPlaylistMetadata(source, id, cachedMetadata)
          if (rebuild) result.page = listDetail.page
          if (page === 1 || rebuild) {
            fullListRef.current = [...result.list]
          } else {
            const existingIds = new Set(fullListRef.current.map((m) => m.id))
            const newSongs = result.list.filter((m) => !existingIds.has(m.id))
            fullListRef.current = [...fullListRef.current, ...newSongs]
          }
          const filtered = searchText.trim()
            ? filterList(fullListRef.current, searchText)
            : fullListRef.current
          logListHead(
            'load_more_done (display_order)',
            fullListRef.current,
            `source=${source} id=${id} page=${page} maxPage=${result.maxPage}`
          )
          listRef.current?.setList(filtered)
          listRef.current?.setStatus(result.maxPage <= result.page ? 'end' : 'idle')
        })
        .catch((err) => {
          if (!canUseRead(generation)) return
          console.error(
            `[LIST][detail] load_more_or_retry_failed id=${id} source=${source} page=${page} loaded=${
              fullListRef.current.length
            } name=${err?.name} message=${err?.message} stack=${err?.stack}`,
            err instanceof Error ? err.message : err
          )
          if (songlistState.listDetailInfo.list.length && page == 1) clearListDetail()
          listRef.current?.setStatus('error')
        })
    }

    const handleFavoriteRemoved = useCallback((item: LX.Music.MusicInfoOnline) => {
      if (isUnmountedRef.current) return
      const list = fullListRef.current.filter((entry) => entry.id !== item.id)
      if (list.length === fullListRef.current.length) return
      fullListRef.current = list
      if (heartSource) recordPlaylistTrackChanges({ source: heartSource, listId: info.id, removed: [item] }, journal.current)
      const text = searchTextRef.current.trim()
      listRef.current?.setList(text ? filterList(list, text, isFuzzySearch) : list)
      const detail = songlistState.listDetailInfo
      if (detail.source === info.source && detail.id === info.id) {
        detail.list = list
        detail.total = Math.max(0, detail.total - 1)
      }
    }, [heartSource, info.id, info.source, isFuzzySearch])

    const handleListUpdate = useCallback((newList: LX.Music.MusicInfoOnline[]) => {
      if (isUnmountedRef.current || searchTextRef.current.trim()) return
      songlistState.listDetailInfo.list = newList
    }, [])

    return (
      <OnlineList
        componentId={componentId}
        ref={listRef}
        onPlayList={handlePlayList}
        onRefresh={handleRefresh}
        onLoadMore={handleLoadMore}
        onListUpdate={handleListUpdate}
        onFavoriteRemoved={handleFavoriteRemoved}
        favoriteRowsSource={favoriteRowsSource}
        listId={locateKey}
        locateListId={locateKey}
        isCreator={finalIsCreator}
        playingId={playingId}
        playListOnPress={playListOnPress}
        useLocalData={useLocalData}
        ListHeaderComponent={ListHeaderComponent}
        selectionActionsInHeader
        /*
          2026-11-05: "select all" has to select the **whole playlist**, not just the pages
          already loaded (a 545-song list could only reach 30). The existing `ensureFullList`
          (the one shared with search and add-to-playlist) is handed to the list, so select-all
          pulls everything first and then selects.
        */
        onEnsureAll={ensureFullList}
        onChangePosition={onChangePosition}
        onToggleSource={onToggleSource}
        variant="card"
        showIndex
      />
    )
  }
)
