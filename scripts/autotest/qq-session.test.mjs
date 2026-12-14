import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const {
  mergeQQCookie,
  normalizeQQCookie,
  parseQQCookieCredential,
  QQAuthenticationError,
  QQ_RENEW_AGE,
  QQ_RETRY_BACKOFF,
  qqRenewalDue,
} = require('../../.tmp/autotest/src/utils/musicSdk/tx/qqCookie.js')
const { createQQSession } = require('../../.tmp/autotest/src/utils/musicSdk/tx/qqSession.js')
const playlistRequestModule = require('../../.tmp/autotest/src/core/platformPlaylistRequests.js')

const NOW = 1700000000000
const payload = (id = '12345', key = 'fake-old', created = NOW - QQ_RENEW_AGE) =>
  `uin=${id}; qm_keyst=${key}; psrf_qqopenid=fake-open; psrf_qqaccess_token=fake-access; psrf_qqrefresh_token=fake-refresh; psrf_musickey_createtime=${created / 1000}`
const pause = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const harness = ({ original = payload(), verify = async () => ({ name: 'test' }), renew } = {}) => {
  let saved = original
  let time = NOW
  const writes = []
  const statuses = []
  const calls = []
  const session = createQQSession({
    now: () => time,
    getCookie: () => saved,
    writeCookie: (cookie) => {
      writes.push(cookie)
      saved = cookie
    },
    setStatus: (snapshot, status) => statuses.push([snapshot.cookie, status]),
    verify,
    renew: (cookie, kind) => {
      calls.push([cookie, kind])
      return (
        renew?.(cookie, kind) ??
        Promise.resolve({ result: 'ok', cookie: mergeQQCookie(cookie, { qm_keyst: 'fake-new' }) })
      )
    },
  })
  return {
    ...session,
    writes,
    statuses,
    calls,
    advance: (ms) => {
      time += ms
    },
    replace: (cookie) => {
      saved = cookie
      session.observe()
    },
    get: () => saved,
  }
}

test('QQ Cookie parser preserves large IDs, duplicate values, case, and separators', () => {
  const cookie =
    'Cookie: UIN=o00090071992547409931234; qqmusic_key=old; QQMusic_Key=x==&t=1; qqmusic_key=undefined; x=left=right&value=ok'
  const parsed = parseQQCookieCredential(cookie)
  assert.equal(parsed.musicid, '90071992547409931234')
  assert.equal(parsed.musickey, 'x==&t=1')
  assert.equal(parsed.get('x'), 'left=right&value=ok')
  assert.match(normalizeQQCookie(cookie), /QQMusic_Key=x==&t=1/)
  assert.equal(parseQQCookieCredential('uin=3; qm_keyst='), null)
  const merged = mergeQQCookie(cookie, { qqmusic_key: 'next', x: '', absent: '' })
  assert.equal(parseQQCookieCredential(merged).get('x'), 'left=right&value=ok')
  assert.equal(
    parseQQCookieCredential(mergeQQCookie(cookie, { qqmusic_key: 'x; uin=1' })).musicid,
    parsed.musicid
  )
})

test('WeChat key keeps WeChat identity even beside complete stale QQ tokens', async () => {
  const cookie = payload() + '; wxuin=18446744073709551616; tmelogintype=1; qqmusic_key=W_X_fake'
  const parsed = parseQQCookieCredential(cookie)
  assert.equal(parsed.musicid, '18446744073709551616')
  assert.equal(parsed.kind, 'wechat')
  assert.equal(parsed.webRefresh, false)
  const q = harness({ original: cookie })
  await q.run('startup')
  assert.equal(q.calls.length, 0)
  assert.equal(q.statuses.at(-1)[1], 'valid')
})

test('fresh credential checks, expiry metadata and 24h fallback', async () => {
  const fresh = payload('12345', 'fake-old', NOW)
  const q = harness({ original: fresh })
  await q.run('startup')
  await q.run('foreground')
  await q.run('hourly')
  assert.equal(q.calls.length, 0)
  assert.equal(qqRenewalDue(fresh + '; psrf_access_token_expiresAt=1', NOW), false)
  assert.equal(qqRenewalDue(fresh + '; key_expires_in=7200', NOW + 5760000), true)
  assert.equal(qqRenewalDue(fresh + '; keyExpiresIn=7200', NOW + 5759999), false)
  assert.equal(qqRenewalDue(fresh + '; psrf_musickey_expiresAt=1700007200', NOW + 3599999), false)
  q.advance(QQ_RENEW_AGE)
  const result = await q.run('hourly')
  assert.equal(result.rotated, true)
  assert.equal(q.calls.length, 1)
  assert.match(q.get(), /qm_keyst=fake-new/)
})

test('startup, foreground and rejection join one renewal and keep account lineage', async () => {
  const renew = pause()
  const q = harness({ renew: () => renew.promise })
  const original = q.observe()
  const a = q.run('startup')
  const b = q.run('foreground')
  const c = q.run('authFailure')
  assert.equal(a, b)
  assert.equal(a, c)
  renew.resolve({ result: 'ok', cookie: payload('12345', 'fake-new', NOW) })
  await Promise.all([a, b, c])
  assert.equal(q.calls.length, 1)
  assert.equal(q.writes.length, 1)
  assert.notEqual(q.observe().version, original.version)
  assert.equal(q.observe().accountVersion, original.accountVersion)
})

