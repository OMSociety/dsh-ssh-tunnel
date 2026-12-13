#!/usr/bin/env node
/**
 * Offline smoke tests. No real SSH hosts and no DSH process: remote-behavior
 * cases dial an in-process ssh2.Server on 127.0.0.1 with a throwaway key.
 * Run: node scripts/smoke-test.mjs
 */
import { Readable, Writable, PassThrough } from 'node:stream'
import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { normalizeProjectKey, isPathInsideRoots, constrainToWorkspace, workspaceRoot, workspaceRoots, checkDownloadTarget } from '../lib/shared/path.js'
import { remotePathFrom, validateRemoteDir } from '../lib/shared/remote-dir.js'
import { requireString, stringOrDefault } from '../lib/shared/args.js'
import {
  hostCredentialConfigured,
  publicHost,
  modelHostSummary,
  assertNoSecretFields,
} from '../lib/shared/host-summary.js'
import { chunkFromBuffer } from '../lib/shared/shell-buffer.js'
import {
  fingerprintFromHostKey,
  formatHostFingerprint,
  isUsableHostFingerprint,
} from '../lib/shared/host-key.js'
import {
  clampTimeoutMs,
  clampMaxBytes,
  defaultTimeoutMsForAction,
  findReusableLive,
  pickOldestTombstone,
  withTimeout,
  sshError,
  hostKeyPromptMessage,
  API_ERROR_STATUS,
  MAX_BYTES_MIN,
  MAX_BYTES_MAX,
  SSH_TIMEOUT_MIN_MS,
  SSH_TIMEOUT_MAX_MS,
  SSH_EXEC_DEFAULT_TIMEOUT_MS,
  SSH_SFTP_TRANSFER_TIMEOUT_MS,
  SSH_STATUS_CONNECTED,
  SSH_STATUS_DISCONNECTED,
  disconnectedSessionError,
  kbiUnsupportedError,
} from '../lib/shared/session-policy.js'
import { createSessionRegistry } from '../lib/session.js'
import {
  findExistingHostByEndpoint,
  readJsonFile,
  writeJsonAtomic,
} from '../lib/shared/persist.js'
import {
  assertSessionStillAuthorized,
} from '../lib/shared/session-auth.js'
import {
  VENDOR_ASSETS,
  isVendorAssetAllowed,
  resolveVendorAsset,
} from '../lib/shared/vendor.js'
import ssh2 from 'ssh2'
import Client from '../lib/vendor/ssh2-client.cjs'
const { Server: SshServer } = ssh2

// Hermetic workspace root for the path guard: point it at a throwaway directory
// so the suite runs on hosts whose real workspace is not `/workspace` (for
// example Windows drive paths). workspaceRoot() reads the variable at call time.
const tempDirs = []
function makeTempDir(prefix) {
  const d = join(tmpdir(), `${prefix}-${process.pid}`)
  mkdirSync(d, { recursive: true })
  tempDirs.push(d)
  return d
}
const WS_ROOT = makeTempDir('dsh-ssh-ws')
process.env.DSH_SSH_TUNNEL_WORKSPACE_ROOT = WS_ROOT
process.env.DSH_HOME = makeTempDir('dsh-ssh-home')
process.env.HOME = process.env.USERPROFILE = process.env.DSH_HOME
assert.equal(homedir(), process.env.DSH_HOME)
const { apply, createApiHandler, createVendorHandler, inject, stagedDownload, sftpFastPut, transferStreams, assertPromptGrant, terminalInput, sftpReadFile } = await import('../lib/index.js')
const wsPath = (...segs) => normalizeProjectKey(join(WS_ROOT, ...segs))
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

let passed = 0
let failed = 0
let skipped = 0
const pending = []
class Skip extends Error {}
function skip(reason) {
  throw new Skip(reason)
}
function test(name, fn) {
  if (process.argv.includes('--no-listen') && name.startsWith('exec:')) return
  const run = () => {
    try {
      const result = fn()
      if (result && typeof result.then === 'function') {
        return result.then(
          () => {
            passed++
            console.log('ok  ', name)
          },
          (e) => {
            if (e instanceof Skip) {
              skipped++
              console.log('skip ', name)
              return
            }
            failed++
            console.error('FAIL', name, e && e.message ? e.message : e)
          },
        )
      }
      passed++
      console.log('ok  ', name)
    } catch (e) {
      if (e instanceof Skip) {
        skipped++
        console.log('skip ', name)
        return
      }
      failed++
      console.error('FAIL', name, e && e.message ? e.message : e)
    }
  }
  const out = run()
  if (out && typeof out.then === 'function') pending.push(out)
}

test('normalizeProjectKey strips trailing slash', () => {
  const key = normalizeProjectKey(wsPath('DSH-plugin') + '/')
  assert.equal(key, wsPath('DSH-plugin'))
  assert.ok(!key.endsWith('/') && !key.endsWith('\\'), 'no trailing separator')
})

test('normalizeProjectKey empty', () => {
  assert.equal(normalizeProjectKey(''), '')
  assert.equal(normalizeProjectKey(null), '')
})

test('remote directory: absolute override, literal relative names and mandatory operands', () => {
  const base = validateRemoteDir("/work/O'Brien ")
  assert.equal(remotePathFrom(base, '.'), base)
  assert.equal(remotePathFrom(base, 'lib/../x '), `${base}/lib/../x `)
  assert.equal(remotePathFrom('/', 'x'), '/x')
  assert.equal(remotePathFrom(base, '/elsewhere'), '/elsewhere')
  assert.equal(remotePathFrom(undefined, 'x'), 'x')
  for (const bad of [undefined, '', 'relative', '/a\nb', '/a\0b']) assert.throws(() => validateRemoteDir(bad))
  assert.throws(() => remotePathFrom(base, undefined, 'to_path'), /to_path required/)
})

test('remote Windows drives are absolute, including when switching drives', () => {
  const base = validateRemoteDir('D:/Projects')
  assert.equal(validateRemoteDir('d:\\Project Files\\资料'), 'd:/Project Files/资料')
  assert.equal(remotePathFrom(base, 'docs\\notes.txt'), 'D:/Projects/docs/notes.txt')
  assert.equal(remotePathFrom(base, 'E:/elsewhere'), 'E:/elsewhere')
  assert.equal(remotePathFrom(undefined, 'D:\\'), 'D:/')
  assert.equal(remotePathFrom(base, '/'), '/')
  assert.equal(remotePathFrom('/srv', 'a\\b'), '/srv/a\\b')
  for (const bad of ['C:', 'C:relative', 'C:/a\nb', 'C:/a\0b', '\\relative']) assert.throws(() => validateRemoteDir(bad))
})

test('downloads intersect transfer roots with current DSH policy including the staging directory', () => {
  const drive = parse(WS_ROOT).root
  assert.equal(constrainToWorkspace(drive, { root: drive }), drive)
  const root = wsPath('allowed')
  const extra = wsPath('extra')
  mkdirSync(root)
  mkdirSync(extra)
  const policy = { mode: 'workspace-write', workspaceRoot: root, additionalWritableRoots: [extra] }
  const check = (file, p) => checkDownloadTarget(file, WS_ROOT, p)
  for (const p of [undefined, { mode: 'read-only' }, { mode: 'workspace-write' }]) assert.throws(() => check('x', p))
  assert.equal(check('allowed/a/b', policy), join(root, 'a', 'b'))
  assert.equal(check('extra/file', policy), join(extra, 'file'))
  for (const path of ['allowed', 'allowed/../x', 'outside/x']) assert.throws(() => check(path, policy))
  assert.equal(check('outside/x', { mode: 'danger-full-access' }), wsPath('outside/x'))
  assert.throws(() => check('../x', { mode: 'danger-full-access' }))
  const link = join(root, 'outside')
  symlinkSync(WS_ROOT, link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => check(join(link, 'file'), policy), /symlink/)
})

