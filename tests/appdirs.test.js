import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { APP_NAME, APP_NAME_LINUX, appDataDir, appPaths, resolveAppDir } from '../lib/appdirs.js'

test('appDataDir：三平台标准应用数据目录', () => {
  assert.equal(
    appDataDir({ platform: 'darwin', homedir: '/Users/alice', env: {} }),
    path.join('/Users/alice', 'Library', 'Application Support', APP_NAME),
  )
  assert.equal(
    appDataDir({ platform: 'win32', homedir: 'C:\\Users\\alice', env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' } }),
    path.join('C:\\Users\\alice\\AppData\\Local', APP_NAME),
  )
  assert.equal(
    appDataDir({ platform: 'linux', homedir: '/home/alice', env: { XDG_DATA_HOME: '/data/xdg' } }),
    path.join('/data/xdg', APP_NAME_LINUX),
  )
})

test('appDataDir：Windows 无 LOCALAPPDATA 与 Linux 无 XDG_DATA_HOME 的兜底', () => {
  assert.equal(
    appDataDir({ platform: 'win32', homedir: '/home/alice', env: {} }),
    path.join('/home/alice', 'AppData', 'Local', APP_NAME),
  )
  assert.equal(
    appDataDir({ platform: 'linux', homedir: '/home/alice', env: {} }),
    path.join('/home/alice', '.local', 'share', APP_NAME_LINUX),
  )
  assert.equal(
    appDataDir({ platform: 'linux', homedir: '/home/alice', env: { XDG_DATA_HOME: '   ' } }),
    path.join('/home/alice', '.local', 'share', APP_NAME_LINUX),
  )
})

test('resolveAppDir：DEEPSAFE_APP_DIR 优先于平台默认目录', () => {
  const env = { DEEPSAFE_APP_DIR: '/custom/deepsafe', XDG_DATA_HOME: '/data/xdg' }
  assert.equal(resolveAppDir(env, { platform: 'linux', homedir: '/home/alice' }), path.resolve('/custom/deepsafe'))
  assert.equal(
    resolveAppDir({ XDG_DATA_HOME: '/data/xdg' }, { platform: 'linux', homedir: '/home/alice' }),
    path.join('/data/xdg', APP_NAME_LINUX),
  )
})

test('appPaths：所有路径都落在 appDir 内', () => {
  const paths = appPaths({ appDir: '/tmp/deepsafe-app', platform: 'linux', homedir: '/home/alice', env: {} })
  for (const value of Object.values(paths)) {
    assert.ok(value === paths.appDir || value.startsWith(paths.appDir + path.sep), value)
  }
  assert.equal(paths.dshHome, path.join(paths.appDir, 'dsh-home'))
  assert.equal(paths.runtimeDir, path.join(paths.appDir, 'runtime'))
  assert.equal(paths.appCopyDir, path.join(paths.appDir, 'app'))
  assert.equal(paths.binDir, path.join(paths.appDir, 'bin'))
  assert.equal(paths.reportsDir, path.join(paths.appDir, 'reports'))
})