for (const [name, replacements] of [
  ['logout', ['']],
  ['A→B', [payload('23456', 'second')]],
  ['A→B→A', [payload('23456', 'second'), payload()]],
]) {
  for (const outcome of ['success', 'failure']) {
    test(`${name}: stale ${outcome} cannot write or change login status`, async () => {
      const renew = pause()
      const q = harness({ renew: () => renew.promise })
      const attempt = q.run('startup')
      await Promise.resolve()
      assert.equal(q.calls.length, 1)
      for (const cookie of replacements) q.replace(cookie)
      if (outcome === 'success')
        renew.resolve({ result: 'ok', cookie: payload('12345', 'fake-new') })
      else renew.reject(new Error('fake network secret not for logs'))
      assert.equal((await attempt).reason, 'stale')
      assert.equal(q.writes.length, 0)
      assert.deepEqual(
        q.statuses.map(([, status]) => status),
        ['checking']
      )
      assert.equal(q.get(), replacements.at(-1))
    })
  }
}

test('temporary errors preserve cookie and pending retry returns after 30 minutes', async () => {
  const original = payload()
  const q = harness({
    original,
    verify: async () => {
      throw new QQAuthenticationError()
    },
    renew: async () => ({ result: 'unknown' }),
  })
  await q.run('authFailure')
  await q.run('foreground')
  q.advance(QQ_RETRY_BACKOFF - 1)
  await q.run('authFailure')
  assert.equal(q.calls.length, 1)
  assert.equal(q.get(), original)
  assert.equal(q.statuses.at(-1)[1], 'error')
  q.advance(1)
  await q.run('foreground')
  assert.equal(q.calls.length, 2)
})

test('only an authenticated rejection and an unusable renewal can mark QQ expired', async () => {
  const q = harness({
    verify: async () => {
      throw new QQAuthenticationError()
    },
    renew: async () => ({ result: 'rejected' }),
  })
  await q.run('authFailure')
  assert.equal(q.statuses.at(-1)[1], 'expired')
  await q.run('authFailure')
  assert.equal(q.statuses.at(-1)[1], 'expired')
  assert.equal(q.calls.length, 1)
  assert.equal(q.writes.length, 0)
})

const txCookieModule = require('../../.tmp/autotest/src/utils/musicSdk/tx/qqCookie.js')

const load = (path, mocks, globals = {}, extra = '') => {
  const file = new URL('../../' + path, import.meta.url)
  const module = ts.transpileModule(readFileSync(file, 'utf8') + extra, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  })
  assert.deepEqual(module.diagnostics, [])
  const exports = {}
  runInNewContext(
    module.outputText,
    {
      exports,
      require(id) {
        assert.ok(Object.hasOwn(mocks, id), 'Missing mock ' + id)
        return mocks[id]
      },
      ...globals,
    },
    { filename: path }
  )
  return exports
}

const businessAccess = (q) => {
  const value = load('src/utils/musicSdk/tx/qqSessionAccess.ts', {
    '@/store/setting/state': { setting: { 'common.tx_cookie': q.get() } },
    './qqCookie': txCookieModule,
  })
  value.bindQQSession(q)
  return value
}

test('business request replays one read after verified renewal; failed replay is not repeated', async () => {
  const q = harness({
    verify: async (cookie) => {
      if (cookie.includes('fake-old')) throw new QQAuthenticationError()
      return { name: 'Fake' }
    },
  })
  const api = businessAccess(q)
  const requests = []
  await assert.rejects(
    api.withQQBusinessAuth(
      q.observe(),
      true,
      async (cookie) => {
        requests.push(cookie)
        return { code: 1000 }
      },
      api.hasQQAuthenticationRejection
    ),
    QQAuthenticationError
  )
  assert.equal(requests.length, 2)
  assert.match(requests[0], /fake-old/)
  assert.match(requests[1], /fake-new/)
  assert.equal(q.writes.length, 1)
})

test('business write is not replayed even when the account can be renewed', async () => {
  const q = harness()
  const api = businessAccess(q)
  let writes = 0
  await assert.rejects(
    api.withQQBusinessAuth(
      q.observe(),
      false,
      async () => {
        writes++
        return { req_0: { data: { retCode: 1000 } } }
      },
      api.hasQQAuthenticationRejection
    ),
    QQAuthenticationError
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes, 1)
  assert.equal(q.calls.length, 1)
})

test('business rejection from an old A request cannot affect the new A session', async () => {
  const q = harness()
  const api = businessAccess(q)
  const reply = pause()
  const task = api.withQQBusinessAuth(
    q.observe(),
    true,
    () => reply.promise,
    api.hasQQAuthenticationRejection
  )
  q.replace(payload('23456'))
  q.replace(payload())
  reply.resolve({ code: 1000 })
  await assert.rejects(task, QQAuthenticationError)
  assert.equal(q.calls.length, 0)
})

