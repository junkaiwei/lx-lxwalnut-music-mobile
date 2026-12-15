import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const code = ts.transpileModule(
  readFileSync(new URL('../../src/screens/Home/Vertical/homeFeed.ts', import.meta.url), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }
).outputText
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve))
const deferred = () => {
  let resolve
  const promise = new Promise((yes) => { resolve = yes })
  return { promise, resolve }
}
const song = (id) => ({ id, meta: { songId: id } })
const daily = (platform) => platform === 'tx'
  ? { playlistIds: ['987654'], songs: [] }
  : { playlistIds: [], songs: [song(platform)] }

function createHarness(loadDaily = async (platform) => daily(platform)) {
  const calls = []
  const builds = []
  const listeners = []
  const disk = new Map()
  const settings = { 'common.tx_cookie': 'A', 'common.wy_cookie': 'B', 'common.kg_cookie': 'C' }
  const marks = { tx: 'tx-A', wy: 'wy-B', kg: 'kg-C' }
  let day = '2026-12-15'
  const fallbacks = async () => ({ list: [] })
  const sdk = Object.fromEntries(['tx', 'wy', 'kg'].map((source) => [source, {
    homeFeed: { getArtists: fallbacks, getMvs: fallbacks },
    songList: { getList: async () => { builds.push(source); return { list: [] } } },
    artist: { getSimilar: fallbacks },
    extended: { getRoamSongs: fallbacks },
  }]))
  const mocks = {
    '@/utils/musicSdk': { default: sdk },
    '@/utils': { normalizeOnlineMusicInfo: (items) => items },
    '@/store/setting/state': { default: { setting: settings } },
    '@/core/onlineVisibility': { isOnlinePlatformVisible: (source) => ['tx', 'wy', 'kg'].includes(source) },
    '@/plugins/storage': {
      getData: async (key) => disk.get(key),
      getDataMultiple: async (keys) => keys.map((key) => [key, disk.get(key)]),
      saveData: async (key, value) => { disk.set(key, value) },
    },
    '@/core/leaderboard': {},
    '@/utils/musicSdk/tx/dailyRec': { default: {
      getGuessRecommend: fallbacks, getRecommendNewsong: fallbacks,
      getRadarRecommend: fallbacks, getHomeRecommendSongs: fallbacks,
    } },
    '@/utils/musicSdk/kg/dailyRec': { default: { getNewSongs: fallbacks } },
    '@/utils/musicSdk/wy/dailyRec': { default: { getSimilarSongs: fallbacks, getRecPlaylists: fallbacks } },
    '@/utils/musicSdk/wy/homeFeed': { default: { getNewAlbums: fallbacks, getNewSongs: fallbacks } },
    '@/core/dailyRecommendation': {
      getRecommendationAccountKey: (source) => marks[source],
      getRecommendationDayKey: () => day,
      preloadDailyRecommendation: (source, options) => { calls.push([source, !!options?.force]); return loadDaily(source) },
    },
    './boardCovers': { fetchBoardCovers: async () => new Map() },
    './roamRec': { loadRoamSelection: async () => null, randomRoamSelection: () => ({ mode: 'DEFAULT' }) },
  }
  const exports = {}
  runInNewContext(code, {
    console: { warn() {}, log() {} }, exports, require: (id) => {
      assert.ok(mocks[id], `unexpected import ${id}`)
      return mocks[id]
    },
    global: { state_event: { on: (_, listener) => listeners.push(listener) } },
  })
  return {
    ...exports, calls, builds, disk,
    setDay: (value) => { day = value },
    setAccount: (platform, account, cookie = account) => {
      marks[platform] = account
      settings[`common.${platform}_cookie`] = cookie
      for (const listener of listeners) listener([`common.${platform}_cookie`])
    },
  }
}

test('cold preload starts the selected platform first, then starts the remaining platforms serially', async () => {
  const tx = deferred(), wy = deferred(), kg = deferred()
  const flights = { tx, wy, kg }
  const h = createHarness((source) => flights[source].promise)
  h.startHomeFeedPreload('tx')
  assert.equal(h.calls.length, 0)
  await yieldTurn()
  assert.deepEqual(h.calls, [['tx', false]])
  const same = h.fetchFeed('tx')
  assert.equal(h.fetchFeed('tx'), same)
  tx.resolve(daily('tx'))
  await same
  await yieldTurn()
  assert.deepEqual(h.calls, [['tx', false], ['wy', false]])
  assert.equal(h.cachedFeed('tx').featureCards[0].qqDaily, true)
  assert.equal(h.cachedFeed('tx').featureCards[0].songs.length, 0)
  wy.resolve(daily('wy'))
  await yieldTurn()
  assert.ok(h.calls.some(([p]) => p === 'kg'))
  kg.resolve(daily('kg'))
  await yieldTurn()
})

test('on-demand and manual refresh reuse in-flight work; manual refresh stays on the current platform', async () => {
  const h = createHarness()
  const first = h.fetchFeed('tx')
  assert.equal(h.fetchFeed('tx'), first)
  await first
  await h.fetchFeed('tx')
  assert.deepEqual(h.calls, [['tx', false]])
  await h.fetchFeed('tx', true)
  assert.deepEqual(h.calls, [['tx', false], ['tx', true]])
})

test('next day replaces or removes just the daily card without refetching the rest of the home feed', async () => {
  let gone = false
  const h = createHarness(async () => gone ? { playlistIds: [], songs: [] } : daily('tx'))
  const first = await h.fetchFeed('tx')
  assert.equal(first.featureCards[0].qqDaily, true)
  const builds = h.builds.length
  gone = true
  h.setDay('2026-12-16')
  const fresh = await h.fetchFeed('tx')
  assert.equal(fresh.featureCards.length, 0)
  assert.equal(h.cachedFeed('tx').featureCards.length, 0)
  assert.equal(h.builds.length, builds)
  assert.deepEqual(h.calls, [['tx', false], ['tx', false]])
})

test('same-account cookie rotation keeps the cache; switched accounts cannot publish old results', async () => {
  const old = deferred()
  let firstTx = true
  const h = createHarness(async (source) => {
    if (source === 'tx' && firstTx) {
      firstTx = false
      return old.promise
    }
    return { playlistIds: [], songs: [song('guest')] }
  })
  h.startHomeFeedPreload('tx')
  await yieldTurn()
  const before = h.fetchFeed('tx')
  h.setAccount('tx', 'tx-A', 'renewed-A')
  assert.equal(h.fetchFeed('tx'), before)
  h.setAccount('tx', 'tx-B')
  h.setAccount('tx', 'tx-A')
  const now = h.fetchFeed('tx')
  assert.notEqual(now, before)
  old.resolve(daily('tx'))
  const stale = await before
  assert.equal(stale.featureCards.length, 0)
  await now
  assert.notEqual(h.cachedFeed('tx')?.featureCards?.[0]?.qqDaily, true)
})

test('a disk snapshot cannot hydrate another account', async () => {
  const h = createHarness()
  await h.fetchFeed('tx')
  h.setAccount('tx', 'different')
  assert.equal((await h.loadForFirstFrame('tx'))?.loginMark, undefined)
})
