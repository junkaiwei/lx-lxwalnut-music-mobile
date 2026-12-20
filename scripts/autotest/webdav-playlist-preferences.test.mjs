import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
const load = (path, mocks = {}) => {
  const exports = {}
  const { outputText } = ts.transpileModule(read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  })
  runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), 'Mock required for ' + name)
      return mocks[name]
    },
  }, { filename: path })
  return exports
}

const protocol = load('src/core/sync/platformPlaylistPreferences.ts')
const example = () => ({
  type: 'lx-platform-playlist-preferences',
  version: 1,
  selection: { wy: { mode: 'exclude', ids: ['own-wy'] }, tx: { mode: 'include', ids: ['123'] } },
  entries: [
    { source: 'wy', remoteId: 'own-wy', autoUpdate: true },
    { source: 'tx', remoteId: '123', autoUpdate: false, writeback: { enabled: true, ownerId: 'qq-owner' } },
  ],
})
const portable = (value) => JSON.parse(JSON.stringify(value))

const harness = () => {
  const settings = { setting: {
    'sync.webdav.url': 'https://example.invalid/dav',
    'sync.webdav.username': 'fake-user',
    'sync.webdav.password': 'not-a-real-password',
    'sync.webdav.path': '/music/shared/',
  } }
  const paths = []
  const snapshots = new Map()
  let response = async () => JSON.stringify(example())
  const api = load('src/core/sync/webdavPlaylistPreferences.ts', {
    'react-native-quick-md5': { stringMd5: (text) => createHash('md5').update(text).digest('hex') },
    '@/plugins/storage': {
      getData: async (key) => snapshots.get(key),
      saveData: async (key, value) => snapshots.set(key, value),
    },
    '@/store/setting/state': settings,
    '@/utils/webdav': {
      downloadFile: async (path) => { paths.push(path); return response() },
    },
    './platformPlaylistPreferences': protocol,
  })
  return {
    ...api, paths, snapshots, settings: settings.setting, reply: (fn) => { response = fn },
  }
}

test('LX-X restores the dedicated WebDAV file into a durable, credential-free read-only copy', async () => {
  const h = harness()
  const result = await h.restorePlatformPlaylistPreferences()
  assert.equal(result.status, 'restored')
  assert.deepEqual(h.paths, ['/music/shared/platform_playlist_preferences.v1.json'])
  const restored = await h.getCachedPlatformPlaylistPreferences()
  assert.deepEqual(portable(restored.preferences), example())
  const storedWire = JSON.stringify([...h.snapshots])
  assert.doesNotMatch(storedWire, /not-a-real-password|fake-user|example\.invalid/)
  assert.equal(h.snapshots.size, 1)
  assert.deepEqual(h.paths, ['/music/shared/platform_playlist_preferences.v1.json'])
})

test('missing, invalid and unsupported snapshots leave the previous local copy intact', async () => {
  const h = harness()
  await h.restorePlatformPlaylistPreferences()
  const previous = await h.getCachedPlatformPlaylistPreferences()
  for (const [body, expected] of [
    [null, 'missing'],
    ['not-json', 'invalid'],
    [JSON.stringify({ ...example(), version: 2 }), 'invalid'],
    [JSON.stringify({ ...example(), password: 'should-not-be-cached' }), 'invalid'],
    [JSON.stringify({ ...example(), selection: { unknowable: { mode: 'all', ids: [] } } }), 'invalid'],
    [JSON.stringify({ ...example(), entries: [{ ...example().entries[1], writeback: { ...example().entries[1].writeback, token: 'not-allowed' } }] }), 'invalid'],
  ]) {
    h.reply(async () => body)
    assert.equal((await h.restorePlatformPlaylistPreferences()).status, expected)
    assert.deepEqual(portable(await h.getCachedPlatformPlaylistPreferences()), portable(previous))
  }
})

test('cache is scoped to server/account/folder and a response cannot be saved under another configuration', async () => {
  const h = harness()
  await h.restorePlatformPlaylistPreferences()
  let finish
  h.reply(() => new Promise((resolve) => { finish = resolve }))
  const pending = h.restorePlatformPlaylistPreferences()
  h.settings['sync.webdav.path'] = '/'
  finish(JSON.stringify(example()))
  assert.equal((await pending).status, 'changed')
  assert.equal(await h.getCachedPlatformPlaylistPreferences(), null)
  h.reply(async () => JSON.stringify(example()))
  assert.equal((await h.restorePlatformPlaylistPreferences()).status, 'restored')
  assert.equal(h.paths.at(-1), '/platform_playlist_preferences.v1.json')
  h.settings['sync.webdav.username'] = 'another-fake-user'
  assert.equal(await h.getCachedPlatformPlaylistPreferences(), null)
  h.settings['sync.webdav.url'] = ''
  assert.equal((await h.restorePlatformPlaylistPreferences()).status, 'disabled')
})