test('web renewal uses the verified QQ request format and merges sparse or 72-hour credentials', async () => {
  let responseCode = 0
  let keyExpiresIn
  let bodySent = ''
  const logs = []
  const { requestQQCredentialRenewal } = load('src/utils/musicSdk/tx/login.ts', {
    'node-forge': {},
    './utils/crypto': {},
    '@/utils/request': {},
    '@/utils/log': { log: {}, devLog: (value) => logs.push(value) },
    './qqCookie': txCookieModule,
    './qqAuthRequest': {
      postQQAuth: async (_cookie, wire) => {
        bodySent = wire
        return {
          statusCode: 200,
          body: {
            code: responseCode,
            req_0: {
              code: 0,
              data: {
                musickey: 'fake-new',
                musickeyCreateTime: NOW / 1000,
                keyExpiresIn,
                refresh_token: 'fake-new-refresh==&x=1',
              },
            },
          },
        }
      },
    },
  })
  const id = '90071992547409931234'
  const original =
    payload(id) + '; tmeLoginType=7; misc=x=y&z=1; psrf_musickey_expiresAt=1700002000'
  const result = await requestQQCredentialRenewal(original)
  const { comm, req_0: request } = JSON.parse(bodySent)
  assert.match(bodySent, new RegExp(`"uin":${id},`))
  assert.match(bodySent, new RegExp(`"musicid":${id},`))
  assert.deepEqual(comm, {
    uin: Number(id),
    format: 'json',
    ct: 24,
    cv: 0,
    authst: 'fake-old',
    tmeLoginType: 7,
  })
  assert.equal(request.param.str_musicid, id)
  assert.equal(result.result, 'ok')
  const merged = parseQQCookieCredential(result.cookie)
  assert.equal(merged.musickey, 'fake-new')
  assert.equal(merged.get('qm_keyst'), 'fake-new')
  assert.equal(merged.get('psrf_qqrefresh_token'), 'fake-new-refresh==&x=1')
  assert.equal(merged.get('psrf_qqaccess_token'), 'fake-access')
  assert.equal(merged.get('misc'), 'x=y&z=1')
  assert.equal(merged.get('psrf_musickey_expiresAt'), '')
  assert.equal((await requestQQCredentialRenewal(payload(id))).result, 'ok')
  assert.equal(JSON.parse(bodySent).comm.tmeLoginType, 2)
  keyExpiresIn = 259200
  const timed = await requestQQCredentialRenewal(original)
  assert.equal(timed.result, 'ok')
  assert.equal(
    parseQQCookieCredential(timed.cookie).get('psrf_musickey_expiresAt'),
    String(NOW / 1000 + 259200)
  )
  assert.ok(!logs.join('\n').includes('fake-new'))
  responseCode = 1000
  assert.equal((await requestQQCredentialRenewal(original)).result, 'rejected')
})

test('web auth transport rejects redirects and does not log server or network secret', async () => {
  let requested
  let statusCode = 302
  const { postQQAuth } = load('src/utils/musicSdk/tx/qqAuthRequest.ts', {
    'rn-fetch-blob': {
      config: (options) => ({
        fetch: async (...args) => {
          requested = { options, args }
          if (statusCode === 0) throw new Error('fake-explicit-secret')
          return {
            info: () => ({ status: statusCode }),
            json: () => assert.fail('redirect body must not parse'),
          }
        },
      }),
    },
  })
  assert.equal((await postQQAuth('fake-cookie', '{}')).statusCode, 302)
  assert.equal(requested.options.followRedirect, false)
  assert.equal(requested.args[1], 'https://u.y.qq.com/cgi-bin/musicu.fcg')
  statusCode = 0
  await assert.rejects(
    postQQAuth('fake-cookie', '{}'),
    (error) => /请求失败/.test(error.message) && !error.message.includes('fake-explicit-secret')
  )
})

test('QQ Cookie header is injected once and only for the genuine HTTPS authority', async () => {
  const { handleRequestData } = load(
    'src/utils/request.js',
    {
      'react-native-background-timer': {},
      './message': {},
      './musicSdk/options': {},
      pako: {},
      '@/store/setting/state': {
        setting: { 'common.tx_cookie': 'uin=12345; qqmusic_key=fake-default' },
      },
      '@/utils/cookie': {},
      './musicSdk/tx/qqCookie': txCookieModule,
      '@/utils/log': {},
    },
    {},
    '\nexport { handleRequestData }'
  )
  const real = await handleRequestData('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    headers: { cookie: 'uin=2; qm_keyst=old', COOKIE: 'uin=5; qm_keyst=exact==&p=1' },
  })
  const keys = Object.keys(real.headers).filter((name) => name.toLowerCase() === 'cookie')
  assert.deepEqual(keys, ['Cookie'])
  assert.equal(real.headers.Cookie, 'uin=5; qm_keyst=exact==&p=1')
  const implicit = await handleRequestData('https://u.y.qq.com:443/cgi-bin/musicu.fcg', {})
  assert.match(implicit.headers.Cookie, /fake-default/)
  for (const url of [
    'https://u.y.qq.com:443@attacker.example/',
    'https://u.y.qq.com.attacker.example/',
    'https://wrong.example/?https://u.y.qq.com/',
    'http://u.y.qq.com/',
  ]) {
    assert.equal((await handleRequestData(url, {})).headers.Cookie, undefined)
  }
})

