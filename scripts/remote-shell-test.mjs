import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createSessionRegistry } from '../lib/session.js'

// Execute only fixed test commands in a local POSIX shell. No SSH daemon, accounts or network.
function run(command, cwd, input) {
  const r = spawnSync('sh', ['-c', command], {
    cwd, input, timeout: 5000, encoding: 'utf8',
    env: { ...process.env, SHELL: '/bin/sh', ENV: '', BASH_ENV: '', HISTFILE: '/dev/null' },
  })
  if (r.error) throw r.error
  return r
}

async function fixture(t, windows = false) {
  const root = realpathSync(tmpdir())
  const dir = mkdtempSync(join(root, "ssh-test O'Brien & [test] $x-"))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), root)
    rmSync(dir, { recursive: true })
  })
  const path = windows ? dir.replaceAll('\\', '/') : run('pwd', dir).stdout.trimEnd()
  if (!windows) assert.ok(path.startsWith('/'))
  const state = { path, allowed: true, calls: [] }
  const host = { id: 'fixture', username: 'first', host: 'first.invalid', port: 2201 }
  const client = new EventEmitter()
  client.end = () => {}
  client.shell = (_opts, cb) => state.calls.push({ cb })
  client.exec = (command, opts, cb) => {
    if (cb) {
      assert.equal(opts.pty.term, 'xterm-color')
      state.calls.push({ command, cb })
      return
    }
    const result = run(command)
    const channel = stream()
    opts(null, channel)
    channel.emit('data', Buffer.from(result.stdout))
    channel.stderr.emit('data', Buffer.from(result.stderr))
    channel.emit('close', result.status)
  }
  const registry = createSessionRegistry({
    connectClient: async () => client,
    getHostById: id => id === host.id ? host : undefined,
    loadSecrets: () => ({}),
    isHostAuthorized: () => state.allowed,
    getRemoteDir(project, host) {
      assert.equal(project, rec.projectPathKey)
      assert.equal(host, 'fixture')
      return state.path
    },
  })
  const created = await registry.createLiveSession({ host, projectPathKey: dir, sftpEnabled: false })
  const rec = registry.get(created.session.session_id)
  t.after(() => registry.closeAll())
  return { state, registry, rec, path, host, client }
}

function stream() {
  return Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    close() { this.closed = true; this.emit('close') },
  })
}

test('exec: use current project directory, preserve literal names and gate the whole script', async t => {
  const { state, registry, rec, path } = await fixture(t)
  const exec = (command, cwd) => registry.execOnSession(rec, command, { cwd })
  const ok = await exec('pwd; printf end')
  assert.equal(ok.cwd, path)
  assert.equal(ok.stdout, `${path}\nend`)
  state.path = `${path}/missing `
  const failed = await exec('printf first; printf second\nprintf third || printf fourth')
  assert.equal(failed.cwd, state.path)
  assert.notEqual(failed.code, 0)
  assert.equal(failed.stdout, '')
  assert.ok(failed.stderr)
  assert.equal((await exec('pwd', path)).stdout, `${path}\n`)
  for (const cwd of ['', null, 'relative', '/bad\npath', '/bad\x00path']) {
    await assert.rejects(exec('pwd', cwd), { code: 'bad_request' })
  }
  state.path = undefined
  assert.equal((await exec('printf original')).cwd, null)
})

test('PTY: concurrent opens wait for cd, keep existing shell, reopen against latest default', async t => {
  const { state, registry, rec, path } = await fixture(t)
  const first = registry.ensureShell(rec)
  const second = registry.ensureShell(rec)
  assert.equal(state.calls.length, 1)
  const channel = stream()
  const [{ command, cb }] = state.calls
  cb(null, channel)
  assert.equal(rec.shellStream, null)
  const result = run(command, undefined, 'pwd\nexit\n')
  assert.equal(result.status, 0, result.stderr)
  for (const byte of Buffer.from(result.stdout)) channel.emit('data', Buffer.from([byte]))
  assert.equal(await first, channel)
  assert.equal(await second, channel)
  assert.equal(rec.getOutputText(), `${path}\n`)
  state.path = `${path}/missing`
  assert.equal(await registry.ensureShell(rec), channel)
  channel.close()
  const pending = registry.ensureShell(rec)
  const next = state.calls[1]
  const failed = run(next.command, undefined, 'printf unexpected\nexit\n')
  assert.notEqual(failed.status, 0)
  assert.equal(failed.stdout, '')
  const rejected = stream()
  next.cb(null, rejected)
  rejected.emit('data', Buffer.from(failed.stderr))
  rejected.emit('close', failed.status)
  await assert.rejects(pending, /missing/)
  assert.equal(rec.shellStream, null)
  state.path = undefined
  const regular = registry.ensureShell(rec)
  assert.equal(state.calls[2].command, undefined)
  const login = stream()
  state.calls[2].cb(null, login)
  assert.equal(await regular, login)
})

test('PTY: revoke while awaiting readiness, discard late channel after session close', async t => {
  const { state, registry, rec } = await fixture(t)
  const pending = registry.ensureShell(rec)
  const [{ command, cb }] = state.calls
  const channel = stream()
  cb(null, channel)
  state.allowed = false
  channel.emit('data', Buffer.from(run(command, undefined, 'exit\n').stdout))
  await assert.rejects(pending, { code: 'forbidden' })
  assert.equal(channel.closed, true)
  state.allowed = true
  const late = registry.ensureShell(rec)
  registry.closeSessionsForHost(rec.projectPathKey, rec.hostId)
  const stale = stream()
  state.calls[1].cb(null, stale)
  await assert.rejects(late)
  assert.equal(stale.closed, true)
  assert.equal(rec.shellStream, null)
})