test('backup contract preserves same-ID entries on different platforms and rejects duplicates within a platform', () => {
  const source = example()
  const wy = { ...source.entries[0], remoteId: '123' }
  const tx = source.entries[1]
  assert.deepEqual(portable(protocol.parsePlatformPlaylistPreferences({ ...source, entries: [wy, tx] }).entries), [wy, tx])
  assert.throws(() => protocol.parsePlatformPlaylistPreferences({ ...source, entries: [tx, tx] }))
  const sync = read('src/screens/Home/Views/Setting/settings/Sync/index.tsx')
  assert.match(sync, /读取桌面歌单设置/)
  assert.match(sync, /不会启用桌面的自动更新和回传/)
  assert.doesNotMatch(read('src/core/sync/webdavPlaylistPreferences.ts'), /uploadFile|updateSetting|saveListUpdateInfo/)
})

test('real WebDAV GET uses current imported account and password, not a stale client', async () => {
  const settings = { setting: {
    'sync.webdav.url': 'https://a.example.invalid',
    'sync.webdav.username': 'fake-user-a',
    'sync.webdav.password': 'fake-password-a',
    'sync.webdav.path': '/music/',
  } }
  const clients = []
  const reads = []
  const webdav = load('src/utils/webdav.ts', {
    webdav: {
      createClient(url, { username, password }) {
        const identity = url.includes('a.example') ? 'file-from-A' : 'file-from-B'
        clients.push([url, username, password])
        return {
          async getFileContents(path) {
            reads.push([identity, path])
            const profile = example()
            profile.entries[0].remoteId = identity
            return JSON.stringify(profile)
          },
        }
      },
    },
    buffer: { Buffer },
    'rn-fetch-blob': {},
    '@/store/setting/state': settings,
    '@/core/webdavMusic/logger': { webDAVLog: { error() {}, warn() {} } },
  })
  const snapshots = new Map()
  const api = load('src/core/sync/webdavPlaylistPreferences.ts', {
    'react-native-quick-md5': { stringMd5: (text) => createHash('md5').update(text).digest('hex') },
    '@/plugins/storage': {
      getData: async (key) => snapshots.get(key),
      saveData: async (key, value) => snapshots.set(key, value),
    },
    '@/store/setting/state': settings,
    '@/utils/webdav': webdav,
    './platformPlaylistPreferences': protocol,
  })
  assert.equal((await api.restorePlatformPlaylistPreferences()).status, 'restored')
  assert.equal((await api.getCachedPlatformPlaylistPreferences()).preferences.entries[0].remoteId, 'file-from-A')
  await api.restorePlatformPlaylistPreferences()
  assert.equal(clients.length, 1, 'same settings reuse the existing client')

  // Backup import replaces settings without going through the WebDAV settings form.
  settings.setting = {
    ...settings.setting,
    'sync.webdav.url': 'https://b.example.invalid',
    'sync.webdav.username': 'fake-user-b',
    'sync.webdav.password': 'fake-password-b',
  }
  assert.equal(await api.getCachedPlatformPlaylistPreferences(), null)
  assert.equal((await api.restorePlatformPlaylistPreferences()).status, 'restored')
  assert.equal((await api.getCachedPlatformPlaylistPreferences()).preferences.entries[0].remoteId, 'file-from-B')
  assert.equal(reads.at(-1)[0], 'file-from-B')
  assert.equal(clients.length, 2)

  settings.setting['sync.webdav.password'] = 'fake-password-b-rotated'
  await api.restorePlatformPlaylistPreferences()
  assert.deepEqual(clients.at(-1), ['https://b.example.invalid', 'fake-user-b', 'fake-password-b-rotated'])
  assert.equal(clients.length, 3)
  webdav.resetClient()
  await api.restorePlatformPlaylistPreferences()
  assert.equal(clients.length, 4)
  assert.doesNotMatch(JSON.stringify([...snapshots]), /fake-password|fake-user|example\.invalid/)
})