test('web identity accepts only an authenticated self-profile response, not an empty success envelope', async () => {
  const cookie = payload('90071992547409931234') + '; login_type=1; tmeLoginType=2'
  let body = { code: 0 }
  let wire
  const { default: user } = load('src/utils/musicSdk/tx/user.ts', {
    '@/core/platformPlaylistRequests': playlistRequestModule,
    '../../request': {},
    './utils/crypto': {},
    '@/utils/log': {},
    '@/utils/accountInfo': {
      extractAccountInfo: (profile) => ({ name: profile.nick, avatar: '' }),
    },
    './login': { parseQQCookieCredential },
    './qqCookie': txCookieModule,
    './qqSessionAccess': { hasQQAuthenticationRejection: (value) => value?.code === 1000 },
    './qqAuthRequest': {
      postQQAuth: async (captured, text) => {
        assert.equal(captured, cookie)
        wire = text
        return { statusCode: 200, body }
      },
    },
    './musicSearch': {},
  })
  await assert.rejects(user.getUserInfo(cookie), /用户信息验证失败/)
  body = { code: 1000 }
  await assert.rejects(user.getUserInfo(cookie), QQAuthenticationError)
  body = {
    code: 0,
    req_0: { code: 0, data: { info: { nick: 'Sample', uin: '90071992547409931234' } } },
  }
  const profile = await user.getUserInfo(cookie)
  assert.equal(profile.uin, '90071992547409931234')
  assert.equal(profile.name, 'Sample')
  assert.match(wire, /"uin":90071992547409931234/)
  assert.equal(JSON.parse(wire).comm.tmeLoginType, 2)
  body.req_0.data.info.uin = '12'
  await assert.rejects(user.getUserInfo(cookie), QQAuthenticationError)
})

test('simultaneous foreground no-op never skips startup validation; early failed renewal is retried', async () => {
  const fresh = payload('12345', 'fake-old', NOW)
  let checks = 0
  const q = harness({
    original: fresh,
    verify: async () => {
      checks++
      throw new QQAuthenticationError()
    },
    renew: async () => ({ result: 'unknown' }),
  })
  await Promise.all([q.run('foreground'), q.run('startup')])
  assert.equal(checks, 1)
  assert.equal(q.calls.length, 1)
  q.advance(QQ_RETRY_BACKOFF)
  await q.run('foreground')
  assert.equal(q.calls.length, 2)
})

test('QQ library requests keep the legacy login type when the web renewal type differs', async () => {
  const cookie = payload('12345', 'fake-key', NOW) + '; login_type=1; tmeLoginType=2'
  const access = businessAccess(harness({ original: cookie }))
  const calls = []
  const signedBodies = []
  const { default: user } = load('src/utils/musicSdk/tx/user.ts', {
    '@/core/platformPlaylistRequests': playlistRequestModule,
    '../../request': {
      httpFetch: (_, { body, headers }) => {
        assert.equal(headers.Cookie, cookie)
        assert.ok(signedBodies.includes(JSON.stringify(body)))
        calls.push([body.req_0.method, body.comm.tmeLoginType])
        const data =
          body.req_0.method === 'GetPlaylistByUin'
            ? {
                v_playlist: [
                  { tid: 99, dirId: 201, dirName: 'Liked', songCount: 1 },
                  { tid: 50, dirId: 10, dirName: 'Created', songCount: 1 },
                ],
              }
            : { songlist: [{ id: 42, title: 'Track' }], dirinfo: { songCount: 1 } }
        return {
          promise: Promise.resolve({
            statusCode: 200,
            body: { code: 0, req_0: { code: 0, data } },
          }),
        }
      },
    },
    './utils/crypto': {
      zzcSign: async (text) => {
        signedBodies.push(text)
        return 'fake-sign'
      },
    },
    '@/utils/log': {},
    '@/utils/accountInfo': {},
    './login': { parseQQCookieCredential },
    './qqCookie': txCookieModule,
    './qqSessionAccess': access,
    './qqAuthRequest': {},
    './musicSearch': {},
  })
  const playlists = await user.getUserPlaylists()
  const liked = await user.getFavSongs()
  assert.deepEqual(calls, [
    ['GetPlaylistByUin', 1],
    ['CgiGetDiss', 1],
  ])
  assert.equal(playlists.find((p) => p.isFavorites).name, 'Liked')
  assert.equal(playlists.find((p) => !p.isFavorites).name, 'Created')
  assert.equal(liked.list[0].mid, '42')
})