test('PTY: reconnect and Stop cancel pending opens; a late callback cannot replace the current channel', async t => {
  const { state, registry, rec, host } = await fixture(t)
  const waiting = assert.rejects(registry.ensureShell(rec), { code: 'conflict' })
  rec.status = 'disconnected'
  rec.running = false
  Object.assign(host, { username: 'next', host: 'next.invalid', port: 2222 })
  await registry.reconnectSession(rec.id, { projectPathKey: rec.projectPathKey })
  await waiting
  assert.equal(rec.endpoint, 'next@next.invalid:2222')
  const controller = new AbortController()
  const cancelled = registry.ensureShell(rec, { signal: controller.signal })
  const abandoned = stream()
  state.calls[1].cb(null, abandoned)
  controller.abort()
  await assert.rejects(cancelled, { aborted: true })
  assert.equal(abandoned.closed, true)
  state.path = undefined
  const fresh = registry.ensureShell(rec)
  const current = stream()
  state.calls[2].cb(null, current)
  assert.equal(await fresh, current)
  const stale = stream()
  state.calls[0].cb(null, stale)
  assert.equal(stale.closed, true)
  assert.equal(rec.shellStream, current)
})

function reply(cb, stdout, status = 0, stderr = '') {
  const channel = stream()
  cb(null, channel)
  channel.emit('data', Buffer.from(stdout))
  channel.stderr.emit('data', Buffer.from(stderr))
  channel.emit('close', status)
}

test('drive paths: unknown login shell, revoked access and cancelled detection never dispatch user commands', async t => {
  const { client, registry, rec, state } = await fixture(t)
  state.path = 'D:/project'
  const calls = []
  client.exec = (script, cb) => { calls.push(script); reply(cb, 'unexpected shell') }
  await assert.rejects(registry.execOnSession(rec, 'user_command'), /Windows shell/)
  client.exec = (script, cb) => { calls.push(script); state.allowed = false; reply(cb, 'DSH_Windows_NT_$PSHOME') }
  await assert.rejects(registry.execOnSession(rec, 'user_command'), { code: 'forbidden' })
  state.allowed = true
  let late
  client.exec = (script, cb) => { calls.push(script); late = cb }
  const changed = registry.execOnSession(rec, 'user_command', { cwd: state.path })
  state.path = 'D:/different'
  reply(late, 'DSH_Windows_NT_$PSHOME')
  await assert.rejects(changed, { code: 'conflict' })
  const replaced = registry.execOnSession(rec, 'user_command')
  rec.client = {}
  reply(late, 'DSH_Windows_NT_$PSHOME')
  await assert.rejects(replaced, { code: 'conflict' })
  rec.client = client
  const controller = new AbortController()
  const cancelled = registry.execOnSession(rec, 'user_command', { signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, { aborted: true })
  reply(late, 'DSH_Windows_NT_$PSHOME')
  const first = registry.ensureShell(rec)
  const second = registry.ensureShell(rec)
  registry.closeAll()
  await Promise.all([assert.rejects(first), assert.rejects(second)])
  reply(late, 'DSH_Windows_NT_$PSHOME')
  assert.equal(calls.length, 6)
  for (const script of calls) assert.equal(script, 'echo DSH_%OS%_$PSHOME')
})

if (process.platform === 'win32') for (const executable of ['cmd.exe', 'powershell.exe', 'pwsh.exe']) {
  test(`Windows directory: ${executable} exec and interactive shell`, async t => {
    const { state, registry, rec, client, path } = await fixture(t, true)
    const cmd = executable === 'cmd.exe'
    const pwd = cmd ? 'cd' : '(Get-Location).Path'
    const entered = output => output.includes(path.split('/').at(-1))
    client.exec = (command, opts, cb) => {
      const args = cmd ? ['/d', '/s', '/c', `"${command}"`] : ['-NoProfile', '-NoLogo', '-Command', command]
      const result = spawnSync(executable, args, {
        windowsVerbatimArguments: cmd, encoding: 'utf8', timeout: 6000,
        input: cb ? `${pwd}\r\nexit\r\n` : undefined,
      })
      if (result.error) throw result.error
      if (!cb) return reply(opts, result.stdout, result.status, result.stderr)
      assert.equal(opts.pty.term, 'xterm-color')
      const channel = stream()
      cb(null, channel)
      channel.emit('data', Buffer.from(result.stdout))
      if (result.status !== 0) channel.emit('close', result.status)
    }
    const success = await registry.execOnSession(rec, pwd)
    assert.equal(success.code, 0, success.stderr)
    assert.ok(entered(success.stdout))
    assert.equal(success.cwd, path)
    state.path = `${path}/missing`
    const failed = await registry.execOnSession(rec, cmd ? 'echo FIRST & echo SECOND' : 'echo FIRST; echo SECOND')
    assert.notEqual(failed.code, 0)
    assert.equal(failed.stdout, '')
    await assert.rejects(registry.ensureShell(rec), /missing/)
    state.path = path
    await registry.ensureShell(rec)
    assert.ok(entered(rec.getOutputText()))
    assert.doesNotMatch(rec.getOutputText(), /DSH_READY_/)
  })
}