// Expose the two closure-scoped path helpers only in the in-memory test copy.
const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
let client
runInNewContext(clientSource.replace('return module.exports;', 'return { ...module.exports, parentOf, canGoUp };'), {
  window: { __ModuleLoader__: { load({ factory }) { client = factory(() => ({})) } } },
})
const { parentOf, canGoUp } = client

test('client parentOf keeps the POSIX leading slash', () => {
  assert.equal(parentOf('/srv/app/log'), '/srv/app')
  assert.equal(parentOf('/srv/app'), '/srv')
  assert.equal(parentOf('/srv'), '/')
  assert.equal(parentOf('/'), '/')
  assert.equal(parentOf('/srv/app/'), '/srv', 'trailing separator is ignored')
})

test('client parentOf preserves the Windows drive prefix', () => {
  assert.equal(parentOf('D:/Projects'), 'D:/')
  assert.equal(canGoUp('D:/', 'remote', ''), false)
  assert.equal(parentOf('C:\\Work\\proj\\sub'), 'C:\\Work\\proj')
  assert.equal(parentOf('C:\\Work\\proj'), 'C:\\Work')
  assert.equal(parentOf('C:\\Work'), 'C:\\')
  assert.equal(parentOf('C:\\'), 'C:\\')
})

test('client canGoUp stops at the local workspace root', () => {
  const root = '/srv/app'
  assert.equal(canGoUp(root, 'local', root), false, 'the root itself has no way up')
  assert.equal(canGoUp(`${root}/`, 'local', root), false, 'trailing separator is normalized')
  assert.equal(canGoUp(`${root}/log`, 'local', root), true, 'a child may go up')
  assert.equal(canGoUp('/srv', 'local', root), false, 'above the root is refused')
  assert.equal(canGoUp('/srv/app2', 'local', root), false, 'a prefix sibling is not inside')
  assert.equal(canGoUp(root, 'local', ''), true, 'unbound project leaves the control alone')
})

test('client canGoUp stops at the filesystem root on both panes', () => {
  assert.equal(canGoUp('/', 'local', '/srv/app'), false, 'POSIX filesystem root')
  assert.equal(canGoUp('/', 'remote', ''), false, 'remote filesystem root')
  assert.equal(canGoUp('/srv', 'remote', ''), true, 'a remote directory below root may go up')
  assert.equal(canGoUp('C:\\', 'local', 'C:\\Work'), false, 'Win32 drive root')
  assert.equal(canGoUp('C:\\Work', 'local', 'C:\\Work'), false, 'Win32 workspace root')
  assert.equal(canGoUp('C:\\WORK\\sub', 'local', 'c:\\work'), true, 'Win32 compares case-insensitively')
  assert.equal(canGoUp('\\\\SERVER\\share\\dir', 'local', '\\\\server\\share'), true, 'UNC shares fold case like other Win32 paths')
})

test('client registers matching English and Chinese dictionaries', () => {
  const dictionaries = {}
  client.apply({
    effect: fn => fn(), inject() {},
    locale: { register(_ns, language, dict) { dictionaries[language] = dict; return () => {} } },
  })
  const { zh, en } = dictionaries
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of ['parentDir', 'parentAtRoot', 'remoteAtRoot']) assert.ok(zh[key] && en[key], key)
})

test('isPathInsideRoots allows children only', () => {
  const root = wsPath('DSH-plugin')
  assert.equal(isPathInsideRoots(wsPath('DSH-plugin', 'a'), [root]), true)
  assert.equal(isPathInsideRoots(wsPath('other'), [root]), false)
  assert.equal(isPathInsideRoots(root, [root]), true)
})

test('isPathInsideRoots accepts children of filesystem roots', () => {
  const root = normalizeProjectKey('/')
  assert.equal(isPathInsideRoots(normalizeProjectKey('/etc/passwd'), [root]), true)
  assert.equal(isPathInsideRoots(root, [root]), true)
})

test('constrainToWorkspace rejects lexical escape', () => {
  const re = new RegExp('must be under ' + escRe(workspaceRoot()))
  assert.throws(() => constrainToWorkspace('/home/node/.dsh/ssh-tunnel/secrets.json'), re)
  assert.throws(() => constrainToWorkspace('/tmp'), re)
})

// The guard used to know only `/workspace`, so on hosts whose project
// workspace is a Windows drive path every real local path was rejected and
// SFTP upload/download never started. The workspace the host passes at
// call time is now an allowed root (the env override stays allowed too).
test('constrainToWorkspace accepts the workspace root', () => {
  const project = join(realpathSync(WS_ROOT), 'DSH-project')
  mkdirSync(project, { recursive: true })
  const file = join(project, 'upload.txt')
  writeFileSync(file, 'probe', 'utf8')
  assert.equal(constrainToWorkspace(file, { root: project }), file)
  assert.equal(
    constrainToWorkspace(join('nested', 'child.txt'), { root: project }),
    join(project, 'nested', 'child.txt'),
  )
  assert.equal(constrainToWorkspace(wsPath('DSH-plugin', 'a'), { root: project }), wsPath('DSH-plugin', 'a'))
  assert.throws(
    () => constrainToWorkspace(join(tmpdir(), 'dsh-ssh-outside-probe.txt'), { root: project }),
    /must be under/,
  )
})

// No implicit fallback root: guessing one silently widens the trust boundary.
test('constrainToWorkspace fails closed with no root configured', () => {
  const saved = process.env.DSH_SSH_TUNNEL_WORKSPACE_ROOT
  delete process.env.DSH_SSH_TUNNEL_WORKSPACE_ROOT
  try {
    assert.throws(() => constrainToWorkspace('/tmp/whatever'), /no local workspace root configured/)
    assert.throws(() => constrainToWorkspace('/tmp/whatever', { root: '' }), /no local workspace root configured/)
  } finally {
    if (saved !== undefined) process.env.DSH_SSH_TUNNEL_WORKSPACE_ROOT = saved
  }
})

test('constrainToWorkspace tolerates a missing leaf inside the root', () => {
  const p = wsPath('DSH-plugin', 'not-yet-created', 'child.txt')
  assert.equal(constrainToWorkspace(p), p)
})

test('workspaceRoots lists the workspace then the override', () => {
  const project = normalizeProjectKey(join(realpathSync(WS_ROOT), 'DSH-project'))
  assert.deepEqual(workspaceRoots(), [normalizeProjectKey(WS_ROOT)])
  assert.deepEqual(workspaceRoots(project), [project, normalizeProjectKey(WS_ROOT)])
  assert.equal(workspaceRoot(project), project)
})

test('requireString rejects missing and empty values', () => {
  assert.throws(() => requireString(undefined, 'path'), /path required/)
  assert.throws(() => requireString('', 'path'), /path required/)
  assert.throws(() => requireString('   ', 'path'), /path required/)
  assert.equal(requireString('x', 'path'), 'x')
  assert.equal(stringOrDefault(undefined, 'fb', 'path'), 'fb')
  assert.equal(stringOrDefault('', 'fb', 'path'), 'fb')
  assert.equal(stringOrDefault('a', 'fb', 'path'), 'a')
  assert.throws(() => stringOrDefault(undefined, '', 'path'), /path required/)
})