const loadQQPlaylistDetail = (mode, data, reqCode = 0) => {
  const requests = []
  const cookie = mode === 'signed' ? 'uin=12345; qqmusic_key=fake' : 'uin=12345; skey=fake'
  const envelope = { code: reqCode, data }
  const { default: sdk } = load(
    'src/utils/musicSdk/tx/songList.js',
    {
      './user': {
        sendSignedRequest: async () => {
          requests.push('signed')
          return { code: 0, req_0: envelope }
        },
      },
      './login': { parseQQCookieCredential },
      '../../request': {
        httpFetch: (_url, options) => {
          const legacy = Boolean(options.body?.req_1)
          requests.push(legacy ? 'legacy' : 'web')
          const body = legacy
            ? { code: 0, req_1: envelope }
            : { code: 0, req_0: mode === 'legacy' ? { code: 4 } : envelope }
          return { promise: Promise.resolve({ statusCode: 200, body }) }
        },
      },
      '../../index': { decodeName: (s) => s, formatPlayTime: () => '', formatPlayCount: () => '' },
      '../utils': { pickAuthorAvatar: () => '', formatSingerName: () => '' },
      './quality_detail': {
        getBatchMusicQualityInfo: (songs) => {
          assert.ok(songs.length, 'Empty playlists must not fetch song quality')
          return { promise: Promise.resolve({}) }
        },
      },
      './qqCookie': txCookieModule,
      './qqSessionAccess': businessAccess(harness({ original: cookie })),
      '@/utils/log': { log: { warn: () => {} } },
    },
    { console: { log: () => {} } }
  )
  return { sdk, requests }
}

for (const mode of ['signed', 'web', 'legacy']) {
  test(`QQ ${mode} opens a confirmed empty playlist without reporting failure`, async () => {
    const { sdk, requests } = loadQQPlaylistDetail(mode, {
      songlist: [],
      total_song_num: mode === 'web' ? '0' : 0,
      dirinfo: { title: 'Empty playlist' },
    })
    const playlist = await sdk.getListDetail('987654', 1)
    assert.equal(playlist.list.length, 0)
    assert.equal(playlist.total, 0)
    assert.equal(playlist.info.name, 'Empty playlist')
    assert.deepEqual(requests, mode === 'legacy' ? ['web', 'legacy'] : [mode])
  })
}

test('QQ does not report an empty playlist when songs were expected or the request failed', async () => {
  for (const mode of ['signed', 'web', 'legacy']) {
    for (const [data, code] of [
      [{ songlist: [], total_song_num: 10 }, 0],
      [{ total_song_num: 0 }, 0],
      [{ songlist: [], total_song_num: 0 }, 4],
    ]) {
      const { sdk } = loadQQPlaylistDetail(mode, data, code)
      await assert.rejects(sdk.getListDetail('987654', 1), /获取QQ歌单详情失败/)
    }
  }
})

test('QQ keeps the original song mapping for a populated playlist', async () => {
  const { sdk, requests } = loadQQPlaylistDetail('signed', {
    songlist: [{ id: 42, mid: 'track-42', title: 'One track', album: { name: '', mid: '' } }],
    total_song_num: 1,
    dirinfo: { title: 'Populated playlist' },
  })
  const playlist = await sdk.getListDetail('987654', 1)
  assert.equal(playlist.total, 1)
  assert.equal(playlist.list[0].songId, 42)
  assert.deepEqual(requests, ['signed'])
})

const playlistStore = (q, user, initial = [], platformMocks = {}) => {
  const events = []
  const config = []
  const { default: state } = load('src/store/user/state.ts', {})
  state.tx_subscribed_playlists = initial
  const storeEvent = new Proxy(
    {
      on: (name, listener) => {
        if (name === 'configUpdated') config.push(listener)
      },
    },
    {
      get(target, key) {
        return (
          target[key] ??
          (() => {
            if (key === 'txSubscribedPlaylistsChanged') events.push(true)
          })
        )
      },
    }
  )
  const globals = { global: { state_event: storeEvent } }
  const settings = platformMocks.settings ?? {}
  const session = load('src/core/platformPlaylistSession.ts', {
    '@/store/setting/state': { __esModule: true, default: { setting: settings } },
    '@/utils/musicSdk/tx/qqSessionAccess': businessAccess(q),
  })
  const requests = {
    ...playlistRequestModule,
    playlistRequests: playlistRequestModule.createPlaylistRequests(),
  }
  const actions = load(
    'src/store/user/action.ts',
    { './state': { __esModule: true, default: state } },
    globals
  )
  const core = load(
    'src/core/platformPlaylists.ts',
    {
      '@/store/user/action': actions,
      '@/core/songlist': { resetPlatformPlaylistDetail: () => {} },
      '@/store/user/state': { __esModule: true, default: state },
      '@/utils/musicSdk/tx/user': { __esModule: true, default: user },
      '@/utils/musicSdk/wy/user': { __esModule: true, default: platformMocks.wy ?? {} },
      '@/utils/musicSdk/kg/utils/api': platformMocks.kg ?? {},
      './platformPlaylistSession': session,
      './platformPlaylistRequests': requests,
    },
    globals
  )
  core.observePlatformPlaylistAccounts()
  return { ...core, ...session, ...actions, state, events, config, requests }
}

