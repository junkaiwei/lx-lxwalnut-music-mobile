import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../../src/screens/Home/Vertical/playlistDirectoryRefresh.ts', import.meta.url), 'utf8')
const code = ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 })
const tick = () => new Promise(resolve => setImmediate(resolve))

const fixture = () => {
  const exports = {}
  const timers = new Map()
  const requests = []
  let timerId = 0
  runInNewContext(code, {
    exports,
    setTimeout(fn) {
      timers.set(++timerId, fn)
      return timerId
    },
    clearTimeout: id => timers.delete(id),
  })
  const directory = exports.createPlaylistDirectoryRefresh(true, () =>
    new Promise(resolve => requests.push(resolve))
  )
  return {
    directory, requests,
    async flush() {
      const callbacks = [...timers.values()]
      timers.clear()
      callbacks.forEach(fn => fn())
      await tick()
    },
  }
}

test('player return does not reload the directory without a successful playlist write', async () => {
  const { directory, requests, flush } = fixture()
  directory.setVisible(false)
  directory.setVisible(true)
  await flush()
  assert.equal(requests.length, 0)
})

test('multiple successful writes from the player reload the directory once on return', async () => {
  const { directory, requests, flush } = fixture()
  directory.setVisible(false)
  directory.markChanged()
  directory.markChanged()
  await flush()
  assert.equal(requests.length, 0)
  directory.setVisible(true)
  await flush()
  assert.equal(requests.length, 1)
  requests[0]()
  await tick()
  await flush()
  assert.equal(requests.length, 1)
})

test('late red-heart success after return still reloads and a write during the load is not lost', async () => {
  const { directory, requests, flush } = fixture()
  directory.setVisible(false)
  directory.setVisible(true)
  directory.markChanged()
  await flush()
  assert.equal(requests.length, 1)
  directory.markChanged()
  directory.markChanged()
  await flush()
  assert.equal(requests.length, 1)
  requests[0]()
  await tick()
  await flush()
  assert.equal(requests.length, 2)
})

test('switching away or disposing the Mine page cancels a queued directory refresh', async () => {
  const { directory, requests, flush } = fixture()
  directory.markChanged()
  directory.setVisible(false)
  await flush()
  assert.equal(requests.length, 0)
  directory.setVisible(true)
  directory.dispose()
  directory.markChanged()
  directory.setVisible(true)
  await flush()
  assert.equal(requests.length, 0)
})