test('persist: corrupt json throws; atomic write replaces', () => {
  const dir = makeTempDir('dsh-ssh-persist')
  const p = join(dir, 'secrets.json')
  writeFileSync(p, '{not json', 'utf8')
  assert.throws(() => readJsonFile(p, { version: 1, byHostId: {} }), /corrupt json/)
  writeJsonAtomic(p, { version: 1, byHostId: { h1: { password: 'x' } } }, 0o600)
  const loaded = readJsonFile(p, null)
  assert.equal(loaded.byHostId.h1.password, 'x')
  assert.equal(existsSync(p + '.tmp'), false)
  assert.equal(findExistingHostByEndpoint(
    [{ host: 'a', port: 22, username: 'root', id: '1' }],
    'a',
    22,
    'root',
  )?.id, '1')
  assert.equal(findExistingHostByEndpoint(
    [{ host: 'a', port: 22, username: 'root', id: '1' }],
    'a',
    22,
    'other',
  ), undefined)
})

function mockHttpResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: Buffer.alloc(0),
    ended: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status) {
      this.statusCode = status
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      }
      this.ended = true
    },
  }
}

function unparsedRequest(method) {
  return {
    method,
    get url() {
      throw new Error('rejected request reached URL parsing')
    },
    async *[Symbol.asyncIterator]() {
      throw new Error('rejected request reached body reading')
    },
  }
}

const owner = { principal: { kind: 'owner' } }

test('mount: explicit SSH target, session workspace and authenticated HTTP prefixes', async () => {
  const routes = new Map()
  const tools = new Map()
  const disposers = []
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    sessions: { get: (id) => id === 'fixture' ? { header: { cwd: WS_ROOT } } : undefined },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    effect(fn) { disposers.push(fn()) },
  }
  try {
    assert.ok(inject.every(service => service in ctx))
    apply(ctx)
    const ssh = tools.get('SSHManager')
    assert.equal(ssh.host, 'explicit')
    const exec = { agent: { session: { id: 'fixture' } } }
    const result = await ssh.execute({ action: 'list_hosts', cwd: '/remote' }, exec)
    assert.equal(result.isError, false)
    assert.equal(result.text.split('\n')[0], `workspace: ${normalizeProjectKey(WS_ROOT)}`)
    await assert.rejects(
      ssh.execute({ action: 'exec', host_id: 'ungranted', command: 'marker' }, exec),
      /SSHManager failed: No SSH hosts are associated with the current workspace/,
    )
    const api = routes.get('/dsh-ssh-tunnel/api')
    const vendor = routes.get('/dsh-ssh-tunnel/vendor')
    for (const route of [api, vendor]) {
      assert.equal(route.kind, 'prefix')
      assert.equal(route.auth, 'required')
    }
    const res = mockHttpResponse()
    await api.handler({
      method: 'POST', url: `${api.path}/getProjectContext`,
      async *[Symbol.asyncIterator]() { yield Buffer.from('{"sessionId":"fixture"}') },
    }, res, owner)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(JSON.parse(res.body), {
      sessionId: 'fixture', projectPathKey: normalizeProjectKey(WS_ROOT), hasProject: true,
    })
    const pending = mockHttpResponse()
    await api.handler({
      method: 'POST', url: `${api.path}/getProjectContext`,
      async *[Symbol.asyncIterator]() { yield Buffer.from('{"sessionId":"not-live","cwd":"/ignored"}') },
    }, pending, owner)
    assert.deepEqual(JSON.parse(pending.body), {
      sessionId: 'not-live', projectPathKey: '', hasProject: false, pending: true,
    })
    const asset = mockHttpResponse()
    await vendor.handler({ method: 'HEAD', url: `${vendor.path}/xterm.js` }, asset, owner)
    assert.equal(asset.statusCode, 200)
    assert.equal(asset.ended, true)
    assert.equal(asset.body.length, 0)
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
  assert.equal(routes.size, 0)
})

test('http route: owner reaches real body parsing and health dispatch', async () => {
  const events = []
  const req = {
    method: 'POST',
    url: '/dsh-ssh-tunnel/api/health',
    async *[Symbol.asyncIterator]() {
      events.push('readBody')
      yield Buffer.from('{}')
    },
  }
  const res = mockHttpResponse()
  await createApiHandler({})(req, res, owner)
  assert.equal(res.statusCode, 200)
  assert.equal(res.ended, true)
  assert.deepEqual(events, ['readBody'])
  const payload = JSON.parse(res.body.toString('utf8'))
  assert.equal(payload.ok, true)
  assert.equal(payload.name, 'dsh-ssh-tunnel')
})

test('http route: owner can resolve and read a vendor asset', async () => {
  const dir = makeTempDir('dsh-ssh-vendor-route')
  const filePath = join(dir, 'asset.txt')
  writeFileSync(filePath, 'vendor fixture')
  const events = []
  const req = { method: 'GET', url: '/dsh-ssh-tunnel/vendor/xterm.js' }
  const res = mockHttpResponse()
  const handler = createVendorHandler({}, {
    resolveAsset(name) {
      assert.equal(name, 'xterm.js')
      events.push('resolveAsset')
      return { path: filePath, type: 'text/plain; charset=utf-8' }
    },
    readFile(path) {
      assert.equal(path, filePath)
      events.push('readFile')
      return readFileSync(path)
    },
  })
  await handler(req, res, owner)
  assert.equal(res.statusCode, 200)
  assert.equal(res.ended, true)
  assert.equal(res.body.toString('utf8'), 'vendor fixture')
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8')
  assert.deepEqual(events, ['resolveAsset', 'readFile'])
})

test('http routes: missing identity and non-owner stop before URL, body, dispatch or asset reads', async () => {
  for (const peer of [undefined, {}, { principal: {} }, { principal: { kind: 'guest' } }]) {
    const events = []
    const apiRes = mockHttpResponse()
    await createApiHandler({}, {
      readBody: async () => events.push('readBody'),
      dispatch: async () => events.push('dispatch'),
    })(unparsedRequest('POST'), apiRes, peer)
    const vendorRes = mockHttpResponse()
    await createVendorHandler({}, {
      resolveAsset: () => events.push('resolveAsset'),
      readFile: () => events.push('readFile'),
    })(unparsedRequest('GET'), vendorRes, peer)
    for (const res of [apiRes, vendorRes]) {
      assert.equal(res.statusCode, 403)
      assert.equal(res.ended, true)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'forbidden' })
    }
    assert.deepEqual(events, [])
  }
})

test('constrainToWorkspace rejects outbound symlink', () => {
  const base = wsPath('DSH-plugin')
  const link = join(base, '.audit-path-guard-link')
  mkdirSync(base, { recursive: true })
  try {
    try { unlinkSync(link) } catch {}
    try {
      // The link target must exist for the realpath walk to observe the escape.
      symlinkSync(tmpdir(), link, 'dir')
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'ENOSYS')) {
        skip('symlink unavailable on this host/filesystem')
        return
      }
      throw e
    }
    assert.throws(
      () => constrainToWorkspace(join(link, 'ssh-tunnel', '_nope')),
      new RegExp('escapes ' + escRe(workspaceRoot()) + ' via symlink'),
    )
    const unlinked = constrainToWorkspace(link, { forUnlink: true })
    assert.equal(unlinked, normalizeProjectKey(link))
  } finally {
    try { unlinkSync(link) } catch {}
  }
})

test('credential + publicHost never leak secrets', () => {
  const host = {
    id: 'h1',
    name: 'n',
    host: '1.2.3.4',
    port: 22,
    username: 'root',
    authType: 'password',
  }
  const secrets = { byHostId: { h1: { password: 's3cret', privateKeyPem: 'BEGIN' } } }
  assert.equal(hostCredentialConfigured(host, secrets), true)
  const pub = publicHost(host, secrets)
  assert.equal(pub.passwordConfigured, true)
  assert.equal(pub.credentialStatus, 'saved')
  assert.equal('password' in pub, false)
  assert.equal('privateKeyPem' in pub, false)
  assertNoSecretFields(pub)
  const model = modelHostSummary(host, secrets)
  assertNoSecretFields(model)
  assert.equal(model.credentialStatus, 'saved')
})

