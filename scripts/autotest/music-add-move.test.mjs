import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const path = '../../src/components/MusicAddModal/MusicAddModal.tsx'
const { outputText, diagnostics } = ts.transpileModule(
  readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  }
)
assert.deepEqual(diagnostics, [])

const modalFixture = (source, {
  isMove = true,
  trackSource = source,
  addResult,
  failLocalRemove = false,
  switchDuringAdd = false,
} = {}) => {
  const actions = []
  let currentVersion = 1
  const musicInfo = {
    id: trackSource + '_local_42', source: trackSource, name: 'song',
    meta: { songId: 42, hash: 'fake-hash' },
  }
  const fromListId = 'local-source-list'
  const listInfo = {
    wy: { id: '17' },
    tx: { id: 'tx__17' },
    kg: { id: 'kg__collection-id', listid: 17 },
  }[source]
  const add = async (...args) => {
    actions.push(['add', ...args])
    if (switchDuringAdd) currentVersion++
    return addResult ?? { success: true, confirmedIds: ['42'], isLikedPlaylist: true }
  }

  const isCurrentPlaylistAccount = (account) => account.version === currentVersion
  const jsx = (type, props) => ({ type, props })
  const List = () => {}
  const states = [{ musicInfo, listId: fromListId, isMove }, source]
  const mocks = {
    '@/core/platformPlaylists': {
      isOwnFavoriteList: (_account, id) => id === source + '__17',
      commitPlatformTracksWrite: (account, likes, apply, change) => {
        if (!isCurrentPlaylistAccount(account)) return false
        actions.push(['commit', likes, change.likes.ids[0], change.likes.liked])
        apply?.()
        return true
      },
    },
    '@/core/platformPlaylistSession': {
      capturePlaylistAccount: () => ({ source, cookie: 'fake-cookie', version: currentVersion }),
      isCurrentPlaylistAccount,
    },
    react: {
      forwardRef: (render) => render,
      useState: () => [states.shift(), () => {}],
      useRef: () => ({ current: { setVisible() {} } }),
      useEffect: () => {},
      useImperativeHandle: () => {},
    },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    '@/components/common/Dialog': 'Dialog',
    '@/components/common/Button': 'Button',
    '@/utils/tools': { toast: (message) => actions.push(['toast', message]) },
    './Title': 'Title',
    './List': List,
    '@/utils/musicSdk/wy/user': {
      manipulatePlaylistTracks: (method, id, songs, account) => {
        assert.equal(method, 'add')
        assert.equal(account.source, 'wy')
        return add(id, songs[0])
      },
    },
    '@/utils/musicSdk/tx/user': {
      addSongToPlaylist: (id, songs) => add(id, songs[0]),
    },
    '@/utils/musicSdk/tx/qqTrackIdentity': {
      getQQLikedSongKey: () => '42',
      resolveQQTrack: () => ({ songId: '42' }),
    },
    '@/utils/musicSdk/kg/utils/api': {
      addSongToPlaylist: (cookie, id, song) => add(cookie, id, song.hash),
    },
    '@/core/list': {
      removeListMusics: async (id, [songId]) => {
        actions.push(['remove-local', id, songId])
        if (failLocalRemove) throw new Error('local storage offline')
      },
    },
    '@/store/setting/state': {},
    '@/store/theme/hook': { useTheme: () => ({}) },
    '@/lang': { useI18n: () => (key, data) => key + (data ? ':' + data.message : '') },
    '@/utils/data': {},
    'react-native': { Text: 'Text', View: 'View' },
    '@/store/user/action.ts': {
      updateWySubscribedPlaylistTrackCount: (id, count) => actions.push(['count', id, count]),
    },
    '@/core/playlistTrackChanges': {
      publishPlaylistTrackChanges: (event) => {
        if (!event.added?.length && !event.removed?.length && !event.unconfirmed) return
        assert.equal(event.added[0], musicInfo)
        assert.equal(event.removed, undefined)
        actions.push(['publish', event.source, event.listId, event.likes])
      },
    },
    '@/utils/log': { log: { error() {} } },
  }
  const exports = {}
  runInNewContext(outputText, {
    Error,
    exports,
    require: (name) => {
      assert.ok(Object.hasOwn(mocks, name), 'Missing mock ' + name)
      return mocks[name]
    },
  })
  const tree = exports.default({ onAdded: () => actions.push(['onAdded']) })
  const list = tree.props.children.props.children.find((child) => child.type === List)
  return { actions, musicInfo, fromListId, choose: () => list.props.onPress(listInfo) }
}

test('single add and move share the same confirmed write and matching event on each platform', async () => {
  for (const source of ['wy', 'tx', 'kg']) {
    const plain = modalFixture(source, { isMove: false })
    const move = modalFixture(source)
    await Promise.all([plain.choose(), move.choose()])
    const shared = [
      source === 'kg' ? ['add', 'fake-cookie', 17, 'fake-hash'] : ['add', '17', '42'],
      ['commit', true, source === 'kg' ? 'fake-hash' : '42', true],
      ...(source === 'wy' ? [['count', '17', 1]] : []),
      ['publish', source, '17', true],
    ]
    assert.deepEqual(plain.actions, [
      ...shared, ['onAdded'], ['toast', 'list_edit_action_tip_add_success'],
    ])
    assert.deepEqual(move.actions, [
      ...shared,
      ['remove-local', move.fromListId, move.musicInfo.id],
      ['onAdded'], ['toast', 'list_edit_action_tip_move_success'],
    ])
  }
})

test('a failed source removal keeps the target change and reports the partial success', async () => {
  const f = modalFixture('kg', { failLocalRemove: true })
  await f.choose()
  assert.deepEqual(f.actions, [
    ['add', 'fake-cookie', 17, 'fake-hash'],
    ['commit', true, 'fake-hash', true],
    ['publish', 'kg', '17', true],
    ['remove-local', f.fromListId, f.musicInfo.id],
    ['toast', 'list_edit_action_tip_add_success，remove_failed_colon:local storage offline'],
  ])
})

test('unconfirmed QQ additions and confirmed writes from a stale account do not remove the source', async () => {
  const refused = modalFixture('tx', { addResult: { success: true, confirmedIds: [] } })
  await refused.choose()
  assert.deepEqual(refused.actions, [
    ['add', '17', '42'], ['toast', 'list_edit_action_tip_move_failed'],
  ])

  for (const source of ['wy', 'tx', 'kg']) {
    const f = modalFixture(source, { switchDuringAdd: true })
    await f.choose()
    assert.equal(f.actions.length, 1)
    assert.equal(f.actions[0][0], 'add')
  }
})


test('cross-platform WY and KG moves reject colliding foreign IDs without changing plain add', async () => {
  for (const source of ['wy', 'kg']) {
    const move = modalFixture(source, { trackSource: 'tx' })
    await move.choose()
    assert.deepEqual(move.actions, [['toast', source + '_source_only']])

    const add = modalFixture(source, { trackSource: 'tx', isMove: false })
    await add.choose()
    assert.equal(add.actions[0][0], 'add')
    assert.ok(!add.actions.some(([action]) => action === 'remove-local'))
    assert.deepEqual(add.actions.at(-1), ['toast', 'list_edit_action_tip_add_success'])
  }
})
