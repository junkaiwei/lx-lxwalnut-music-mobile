'use strict'

const { spawnSync } = require('node:child_process')
const identity = require('../android/build-identity.json')

const args = process.argv.slice(2)
const noFlipper = args.includes('--no-flipper')
const result = spawnSync(process.execPath, [
  require.resolve('react-native/cli.js'),
  'run-android',
  '--active-arch-only',
  '--appId', process.env.APP_PACKAGE_NAME ?? identity.applicationId,
  '--appIdSuffix', identity.debugSuffix.slice(1),
  ...args.filter(arg => arg !== '--no-flipper'),
], {
  stdio: 'inherit',
  env: { ...process.env, ...(noFlipper ? { NO_FLIPPER: '1' } : {}) },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