test('retired keyboard-interactive is unsupported, not a usable credential', () => {
  const host = { id: 'h2', authType: 'keyboardInteractive', host: 'x', username: 'u' }
  const pub = publicHost(host, { byHostId: {} })
  assert.equal(pub.credentialStatus, 'unsupported')
  assert.equal(pub.credentialConfigured, false)
})

test('chunkFromBuffer incremental', () => {
  const a = chunkFromBuffer('hello', 0)
  assert.equal(a.chunk, 'hello')
  assert.equal(a.length, 5)
  const b = chunkFromBuffer('hello world', 5)
  assert.equal(b.chunk, ' world')
  assert.equal(b.since, 5)
})

test('host key fingerprint is stable sha256 hex (no UTF-8 collision)', () => {
  const prefix = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from('ssh-ed25519'),
    Buffer.from([0, 0, 0, 32]),
  ])
  const k1 = Buffer.concat([prefix, Buffer.alloc(32, 0x80)])
  const k2 = Buffer.concat([prefix, Buffer.alloc(32, 0x81)])
  // Legacy bug: String(buf) collapsed different keys via U+FFFD.
  assert.equal(String(k1) === String(k2), true)
  const f1 = fingerprintFromHostKey(k1)
  const f2 = fingerprintFromHostKey(k2)
  assert.equal(isUsableHostFingerprint(f1), true)
  assert.equal(isUsableHostFingerprint(f2), true)
  assert.notEqual(f1, f2)
  // ssh2 hostHash path: already-hex digest is kept as-is (lowercased).
  assert.equal(fingerprintFromHostKey(f1.toUpperCase()), f1)
  assert.equal(formatHostFingerprint(f1), 'SHA256:' + f1)
  // Legacy binary stored strings are rejected as unusable.
  assert.equal(isUsableHostFingerprint(String(k1)), false)
  assert.equal(isUsableHostFingerprint('\u0000ssh-ed25519'), false)
})

test('clampTimeoutMs bounds and fallback', () => {
  assert.equal(clampTimeoutMs(undefined, 30_000), 30_000)
  assert.equal(clampTimeoutMs(0, 30_000), 30_000)
  assert.equal(clampTimeoutMs(500, 30_000), SSH_TIMEOUT_MIN_MS)
  assert.equal(clampTimeoutMs(999_999, 30_000), SSH_TIMEOUT_MAX_MS)
})

test('clampMaxBytes bounds and fallback', () => {
  assert.equal(clampMaxBytes(undefined, 262_144), 262_144)
  assert.equal(clampMaxBytes(0, 262_144), 262_144)
  assert.equal(clampMaxBytes(10, 262_144), MAX_BYTES_MIN)
  assert.equal(clampMaxBytes(999_999_999, 262_144), MAX_BYTES_MAX)
})

test('sshError carries an API code; the status map covers every code', () => {
  const e = sshError('not_found', 'nope')
  assert.equal(e.code, 'not_found')
  assert.equal(e.message, 'nope')
  for (const c of ['bad_request', 'forbidden', 'not_found', 'conflict', 'gone', 'payload_too_large']) {
    assert.equal(typeof API_ERROR_STATUS[c], 'number', c)
  }
  assert.match(hostKeyPromptMessage(), /SSH Tunnel tab/)
})

test('defaultTimeoutMsForAction', () => {
  assert.equal(defaultTimeoutMsForAction('exec'), SSH_EXEC_DEFAULT_TIMEOUT_MS)
  assert.equal(defaultTimeoutMsForAction('sftp_upload'), SSH_SFTP_TRANSFER_TIMEOUT_MS)
  assert.equal(defaultTimeoutMsForAction('sftp_list'), 30_000)
})

test('reuse live vs tombstone pick', () => {
  const key = '/workspace'
  const sessions = [
    { id: 'dead', hostId: 'h1', projectPathKey: key, status: 'disconnected', running: false, sftpEnabled: true, createdAt: 1 },
    { id: 'live', hostId: 'h1', projectPathKey: key, status: 'connected', running: true, sftpEnabled: true, createdAt: 2 },
  ]
  assert.equal(findReusableLive(sessions, { projectPathKey: key, hostId: 'h1', needsSftp: true }).id, 'live')
  assert.equal(pickOldestTombstone(sessions, { projectPathKey: key, hostId: 'h1', needsSftp: true }).id, 'dead')
  assert.equal(
    findReusableLive(
      sessions.filter((s) => s.id === 'dead'),
      { projectPathKey: key, hostId: 'h1', needsSftp: true },
    ),
    undefined,
  )
})

test('withTimeout rejects and calls onTimeout', async () => {
  let hit = false
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 1000, { onTimeout: () => { hit = true } }),
    (e) => e.timedOut === true && hit === true,
  )
})

test('disconnectedSessionError is stable English for the model', () => {
  assert.match(disconnectedSessionError(), /disconnected/i)
})

test('kbiUnsupportedError tells the model to switch auth', () => {
  assert.match(kbiUnsupportedError(), /not supported/i)
  assert.match(kbiUnsupportedError(), /password or private key/i)
})

/* ------------------------------------------------------------------ *
 * Security regression: revoking a host's workspace grant must make its  *
 * established tunnel sessions unusable AND unreconnectable, and revoke *
 * must terminate those sessions (DSH plugin upgrade audit 2026-09-08). *
 * ------------------------------------------------------------------ */

function makeRegistry({ isHostAuthorized = () => true } = {}) {
  return createSessionRegistry({
    connectClient: async () => {
      throw new Error('connectClient must not be used in offline tests')
    },
    loadSecrets: () => ({ byHostId: {} }),
    getPrompt: () => undefined,
    getHostById: (id) => ({
      id,
      name: 'x',
      host: '1.2.3.4',
      port: 22,
      username: 'root',
      authType: 'password',
    }),
    isHostAuthorized,
  })
}

function liveRec(id, hostId, projectPathKey) {
  return {
    id,
    hostId,
    projectPathKey,
    status: SSH_STATUS_CONNECTED,
    running: true,
    client: {},
    sftpEnabled: true,
    closing: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    reconnectRunner: false,
    reconnectAttempt: 0,
    connectionGeneration: 1,
    title: `t-${id}`,
    endpoint: '',
  }
}

test('requireLiveSession rechecks a grant after revocation', () => {
  let granted = true
  const registry = makeRegistry({ isHostAuthorized: () => granted })
  const key = normalizeProjectKey('/workspace/DSH-plugin')
  registry.sessions.set('s1', liveRec('s1', 'h-sg', key))
  assert.equal(registry.requireLiveSession('s1', key).id, 's1')
  granted = false
  assert.throws(() => registry.requireLiveSession('s1', key), /not authorized/)
})

test('revoked host: reconnect refuses to resurrect the session', async () => {
  const registry = makeRegistry({ isHostAuthorized: () => false })
  const key = normalizeProjectKey('/workspace/DSH-plugin')
  const rec = liveRec('s1', 'h-sg', key)
  rec.status = SSH_STATUS_DISCONNECTED
  rec.running = false
  registry.sessions.set('s1', rec)
  await assert.rejects(
    () => registry.reconnectSession('s1', { manual: true, projectPathKey: key }),
    /not authorized/,
  )
})