test('refresh after QQ playlist creation includes both groups and reads all favorite pages', async () => {
  const pages = []
  const local = playlistStore(harness(), {
    getUserPlaylists: async () => [{ id: '10', isCollected: false, name: 'New playlist' }],
    getFavPlaylists: async (page, size) => {
      pages.push([page, size])
      return { list: [{ id: String(20 + page), isCollected: true }], hasMore: page === 1, total: 2 }
    },
  })
  await local.refreshPlatformPlaylists('tx')
  assert.deepEqual(pages, [
    [1, 30],
    [2, 30],
  ])
  assert.deepEqual(
    Array.from(local.state.tx_subscribed_playlists, (p) => p.id),
    ['tx__10', 'tx__21', 'tx__22']
  )
  assert.equal(local.events.length, 1)
})

test('a failed complete refresh keeps existing QQ favorites', async () => {
  const favorite = { id: 'tx__23', isCollected: true }
  const local = playlistStore(
    harness(),
    {
      getUserPlaylists: async () => [{ id: '12', isCollected: false }],
      getFavPlaylists: async () => {
        throw new Error('connection failed')
      },
    },
    [favorite]
  )
  const existing = local.state.tx_subscribed_playlists
  assert.equal(existing[0], favorite)
  await assert.rejects(local.refreshPlatformPlaylists('tx'), /connection failed/)
  assert.equal(local.state.tx_subscribed_playlists, existing)
  assert.equal(local.events.length, 0)
})

test('late QQ playlist refresh does not publish data from an account that was replaced', async () => {
  const q = harness()
  const created = pause()
  const local = playlistStore(q, {
    getUserPlaylists: () => created.promise,
    getFavPlaylists: async () => ({ list: [], total: 0 }),
  })
  const refresh = local.refreshPlatformPlaylists('tx')
  q.replace(payload('23456'))
  created.resolve([{ id: '12', isCollected: false }])
  assert.equal(await refresh, undefined)
  assert.equal(local.state.tx_subscribed_playlists.length, 0)
  assert.equal(local.events.length, 0)
})

test('deleting or uncollecting a QQ playlist updates the intended group and notifies the UI', () => {
  const folder = { id: 'tx__12', isCollected: false }
  const collected = { id: 'tx__12', isCollected: true }
  const liked = { id: 'tx__99', isCollected: false, isFavorites: true }
  const local = playlistStore(harness(), {}, [folder, collected, liked])
  local.removeTxSubscribedPlaylist('12', false)
  assert.deepEqual(Array.from(local.state.tx_subscribed_playlists), [collected, liked])
  local.removeTxSubscribedPlaylist('tx__12', true)
  assert.deepEqual(Array.from(local.state.tx_subscribed_playlists), [liked])
  local.removeTxSubscribedPlaylist('12', true)
  assert.equal(local.events.length, 2)
})

const pendingPlaylistWrite = (q) => {
  const sent = pause()
  const reply = pause()
  const calls = []
  const log = { warn() {}, error() {} }
  const { default: user } = load('src/utils/musicSdk/tx/user.ts', {
    '@/core/platformPlaylistRequests': playlistRequestModule,
    '../../request': {
      httpFetch: (_, { body }) => {
        if (body.req_0.method === 'GetPlaylistByUin') {
          return {
            promise: Promise.resolve({
              statusCode: 200,
              body: {
                code: 0,
                req_0: { code: 0, data: { v_playlist: [{ tid: 12, dirId: 10 }] } },
              },
            }),
          }
        }
        calls.push(body.req_0.method)
        sent.resolve()
        return { promise: reply.promise }
      },
    },
    './utils/crypto': { zzcSign: async () => 'fake-sign' },
    '@/utils/log': { log, txLog: log },
    '@/utils/accountInfo': {},
    './login': { parseQQCookieCredential },
    './qqCookie': txCookieModule,
    './qqSessionAccess': businessAccess(q),
    './qqAuthRequest': {},
    './musicSearch': {},
  })
  return { user, sent, reply, calls }
}

const writeReply = (businessCode = 0, method = '') => ({
  statusCode: 200,
  body: {
    code: 0,
    req_0: {
      code: 0,
      data: {
        retCode: businessCode,
        result: method === 'AddSonglist' && businessCode === 0 ? { dirId: 10 } : businessCode,
      },
    },
  },
})

for (const [method, run] of [
  ['AddPlaylist', (user) => user.createPlaylist('new')],
  ['DelPlaylist', (user) => user.deletePlaylist(10)],
  ['FavPlaylist', (user) => user.favPlaylist(12, true)],
  ['CancelFavPlaylist', (user) => user.favPlaylist(12, false)],
  ['AddSonglist', (user) => user.addSongToPlaylist('12', ['200'])],
  ['DelSonglist', (user) => user.removeSongFromPlaylist('12', ['200'])],
]) {
  test(`QQ ${method} accepts a successful in-flight response after same-account renewal, once`, async () => {
    const q = harness()
    const original = q.observe()
    const { user, sent, reply, calls } = pendingPlaylistWrite(q)
    const result = run(user)
    await sent.promise
    assert.equal((await q.run('hourly')).rotated, true)
    assert.equal(q.observe().accountVersion, original.accountVersion)
    reply.resolve(writeReply(0, method))
    assert.equal((await result).success, true)
    assert.deepEqual(calls, [method])
  })
}