test('requireLiveSession and closeSession require projectPathKey', () => {
  const registry = makeRegistry()
  const key = normalizeProjectKey('/workspace/DSH-plugin')
  registry.sessions.set('s1', liveRec('s1', 'h-sg', key))
  assert.throws(() => registry.requireLiveSession('s1'), /projectPathKey required/)
  assert.throws(() => registry.requireLiveSession('s1', ''), /projectPathKey required/)
  assert.throws(() => registry.requireLiveSession('s1', normalizeProjectKey('/workspace/hk')), /not in this workspace/)
  assert.throws(() => registry.closeSession('s1'), /projectPathKey required/)
  assert.equal(registry.closeSession('s1', key).ok, true)
  assert.equal(registry.sessions.has('s1'), false)
})

test('closeSession on a missing session reports not_found', () => {
  const registry = makeRegistry()
  assert.throws(() => registry.closeSession('missing', '/workspace'), (e) => e.code === 'not_found')
})

test('closeSessionsForHost terminates only the revoked host sessions in the project', () => {
  const registry = makeRegistry()
  const keyA = normalizeProjectKey('/workspace/DSH-plugin')
  const keyB = normalizeProjectKey('/workspace/other')
  registry.sessions.set('a1', liveRec('a1', 'h-sg', keyA)) // revoked host, this workspace
  registry.sessions.set('b1', liveRec('b1', 'h2', keyA)) // other host, same project
  registry.sessions.set('c1', liveRec('c1', 'h-sg', keyB)) // same host, other project
  const out = registry.closeSessionsForHost(keyA, 'h-sg')
  assert.equal(out.closed, 1)
  assert.equal(registry.sessions.has('a1'), false)
  assert.equal(registry.sessions.has('b1'), true)
  assert.equal(registry.sessions.has('c1'), true)
})

/* ------------------------------------------------------------------ *
 * Shell output buffer: seq cursors survive ring eviction.             *
 * ------------------------------------------------------------------ */

function makeBufferRegistry() {
  return createSessionRegistry({
    connectClient: async () => ({ on() {}, end() {}, exec() {} }),
    loadSecrets: () => ({ byHostId: {} }),
    getPrompt: () => undefined,
    getHostById: (id) => ({ id, name: 'x', host: '1.2.3.4', port: 22, username: 'root', authType: 'password' }),
    isHostAuthorized: () => true,
  })
}

async function makeBufferSession() {
  const registry = makeBufferRegistry()
  const host = { id: 'h-buf', name: 'x', host: '1.2.3.4', port: 22, username: 'root', authType: 'password' }
  const created = await registry.createLiveSession({
    host,
    projectPathKey: normalizeProjectKey('/workspace/DSH-plugin'),
    sftpEnabled: false,
  })
  assert.equal(created.ok, true)
  return { registry, rec: registry.get(created.session.session_id) }
}

test('shell buffer: seq cursor delivers only unseen output', async () => {
  const { rec } = await makeBufferSession()
  rec.pushOutput('hello')
  rec.pushOutput(' world')
  let r = rec.chunkFrom(0)
  assert.equal(r.chunk, 'hello world')
  assert.equal(r.since, 2)
  assert.equal(r.seq, 2)
  assert.equal(r.dropped, false)
  assert.equal(r.chunkTruncated, false)
  r = rec.chunkFrom(r.since)
  assert.equal(r.chunk, '')
  rec.pushOutput('!')
  r = rec.chunkFrom(2)
  assert.equal(r.chunk, '!')
  assert.equal(r.seq, 3)
  // A cursor is never pinned to the buffer tail: since advances with the seq.
  assert.equal(rec.chunkFrom(99).dropped, false)
})

test('shell buffer: eviction advances baseSeq and flags dropped', async () => {
  const { rec } = await makeBufferSession()
  const big = 'x'.repeat(64 * 1024)
  for (let i = 0; i < 12; i++) rec.pushOutput(big) // 768 KiB > 512 KiB ring
  const fresh = rec.chunkFrom(0) // reader never read anything
  assert.equal(fresh.dropped, true)
  assert.ok(fresh.baseSeq > 1, 'baseSeq advanced past seq 1')
  const current = rec.chunkFrom(fresh.seq)
  assert.equal(current.dropped, false)
  // Per-response cap: 8 retained 64 KiB chunks come back in bounded slices.
  assert.ok(Buffer.byteLength(fresh.chunk) <= 256 * 1024)
  assert.equal(fresh.chunkTruncated, true)
})

test('shell buffer: single over-cap write is delivered across bounded pages', async () => {
  const { rec } = await makeBufferSession()
  rec.pushOutput('y'.repeat(300 * 1024))
  const r = rec.chunkFrom(0)
  assert.equal(r.chunk.length, 256 * 1024)
  assert.equal(r.chunk + rec.chunkFrom(r.since).chunk, 'y'.repeat(300 * 1024))
  assert.equal(r.chunkTruncated, true)
  assert.equal(r.dropped, false)
})

/* ------------------------------------------------------------------ *
 * Security regression (v0.4.3): a tool result must not be delivered   *
 * after the host's grant is revoked mid-operation, and a downloaded    *
 * file must not survive a mid-transfer revocation.                     *
 * ------------------------------------------------------------------ */

test('result gate: delivery requires a grant for this workspace and host', () => {
  const session = { projectPathKey: 'project', hostId: 'h-sg' }
  const granted = (project, host) => project === session.projectPathKey && host === session.hostId
  assert.doesNotThrow(() => assertSessionStillAuthorized(session, granted))
  assert.throws(() => assertSessionStillAuthorized({ ...session, projectPathKey: '' }, granted), /not authorized/)
  assert.throws(() => assertSessionStillAuthorized(session, undefined), /predicate required/)
  assert.throws(() => assertSessionStillAuthorized(session, () => false), /not authorized/)
  assert.throws(() => assertSessionStillAuthorized(session, () => false, 'custom denial text'), /custom denial text/)
})

test('download: failed delivery preserves the previous file', async () => {
  const dir = makeTempDir('ssh-pull-fail')
  const path = join(dir, 'result')
  writeFileSync(path, 'original')
  await assert.rejects(stagedDownload({ createReadStream: () => Readable.from(['replacement']) }, '/fixture', path, () => { throw new Error('fixture refusal') }), /fixture refusal/)
  assert.equal(readFileSync(path, 'utf8'), 'original')
  assert.deepEqual(readdirSync(dir), ['result'])
})

test('download: partial failure, Stop and timeout discard only the stage', async () => {
  for (const reason of ['error', 'abort', 'timeout']) {
    const dir = makeTempDir('ssh-download-partial'), path = join(dir, 'result')
    writeFileSync(path, 'original')
    const controller = new AbortController(), stream = new PassThrough()
    const work = stagedDownload({ createReadStream: () => stream }, '/fixture', path, () => assert.fail('unexpected commit'), { signal: controller.signal, timeoutMs: 1000 })
    stream.write('partial')
    const stage = readdirSync(dir).find(name => name.startsWith('.ssh-download-'))
    const stageFile = join(dir, stage, 'content')
    for (let i = 0; i < 50 && (!existsSync(stageFile) || !readFileSync(stageFile).length); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(readFileSync(stageFile, 'utf8'), 'partial')
    if (reason === 'error') stream.destroy(new Error('fixture read failed'))
    if (reason === 'abort') controller.abort()
    await assert.rejects(work, reason === 'error' ? /fixture read failed/ : reason === 'abort' ? /abort/i : /timed out/)
    assert.equal(stream.closed, true); assert.deepEqual(readdirSync(dir), ['result']); assert.equal(readFileSync(path, 'utf8'), 'original')
  }
})

test('download: complete delivery replaces the previous file', async () => {
  const path = join(makeTempDir('ssh-pull-ok'), 'result')
  writeFileSync(path, 'original')
  await stagedDownload({ createReadStream: () => Readable.from(['replacement']) }, '/fixture', path, () => {})
  assert.equal(readFileSync(path, 'utf8'), 'replacement')
})

test('upload: invalid local source makes no remote calls', async () => {
  const dir = makeTempDir('ssh-put-source')
  let calls = 0
  const sftp = { open() { calls++; throw new Error('unexpected open') } }
  for (const source of [join(dir, 'missing'), dir]) await assert.rejects(sftpFastPut(sftp, source, '/fixture'))
  assert.equal(calls, 0)
})

test('upload: OPEN creation mode, sequential writes and acknowledged close', async () => {
  const source = join(makeTempDir('ssh-put-ok'), 'content')
  const data = Buffer.alloc(150000, 120)
  writeFileSync(source, data)
  for (const existingMode of [null, 0o640]) {
    let mode = existingMode, closed = false, bytes = 0
    const chunks = [], handle = Buffer.from('file')
    const sftp = {
      open(path, flags, attrs, cb) { assert.equal(path, '/fixture'); assert.equal(flags, 'w'); assert.equal(attrs.mode, 0o600); mode ??= attrs.mode; cb(null, handle) },
      write(h, chunk, start, len, pos, cb) { assert.equal(h, handle); assert.equal(pos, bytes); chunks.push(chunk.subarray(start, start + len)); bytes += len; cb() },
      close(h, cb) { assert.equal(h, handle); setTimeout(() => { closed = true; cb() }, 10) },
    }
    await sftpFastPut(sftp, source, '/fixture')
    assert.deepEqual(Buffer.concat(chunks), data)
    assert.equal(mode, existingMode ?? 0o600)
    assert.equal(closed, true)
  }
})

test('upload: late OPEN is closed before Stop or timeout settles', async () => {
  const source = join(makeTempDir('ssh-put-stop'), 'content')
  writeFileSync(source, 'fixture')
  for (const stop of [true, false]) {
    const controller = new AbortController(); let closed = false, writes = 0
    const sftp = {
      open(_p, _f, _a, cb) { if (stop) controller.abort(); setTimeout(() => cb(null, Buffer.from('h')), stop ? 30 : 1100) },
      write(_h, _b, _s, _l, _o, cb) { writes++; cb() },
      close(_h, cb) { setTimeout(() => { closed = true; cb() }, 10) },
    }
    await assert.rejects(sftpFastPut(sftp, source, '/fixture', { signal: controller.signal, timeoutMs: 1000 }), stop ? /abort/i : /timed out/)
    assert.equal(closed, true); assert.equal(writes, 0)
  }
})

test('transfer: Stop settles after source and destination close', async () => {
  const controller = new AbortController()
  const input = new PassThrough()
  const output = new Writable({ write(_data, _enc, cb) { cb() }, destroy(error, cb) { setTimeout(() => cb(error), 20) } })
  const work = transferStreams('sftp_upload', () => input, () => output, { signal: controller.signal })
  input.write('fixture')
  controller.abort()
  await assert.rejects(work, /abort/i)
  assert.equal(input.closed, true)
  assert.equal(output.closed, true)
})

test('sftp text: retained prefix is independent of chunk boundaries', async () => {
  for (const parts of [['abcdef'], ['ab', 'cdef'], ['abc', 'def']]) {
    const result = await sftpReadFile({ createReadStream: () => Readable.from(parts.map(p => Buffer.from(p))) }, '/fixture', 3)
    assert.deepEqual(result, { content: 'abc', truncated: true, size: 6 })
  }
})

test('terminal input: whitespace and Enter are data', () => {
  for (const input of [' ', '\r', '\n', '  echo hi\n']) assert.equal(terminalInput(input), input)
  for (const input of [undefined, '']) assert.throws(() => terminalInput(input))
})

test('shell buffer: UTF-8 split across transport events stays intact', async () => {
  const { rec, registry } = await makeBufferSession()
  rec.client.shell = (_opts, cb) => cb(null, new PassThrough())
  const stream = await registry.ensureShell(rec)
  for (const byte of Buffer.from('中🙂')) stream.write(Buffer.from([byte]))
  stream.write(Buffer.from([0xe4])); stream.emit('close')
  const next = await registry.ensureShell(rec)
  next.write(Buffer.from('中文')); next.emit('close')
  assert.equal(rec.chunkFrom(0).chunk, '中🙂�中文')
})

test('shell buffer: Unicode pages respect bytes and advance cursors', async () => {
  const { rec } = await makeBufferSession()
  const text = '中🙂'.repeat(65000)
  rec.pushOutput(text)
  let since = 0, joined = '', count = 0
  do {
    const page = rec.chunkFrom(since)
    assert.equal(page.length, Buffer.byteLength(page.chunk)); assert.ok(page.length <= 256 * 1024)
    assert.ok(page.since > since); assert.equal(page.dropped, false)
    joined += page.chunk; since = page.since; count++
    if (!page.chunkTruncated) break
  } while (true)
  assert.ok(count > 1); assert.equal(joined, text); assert.equal(rec.chunkFrom(since).chunk, '')
})

test('summary projection: every restricted key is detected', () => {
  for (const key of ['password', 'privateKeyPem', 'privateKey', 'passphrase', 'secret']) {
    assert.throws(() => assertNoSecretFields([{ [key]: 'fixture' }]), /must not carry/)
  }
})

test('host key approval requires the current workspace grant and endpoint', () => {
  const prompt = { projectPathKey: 'project', hostId: 'fixture', host: 'example.invalid', port: 22 }
  assert.doesNotThrow(() => assertPromptGrant(prompt, 'project', prompt, () => true))
  for (const args of [['other', prompt, true], ['project', prompt, false], ['project', { ...prompt, port: 23 }, true]]) {
    assert.throws(() => assertPromptGrant(prompt, args[0], args[1], () => args[2]))
  }
})

test('vendor: allowlist resolves the three xterm assets to existing files', () => {
  assert.deepEqual(Object.keys(VENDOR_ASSETS).sort(), ['addon-fit.js', 'xterm.css', 'xterm.js'])
  for (const [name, entry] of Object.entries(VENDOR_ASSETS)) {
    assert.equal(isVendorAssetAllowed(name), true, name)
    const r = resolveVendorAsset(name)
    assert.equal(existsSync(r.path), true, `${name} -> ${r.path}`)
    assert.equal(typeof r.type, 'string')
  }
})

test('vendor: unknown or traversing names are rejected', () => {
  assert.equal(isVendorAssetAllowed('../../etc/passwd'), false)
  assert.equal(isVendorAssetAllowed('xterm.js?x=1'), false)
  assert.equal(isVendorAssetAllowed('xterm.js/../'), false)
  assert.throws(() => resolveVendorAsset('../../etc/passwd'), /not allowed/)
  assert.throws(() => resolveVendorAsset(''), /not allowed/)
})

/* ------------------------------------------------------------------ *
 * Remote exec settlement semantics, driven against a real (local,     *
 * in-process) ssh2.Server: exit-status, exit-signal, connection cut,   *
 * UTF-8 split across data events, max_bytes, and cwd composition.     *
 * ------------------------------------------------------------------ */

const HOST_KEY_PEM = (() => {
  // ssh2's key parser wants classic PEM formats; PKCS#1 RSA parses reliably.
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return privateKey
})()

async function startSshServer(onExec, onSftp) {
  const server = new SshServer({ hostKeys: [HOST_KEY_PEM] }, (client) => {
    // The first connect raises a host-key prompt and closes before authentication.
    client.on('error', error => { if (error.level !== 'handshake' && error.code !== 'ECONNRESET') throw error })
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'user' && ctx.password === 'pass') ctx.accept()
      else ctx.reject()
    })
    client.on('session', (accept) => {
      const session = accept()
      if (onSftp) session.on('sftp', acceptSftp => onSftp(acceptSftp()))
      session.on('exec', (acceptExec, rejectExec, info) => onExec(client, acceptExec, info))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server
}

async function makeLiveSession(server) {
  const port = server.address().port
  const registry = createSessionRegistry({
    connectClient: () =>
      new Promise((resolve, reject) => {
        const c = new Client()
        c.on('ready', () => resolve(c))
        c.on('error', reject)
        c.connect({ host: '127.0.0.1', port, username: 'user', password: 'pass', readyTimeout: 5000 })
      }),
    loadSecrets: () => ({ byHostId: {} }),
    getPrompt: () => undefined,
    getHostById: (id) => ({ id, name: 't', host: '127.0.0.1', port, username: 'user', authType: 'password' }),
    isHostAuthorized: () => true,
  })
  const host = { id: 'h-ssh', name: 't', host: '127.0.0.1', port, username: 'user', authType: 'password' }
  const created = await registry.createLiveSession({
    host,
    projectPathKey: normalizeProjectKey('/workspace/DSH-plugin'),
    sftpEnabled: false,
  })
  assert.equal(created.ok, true)
  const rec = registry.get(created.session.session_id)
  return { registry, rec }
}

async function stopServer(server, registry) {
  for (const s of registry.sessions.values()) {
    try { s.client?.end() } catch {}
  }
  await new Promise((resolve) => server.close(resolve))
}

// One server + one live session per test; `run` receives an exec() bound to
// the session record, mirroring registry.execOnSession.
async function execFixture(onServerExec, run) {
  const server = await startSshServer(onServerExec)
  const { registry, rec } = await makeLiveSession(server)
  try {
    await run((command, opts) => registry.execOnSession(rec, command, opts))
  } finally {
    await stopServer(server, registry)
  }
}

test('exec: non-zero status preserves both streams and the exit code', async () => {
  await execFixture(
    (client, accept) => {
      const stream = accept()
      stream.write('out-ok')
      stream.stderr.write('command not found')
      stream.exit(127)
      stream.end()
    },
    async (exec) => {
      const r = await exec('any')
      assert.equal(r.exitKnown, true)
      assert.equal(r.code, 127)
      assert.equal(r.signal, null)
      assert.equal(r.connectionDropped, false)
      assert.equal(r.truncated, false)
      assert.equal(r.stdout, 'out-ok')
      assert.equal(r.stderr, 'command not found')
    },
  )
})

test('exec: signal death reports the signal, not exit 0', async () => {
  await execFixture(
    (client, accept) => {
      const stream = accept()
      stream.write('partial')
      stream.exit('KILL') // exit-signal, no exit-status
      stream.close()
    },
    async (exec) => {
      const r = await exec('any')
      assert.equal(r.exitKnown, false)
      assert.equal(r.code, null)
      assert.equal(r.signal, 'SIGKILL')
      assert.equal(r.connectionDropped, false)
    },
  )
})

test('exec: connection cut reports connectionDropped, not exit 0', async () => {
  await execFixture(
    (client, accept) => {
      const stream = accept()
      stream.write('half')
      setImmediate(() => {
        try { client.end() } catch {}
      })
    },
    async (exec) => {
      const r = await exec('any')
      assert.equal(r.exitKnown, false)
      assert.equal(r.code, null)
      assert.equal(r.signal, null)
      assert.equal(r.connectionDropped, true)
    },
  )
})

test('exec: UTF-8 split across data events survives (no U+FFFD)', async () => {
  await execFixture(
    (client, accept) => {
      const stream = accept()
      const buf = Buffer.from('中文测试', 'utf8')
      stream.write(buf.subarray(0, 5))
      stream.write(buf.subarray(5))
      stream.exit(0)
      stream.end()
    },
    async (exec) => {
      const r = await exec('any')
      assert.equal(r.exitKnown, true)
      assert.equal(r.code, 0)
      assert.equal(r.stdout, '中文测试')
    },
  )
})

test('exec: max_bytes truncates by byte and flags truncated', async () => {
  await execFixture(
    (client, accept) => {
      const stream = accept()
      stream.write('a'.repeat(700))
      stream.stderr.write('b'.repeat(700))
      stream.exit(0)
      stream.end()
    },
    async (exec) => {
      const r = await exec('any', { maxBytes: 1024 })
      assert.equal(r.truncated, true)
      assert.equal(Buffer.byteLength(r.stdout + r.stderr), 1024)
      // Sub-floor values clamp to 1 KiB instead of trusting 10.
      const r2 = await exec('any', { maxBytes: 10 })
      assert.equal(Buffer.byteLength(r2.stdout + r2.stderr), 1024)
    },
  )
})

test('exec: cwd is single-quote escaped and echoed; relative cwd rejects', async () => {
  const seen = []
  await execFixture(
    (client, accept, info) => {
      seen.push(info.command)
      const stream = accept()
      stream.exit(0)
      stream.end()
    },
    async (exec) => {
      await exec('echo hi', { cwd: "/tmp/it's" })
      assert.equal(seen[0], "cd -- '/tmp/it'\\''s' || exit 1\necho hi")
      const r = await exec('echo hi', { cwd: '/tmp/plain' })
      assert.equal(seen[1], "cd -- '/tmp/plain' || exit 1\necho hi")
      assert.equal(r.cwd, '/tmp/plain')
      await assert.rejects(
        () => exec('echo hi', { cwd: 'relative/path' }),
        /absolute POSIX/,
      )
      assert.equal(seen.length, 2, 'relative cwd never dialed the remote')
    },
  )
})

await Promise.all(pending)

// Run after the other mount test. The plugin owns a single session registry.
test('exec: owner defaults, model approvals and SFTP use the same live project and host', async () => {
  const requests = [], commands = [], directories = [], writes = []
  let ssh, decide = () => 'rejected', mode = 'workspace-write'
  const server = await startSshServer((_client, accept, info) => {
    commands.push(info.command)
    const stream = accept()
    stream.exit(0)
    stream.end()
  }, sftp => {
    sftp.on('OPENDIR', (id, path) => { directories.push(path); sftp.handle(id, Buffer.from('dir')) })
    sftp.on('READDIR', id => sftp.status(id, 1))
    sftp.on('CLOSE', id => sftp.status(id, 0))
    sftp.on('MKDIR', (id, path) => { writes.push(path); sftp.status(id, 0) })
    sftp.on('RENAME', (id, from, to) => { writes.push([from, to]); sftp.status(id, 0) })
    sftp.on('OPEN', (id, path, flags) => {
      if (flags !== 1) { writes.push(path); return sftp.status(id, 3) }
      if (path === '/changed/restrict') mode = 'read-only'
      sftp.handle(id, Buffer.from('file'))
    })
    sftp.on('READ', (id, handle, offset) => offset ? sftp.status(id, 1) : sftp.data(id, Buffer.from('replacement')))
    sftp.on('REMOVE', (id, path) => { writes.push(path); sftp.status(id, 0) })
  })
  const disposers = []
  const agent = { session: { id: 'model', header: { cwd: WS_ROOT } } }
  const services = {
    sandboxPolicy: { resolve({ session }) { assert.equal(session, agent.session); return { mode, workspaceRoot: WS_ROOT } } },
    approval: { request(req) { requests.push(req); return decide() } },
  }
  const ctx = {
    sessions: { get: () => agent.session }, get: key => services[key],
    webServer: { register: () => () => {} },
    tools: { register(tool) { ssh = tool; return () => {} } },
    effect(fn) { disposers.push(fn()) },
  }
  const handle = createApiHandler(ctx)
  async function api(method, fields = {}, expected = 200) {
    const res = mockHttpResponse()
    await handle({ method: 'POST', url: `/dsh-ssh-tunnel/api/${method}`,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ projectPathKey: WS_ROOT, ...fields })) },
    }, res, owner)
    const result = JSON.parse(res.body)
    assert.equal(res.statusCode, expected, `${method}: ${result.error}`)
    return result
  }
  try {
    apply(ctx)
    const host = { host: '127.0.0.1', port: server.address().port, username: 'user', authType: 'password', password: 'pass' }
    const hostId = (await api('saveHost', { host })).host.id
    assert.deepEqual(await api('scanOpenSsh'), { configs: [] })
    const sshDir = join(homedir(), '.ssh')
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(sshDir, 'config'), [
      `Host saved\n HostName ${host.host}\n Port ${host.port}\n User ${host.username}`,
      'Host one\n HostName example.invalid\n User demo\n IdentityFile ~/.ssh/placeholder',
      'Host alias\n HostName EXAMPLE.INVALID\n User demo\n Port 22',
      'Host two\n HostName example.invalid\n User other',
    ].join('\n'))
    const scan = await api('scanOpenSsh')
    assert.deepEqual(Object.keys(scan), ['configs'])
    assert.deepEqual(scan.configs.map(c => c.name), ['one', 'two'])
    assert.equal(scan.configs[0].privateKeyPath, `${homedir()}/.ssh/placeholder`)
    const alias = { ...host, name: 'other-name' }
    assert.equal((await api('importScan', { entry: alias })).host.id, hostId)
    assert.equal((await api('listHosts')).hosts.filter(h => h.port === host.port).length, 1)
    const other = wsPath('second')
    const set = (path, projectPathKey = WS_ROOT, status = 200) => api('setRemoteDir', { hostId, path, projectPathKey }, status)
    const grant = (hostIds, projectPathKey = WS_ROOT) => api('setGrants', { hostIds, projectPathKey })
    await set('/work', WS_ROOT, 403)
    await grant([hostId])
    await grant([hostId], other)
    await set('/other', other)
    await set('/work')
    await set('relative', WS_ROOT, 400)
    assert.equal((await grant([hostId])).remoteDirs[hostId], '/work')
    assert.equal((await api('getGrants', { projectPathKey: other })).remoteDirs[hostId], '/other')
    const { promptId } = await api('connect', { hostId })
    assert.ok(promptId)
    const { session } = await api('answerPrompt', { promptId, trustHostKey: true, connectAfter: true })
    const sessionId = session.session_id
    const run = (action, args = {}, signal) => ssh.execute({ session_id: sessionId, action, ...args }, { agent, callId: 'fixture', signal })
    assert.match((await run('list_hosts')).text, /remote_dir="\/work"/)
    await api('sftpList', { sessionId })
    await run('sftp_list', { path: 'sub' })
    await run('sftp_list', { path: '/absolute' })
    assert.deepEqual(directories, ['/work', '/work/sub', '/absolute'])
    const browse = path => api('sftpList', { sessionId, path })
    const opened = await browse('D:/Projects')
    assert.equal(opened.path, 'D:/Projects')
    await set(opened.path)
    assert.equal((await browse()).path, 'D:/Projects')
    assert.match((await run('list_hosts')).text, /remote_dir="D:\/Projects"/)
    await run('sftp_list', { path: 'sub' })
    await browse('D:/Projects/sub')
    await run('sftp_list', { path: 'E:\\Other' })
    assert.deepEqual(directories.slice(-3), ['D:/Projects/sub', 'D:/Projects/sub', 'E:/Other'])
    await set('/work')
    assert.equal(requests.length, 0)
    writeFileSync(wsPath('fixture.txt'), 'fixture')
    const mutations = {
      exec: { command: 'pwd' }, send_input: { data: 'pwd\n' }, sftp_mkdir: { path: 'new' },
      sftp_write_text: { path: 'note', content: 'text' }, sftp_delete: { path: 'old' },
      sftp_rename: { from_path: 'old', to_path: '/new' }, sftp_upload: { local_path: 'fixture.txt', remote_path: 'up' },
    }
    for (const [action, args] of Object.entries(mutations)) await assert.rejects(run(action, args), /approval: rejected/)
    assert.equal(requests.length, Object.keys(mutations).length)
    assert.ok(requests.every(req => req.agent === agent && req.callId === 'fixture' && req.toolName === 'SSHManager'))
    assert.match(requests[2].reason, /\/work\/new/)
    await assert.rejects(run('sftp_rename', { path: 'fallback', from_path: 'old' }), /to_path required/)
    const approval = services.approval
    delete services.approval
    await assert.rejects(run('exec', mutations.exec), /approval unavailable/)
    services.approval = approval
    const stop = new AbortController()
    decide = () => { stop.abort(); return 'allowed-once' }
    await assert.rejects(run('exec', mutations.exec, stop.signal), { name: 'AbortError' })
    decide = async () => { await set('/changed'); return 'allowed-once' }
    await assert.rejects(run('sftp_mkdir', mutations.sftp_mkdir), /target changed/)
    assert.deepEqual(writes, [])
    assert.deepEqual(commands, [])
    decide = () => 'allowed-once'
    const count = requests.length
    await run('exec', mutations.exec)
    await run('exec', { ...mutations.exec, cwd: '/once' })
    await run('sftp_rename', mutations.sftp_rename)
    assert.equal(requests.length, count + 3)
    assert.deepEqual(commands, ["cd -- '/changed' || exit 1\npwd", "cd -- '/once' || exit 1\npwd"])
    assert.deepEqual(writes, [['/changed/old', '/new']])
    const download = remote_path => run('sftp_download', { remote_path, local_path: 'fixture.txt' })
    await assert.rejects(download('restrict'), /writable DSH/)
    assert.equal(readFileSync(wsPath('fixture.txt'), 'utf8'), 'fixture')
    assert.ok(!readdirSync(WS_ROOT).some(name => name.startsWith('.ssh-download-')))
    mode = 'workspace-write'
    await download('normal')
    assert.equal(readFileSync(wsPath('fixture.txt'), 'utf8'), 'replacement')
    mode = 'read-only'
    decide = () => 'cancelled'
    await assert.rejects(run('exec', mutations.exec), /approval: cancelled/)
    await assert.rejects(run('sftp_download', { remote_path: 'x', local_path: 'missing/download' }), /writable DSH/)
    assert.equal(existsSync(wsPath('missing')), false)
    await api('sftpMkdir', { sessionId, path: 'manual ' })
    mode = 'danger-full-access'
    await set(null)
    await run('exec', mutations.exec)
    assert.equal(commands.at(-1), 'pwd')
    assert.equal(requests.length, count + 4)
    assert.deepEqual(writes, [['/changed/old', '/new'], '/changed/manual '])
    mode = 'workspace-write'
    await set('/restored')
    decide = async () => { await grant([]); return 'allowed-once' }
    await assert.rejects(run('exec', mutations.exec), /session not found|not authorized|not running/)
    assert.equal(commands.length, 3)
    assert.deepEqual((await grant([hostId])).remoteDirs, {})
    await api('deleteHost', { id: hostId })
    assert.deepEqual((await api('getGrants', { projectPathKey: other })).remoteDirs, {})
  } finally {
    for (const dispose of disposers.reverse()) dispose()
    await new Promise(resolve => server.close(resolve))
  }
})
await Promise.all(pending)
for (const d of tempDirs) {
  try { rmSync(d, { recursive: true, force: true }) } catch {}
}
console.log(`\n${passed} passed, ${skipped} skipped, ${failed} failed`)
if (failed) {
  process.exit(1)
}
console.log('all passed')