test('reply to QQ playlist creation is discarded after switching away and back', async () => {
  const q = harness()
  const { user, sent, reply, calls } = pendingPlaylistWrite(q)
  const result = user.createPlaylist('new')
  await sent.promise
  q.replace(payload('23456'))
  q.replace(payload())
  reply.resolve(writeReply())
  await assert.rejects(result, QQAuthenticationError)
  assert.deepEqual(calls, ['AddPlaylist'])
})

test('QQ playlist write rejected by the server after renewal is not replayed', async () => {
  const q = harness()
  const { user, sent, reply, calls } = pendingPlaylistWrite(q)
  const result = user.deletePlaylist(10)
  await sent.promise
  assert.equal((await q.run('hourly')).rotated, true)
  reply.resolve(writeReply(1000))
  await assert.rejects(result, QQAuthenticationError)
  assert.deepEqual(calls, ['DelPlaylist'])
  assert.equal(q.calls.length, 1)
})

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('Mine and add-song demand load only the current platform; same-account renewal does not reload', async () => {
  const settings = {
    'common.wy_cookie': 'MUSIC_U=test',
    'common.kg_cookie': 'userid=7; token=test',
  }
  const calls = []
  const q = harness()
  const local = playlistStore(
    q,
    {
      getUserPlaylists: async () => {
        calls.push('tx-owned')
        return [{ id: '10' }]
      },
      getFavPlaylists: async () => {
        calls.push('tx-collected')
        return { list: [{ id: '11', isCollected: true }] }
      },
      getFavSongs: async () => ({ list: [], hasMore: false }),
      getAllFavAlbums: async () => [],
    },
    [],
    {
      settings,
      wy: {
        getUid: async () => '4',
        getUserPlaylists: async () => {
          calls.push('wy')
          return [
            { id: 18, userId: 4 },
            { id: 19, userId: 5 },
          ]
        },
      },
      kg: {
        getUserPlaylists: async () => {
          calls.push('kg')
          return {
            success: true,
            data: { createdList: [{ id: '20' }], collectedList: [{ id: '21', isCollected: true }] },
          }
        },
      },
    }
  )
  const dependencies = new Map()
  let slot = ''
  const { useOnDemandPlatformPlaylists: useLoad } = load('src/store/user/hook.ts', {
    react: {
      useEffect(run, deps) {
        const old = dependencies.get(slot)
        if (!old || deps.some((value, i) => value !== old[i])) {
          dependencies.set(slot, deps)
          run()
        }
      },
    },
    './state': { __esModule: true, default: local.state },
    '@/core/platformPlaylistSession': local,
    '@/core/platformPlaylists': local,
    '@/store/setting/hook': { useSettingValue: (key) => settings[key] },
    '@/utils/log': { log: { warn() {} } },
  })
  slot = 'mine'
  useLoad('tx', false, true)
  await tick()
  assert.deepEqual(calls, [])
  useLoad('tx', true, true)
  await tick()
  assert.deepEqual(calls, ['tx-owned', 'tx-collected'])
  assert.equal(local.state.tx_subscribed_playlists.length, 2)
  await q.run('hourly')
  for (const config of local.config) config(['common.tx_cookie'])
  useLoad('tx', true, true)
  await tick()
  assert.equal(calls.length, 2)
  useLoad('kg', true)
  await tick()
  assert.deepEqual(calls, ['tx-owned', 'tx-collected', 'kg'])
  assert.equal(local.state.kg_subscribed_playlists.length, 2)
  slot = 'add'
  useLoad('wy')
  await tick()
  assert.deepEqual(calls, ['tx-owned', 'tx-collected', 'kg', 'wy'])
  assert.equal(local.state.wy_subscribed_playlists.length, 2)
})

test('refresh in progress is shared; an old completion cannot clear its post-write replacement', async () => {
  const first = pause()
  const second = pause()
  let requests = 0
  const q = harness()
  const existing = { id: 'tx__12', isCollected: false }
  const local = playlistStore(
    q,
    {
      getUserPlaylists: () => (++requests === 1 ? first.promise : second.promise),
      getFavPlaylists: async () => ({ list: [] }),
      deletePlaylist: async () => ({ success: true }),
    },
    [existing]
  )
  const r1 = local.refreshPlatformPlaylists('tx')
  assert.equal(local.refreshPlatformPlaylists('tx'), r1)
  await tick()
  await local.deletePlatformPlaylist(
    local.capturePlaylistAccount('tx'),
    { id: '12', dirid: 10 },
    false
  )
  assert.equal(local.state.tx_subscribed_playlists.length, 0)
  const r2 = local.refreshPlatformPlaylists('tx')
  assert.notEqual(r2, r1)
  await tick()
  first.resolve([{ id: '12' }])
  await r1
  assert.equal(local.state.tx_subscribed_playlists.length, 0)
  assert.equal(local.refreshPlatformPlaylists('tx'), r2)
  second.resolve([{ id: '22' }])
  await r2
  assert.deepEqual(
    Array.from(local.state.tx_subscribed_playlists, (p) => p.id),
    ['tx__22']
  )
  assert.equal(requests, 2)
})

for (const collected of [false, true]) {
  test(
    'playlist ' +
      (collected ? 'uncollect' : 'delete') +
      ' only mutates the list after acknowledged success',
    async () => {
      const server = pause()
      let reply = server.promise
      const q = harness()
      const entry = { id: 'tx__12', dirid: 10, isCollected: collected }
      const local = playlistStore(
        q,
        {
          deletePlaylist: () => reply,
          favPlaylist: () => reply,
        },
        [entry]
      )
      const account = local.capturePlaylistAccount('tx')
      const pending = local.deletePlatformPlaylist(account, entry, collected)
      const failed = assert.rejects(pending, /rejected/)
      assert.equal(local.state.tx_subscribed_playlists[0], entry)
      server.reject(new Error('rejected'))
      await failed
      assert.equal(local.state.tx_subscribed_playlists[0], entry)
      reply = Promise.resolve({ success: true })
      assert.equal(await local.deletePlatformPlaylist(account, entry, collected), true)
      assert.equal(local.state.tx_subscribed_playlists.length, 0)
    }
  )
}

test('creation invalidates the previous read and immediately loads both groups', async () => {
  const old = pause()
  let reads = 0
  const q = harness()
  const local = playlistStore(q, {
    createPlaylist: async () => ({ success: true }),
    getUserPlaylists: () => (++reads === 1 ? old.promise : Promise.resolve([{ id: '20' }])),
    getFavPlaylists: async () => ({ list: [{ id: '22', isCollected: true }] }),
  })
  const obsolete = local.refreshPlatformPlaylists('tx')
  await tick()
  assert.equal(
    await local.createPlatformPlaylist(local.capturePlaylistAccount('tx'), 'New', assert.fail),
    true
  )
  await tick()
  assert.deepEqual(
    Array.from(local.state.tx_subscribed_playlists, (p) => p.id),
    ['tx__20', 'tx__22']
  )
  old.resolve([{ id: '19' }])
  await obsolete
  assert.deepEqual(
    Array.from(local.state.tx_subscribed_playlists, (p) => p.id),
    ['tx__20', 'tx__22']
  )
  assert.equal(reads, 2)
})

test('switch and logout clear old lists; an A response cannot land after A→B→A', async () => {
  const old = pause()
  const q = harness()
  let calls = 0
  const local = playlistStore(
    q,
    {
      getUserPlaylists: () => (++calls === 1 ? old.promise : Promise.resolve([{ id: '22' }])),
      getFavPlaylists: async () => ({ list: [] }),
    },
    [{ id: 'tx__12' }]
  )
  const previous = local.refreshPlatformPlaylists('tx')
  await tick()
  for (const cookie of [payload('23456'), payload()]) {
    q.replace(cookie)
    for (const cfg of local.config) cfg(['common.tx_cookie'])
    assert.equal(local.state.tx_subscribed_playlists.length, 0)
  }
  await local.refreshPlatformPlaylists('tx')
  old.resolve([{ id: '12' }])
  await previous
  assert.deepEqual(
    Array.from(local.state.tx_subscribed_playlists, (p) => p.id),
    ['tx__22']
  )
  q.replace('')
  for (const cfg of local.config) cfg(['common.tx_cookie'])
  assert.equal(local.state.tx_subscribed_playlists.length, 0)
  await local.refreshPlatformPlaylists('tx')
  assert.equal(calls, 2)
})

test('NetEase renewal leaves the account version stable; a late renewal cannot restore a logged-out session', () => {
  const settings = { 'common.wy_cookie': 'MUSIC_U=old' }
  const local = playlistStore(harness(), {}, [], { settings })
  const start = local.capturePlaylistAccount('wy')
  const update = (cookie) => {
    settings['common.wy_cookie'] = cookie
    for (const cfg of local.config) cfg(['common.wy_cookie'])
  }
  assert.equal(
    local.applyWyPlaylistSessionRotation(start, 'MUSIC_U=new', () => update('MUSIC_U=new')),
    true
  )
  assert.equal(local.capturePlaylistAccount('wy').version, start.version)
  update('')
  assert.equal(
    local.applyWyPlaylistSessionRotation(start, 'MUSIC_U=late', () => update('MUSIC_U=late')),
    false
  )
  assert.equal(settings['common.wy_cookie'], '')
})

test('cold boot does not preload playlist groups or even the default likes playlist', () => {
  const code = readFileSync('src/core/init/dataInit.ts', 'utf8')
  assert.doesNotMatch(
    code,
    /refreshPlatform|refreshQQ|getUserPlaylists|getFavSongs|getLikedSongList/
  )
})

test('an explicit like action can read existing likes without a cold-start list request', async () => {
  let likes = 0
  const local = playlistStore(harness(), {
    getFavSongs: async () => {
      likes++
      return { list: [{ mid: 'liked' }], hasMore: false }
    },
    getAllFavAlbums: async () => [],
  })
  assert.equal(likes, 0)
  const account = local.capturePlaylistAccount('tx')
  assert.equal(await local.ensurePlatformLikes(account), true)
  assert.equal(local.state.tx_liked_song_ids.has('liked'), true)
  assert.equal(await local.ensurePlatformLikes(account), true)
  assert.equal(likes, 1)
})
