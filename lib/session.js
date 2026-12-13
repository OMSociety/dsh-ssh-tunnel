import { StringDecoder } from 'node:string_decoder'
/**
 * In-memory SSH session registry: live / tombstone / close.
 * Transport connect (host-key prompts) is injected as connectClient.
 */
import { randomUUID } from 'node:crypto'
import { normalizeProjectKey } from './shared/path.js'
import { isDrivePath, validateRemoteDir } from './shared/remote-dir.js'
import {
  MAX_BYTES_EXEC_DEFAULT,
  SSH_EXEC_DEFAULT_TIMEOUT_MS,
  SSH_READY_TIMEOUT_MS,
  SSH_RECONNECT_ATTEMPT_TIMEOUT_MS,
  SSH_RECONNECT_DELAYS_MS,
  SSH_RECONNECT_MAX_ATTEMPTS,
  SSH_SFTP_META_TIMEOUT_MS,
  SSH_SHELL_OPEN_TIMEOUT_MS,
  SSH_STATUS_CONNECTED,
  SSH_STATUS_DISCONNECTED,
  SSH_STATUS_RECONNECTING,
  clampMaxBytes,
  clampTimeoutMs,
  findReusableLive,
  hostKeyPromptMessage,
  isLiveStatus,
  kbiReconnectError,
  kbiUnsupportedError,
  sshError,
  withTimeout,
} from './shared/session-policy.js'

const MAX_OUT = 512 * 1024
// Per-shellRead response cap. A client that falls behind reads in bounded
// slices and keeps advancing its cursor instead of one unbounded dump.
const SHELL_READ_CHUNK_MAX = 256 * 1024

// Windows OpenSSH delegates exec to the configured login shell. Probe on this
// connection only; never test a shell by running the user's command twice.
function detectWindowsShell(client, signal) {
  return new Promise((resolve, reject) => {
    client.exec('echo DSH_%OS%_$PSHOME', (error, stream) => {
      if (error) return reject(error)
      const stop = () => {
        try { stream.close() } catch {}
        try { stream.destroy?.() } catch {}
      }
      stream.on('error', reject)
      if (signal.aborted) return stop()
      signal.addEventListener('abort', stop, { once: true })
      let output = ''
      stream.stderr.resume?.()
      stream.on('data', data => {
        if (output.length < 1024) output += data.toString('utf8')
      })
      stream.once('close', code => {
        signal.removeEventListener('abort', stop)
        const tag = output.trim()
        if (code === 0 && tag === 'DSH_Windows_NT_$PSHOME') return resolve('cmd')
        if (code === 0 && /^DSH_%OS%_[A-Za-z]:[\\/]/.test(tag)) return resolve('powershell')
        reject(sshError('conflict', 'Cannot identify Windows shell. Expected cmd.exe, Windows PowerShell or pwsh.'))
      })
    })
  })
}

// A failed directory change must stop the entire script, not just its first command.
function inDirectory(cwd, command, shell, marker) {
  if (cwd === undefined) return command
  if (shell === 'cmd') {
    // cmd expands percent variables (and sometimes !variables!) even inside quotes.
    if (/["%!]/.test(cwd)) throw sshError('bad_request', 'cmd.exe cannot safely use a directory containing ", % or !')
    const body = marker ? `%ComSpec% /d /k echo ${marker}` : command
    return `cd /d "${cwd}" || exit /b 1 & ${body}`
  }
  if (shell === 'powershell') {
    // Embed only data. PowerShell treats even smart quotes as string delimiters.
    const encoded = Buffer.from(cwd).toString('base64')
    const path = `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`
    // A new process does not reliably inherit Windows PowerShell's current location.
    const body = marker ? `[Console]::Write('${marker}'); $Host.EnterNestedPrompt()` : command
    return `Set-Location -LiteralPath ${path} -ErrorAction Stop; ${body}`
  }
  const body = marker
    ? `test -f "\${SHELL:-/bin/sh}" && test -x "\${SHELL:-/bin/sh}" && printf '%s' '${marker}' && exec "\${SHELL:-/bin/sh}" -i`
    : command
  return `cd -- '${cwd.replace(/'/g, `'\\''`)}' || exit 1\n${body}`
}

async function openSftp(client, opts = {}) {
  return withTimeout(
    new Promise((resolve, reject) => {
      client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)))
    }),
    opts.timeoutMs ?? SSH_SFTP_META_TIMEOUT_MS,
    { signal: opts.signal },
  )
}

function applyStatus(rec, status) {
  rec.status = status
  rec.running = status === SSH_STATUS_CONNECTED
  rec.updatedAt = Date.now()
}

function tombstone(rec) {
  if (rec.closing) return
  rec.openingShell?.cancel()
  applyStatus(rec, SSH_STATUS_DISCONNECTED)
  try {
    rec.shellStream?.close()
  } catch {}
  rec.shellStream = null
  rec.sftp = null
  rec.client = null
}

function attachTransport(rec, client, onDrop) {
  const handle = () => {
    if (rec.closing) return
    if (rec.client !== client) return
    onDrop(rec, client)
  }
  client.on('close', handle)
  client.on('end', handle)
  client.on('error', handle)
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    const onAbort = () => {
      clearTimeout(timer)
      const err = new Error('Cancelled')
      err.aborted = true
      reject(err)
    }
    if (!signal) return
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sessionSummary(s) {
  return {
    session_id: s.id,
    host_id: s.hostId,
    projectPathKey: s.projectPathKey,
    status: s.status,
    sftpEnabled: !!s.sftpEnabled,
    title: s.title,
    running: !!s.running,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    endpoint: s.endpoint || '',
    reconnect_attempt: s.reconnectAttempt || 0,
    reconnect_max_attempts: SSH_RECONNECT_MAX_ATTEMPTS,
  }
}

function makeRecord({ id, host, projectPathKey, title, endpoint, client, sftp, now }) {
  const key = normalizeProjectKey(projectPathKey)
  if (!key) throw new Error('projectPathKey required')
  // Each retained chunk carries its push order (seq). Clients cursor by seq,
  // so ring eviction can no longer pin their read position to the buffer tail:
  // after eviction the reader sees baseSeq jump forward and `dropped: true`.
  const outputBuf = []
  let outputBytes = 0
  let outputSeq = 0
  const rec = {
    id,
    hostId: host.id,
    projectPathKey: key,
    status: SSH_STATUS_CONNECTED,
    sftpEnabled: !!sftp,
    title: title || `SSH: ${host.name || host.host}`,
    running: true,
    createdAt: now,
    updatedAt: now,
    endpoint,
    client,
    sftp,
    shellStream: null,
    openingShell: null,
    closing: false,
    reconnectRunner: false,
    reconnectAttempt: 0,
    connectionGeneration: 0,
    outputBuf,
    outputSeq: 0,
    pushOutput(text) {
      for (let start = 0; start < text.length;) {
        let end = Math.min(start + (SHELL_READ_CHUNK_MAX >> 2), text.length)
        if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
        const part = text.slice(start, end)
        outputBuf.push({ text: part, seq: ++outputSeq })
        rec.outputSeq = outputSeq
        outputBytes += Buffer.byteLength(part)
        while (outputBytes > MAX_OUT) outputBytes -= Buffer.byteLength(outputBuf.shift().text)
        start = end
      }
    },
    getOutputText() {
      return outputBuf.map((c) => c.text).join('')
    },
    /**
     * `since` is the last seq the reader has already seen. Returns everything
     * newer, capped at SHELL_READ_CHUNK_MAX bytes per call.
     */
    chunkFrom(since) {
      const last = Number.isFinite(Number(since)) && Number(since) >= 0 ? Math.floor(Number(since)) : 0
      const base = outputBuf.length ? outputBuf[0].seq : outputSeq + 1
      const dropped = outputSeq > 0 && base > last + 1
      const parts = []
      let bytes = 0
      let upto = last
      let chunkTruncated = false
      for (const c of outputBuf) {
        if (c.seq <= last) continue
        const b = Buffer.byteLength(c.text)
        if (parts.length && bytes + b > SHELL_READ_CHUNK_MAX) {
          chunkTruncated = true
          break
        }
        parts.push(c.text)
        bytes += b
        upto = c.seq
        if (bytes > SHELL_READ_CHUNK_MAX) chunkTruncated = true
      }
      return {
        full: parts.join(''),
        chunk: parts.join(''),
        length: bytes,
        since: upto,
        seq: outputSeq,
        baseSeq: base,
        dropped,
        chunkTruncated,
      }
    },
  }
  return rec
}

export function createSessionRegistry({
  connectClient,
  loadSecrets,
  getPrompt,
  getHostById,
  isHostAuthorized,
  getRemoteDir,
}) {
  const sessions = new Map()

  function listSessionsForProject(projectPathKey) {
    const key = normalizeProjectKey(projectPathKey)
    return [...sessions.values()].filter((s) => s.projectPathKey === key).map(sessionSummary)
  }

  function findReusableSession(projectPathKey, hostId, needsSftp) {
    return findReusableLive([...sessions.values()], {
      projectPathKey: normalizeProjectKey(projectPathKey),
      hostId,
      needsSftp,
    })
  }

  async function createLiveSession(params) {
    const { host, projectPathKey, title, sftpEnabled, trustHostKey } = params
    const secrets = loadSecrets()
    const id = randomUUID()
    const now = Date.now()
    const endpoint = `${host.username}@${host.host}:${host.port || 22}`

    if (host.authType === 'keyboardInteractive') {
      throw sshError('bad_request', kbiUnsupportedError())
    }

    let client
    try {
      client = await withTimeout(
        connectClient(host, secrets, {
          trustHostKey: !!trustHostKey,
          projectPathKey,
        }),
        SSH_READY_TIMEOUT_MS,
        { signal: params.signal },
      )
    } catch (e) {
      if (e && e.message === 'SSH_PROMPT') {
        return {
          ok: false,
          sshPrompt: getPrompt?.(e.promptId),
          promptId: e.promptId,
          message: hostKeyPromptMessage(),
        }
      }
      throw e
    }

    let sftp = null
    if (sftpEnabled !== false) {
      try {
        sftp = await openSftp(client)
      } catch {
        sftp = null
      }
    }

    const rec = makeRecord({ id, host, projectPathKey, title, endpoint, client, sftp, now })
    rec.connectionGeneration += 1
    attachTransport(rec, client, onTransportDrop)
    sessions.set(id, rec)
    return { ok: true, session: sessionSummary(rec) }
  }

  function markReconnecting(rec, attempt) {
    rec.openingShell?.cancel()
    rec.reconnectAttempt = attempt
    applyStatus(rec, SSH_STATUS_RECONNECTING)
    rec.sftp = null
    rec.shellStream = null
  }

  async function reconnectOnce(rec, { signal } = {}) {
    if (typeof isHostAuthorized === 'function' && !isHostAuthorized(rec.projectPathKey, rec.hostId)) {
      throw sshError('forbidden', 'SSH session host is not authorized for the current workspace.')
    }
    const host = getHostById?.(rec.hostId)
    if (!host) throw sshError('not_found', 'host not found')
    if (host.authType === 'keyboardInteractive') throw new Error(kbiReconnectError())
    const secrets = loadSecrets()
    try {
      rec.shellStream?.close()
    } catch {}
    rec.shellStream = null
    const oldClient = rec.client
    rec.client = null
    try {
      oldClient?.end()
    } catch {}
    let client
    try {
      client = await withTimeout(
        connectClient(host, secrets, { trustHostKey: false, projectPathKey: rec.projectPathKey }),
        SSH_RECONNECT_ATTEMPT_TIMEOUT_MS,
        { signal },
      )
    } catch (e) {
      if (e && e.message === 'SSH_PROMPT') {
        // Same shape the create path maps for the tab UI; without this the
        // reconnect path loses the promptId in a generic 500.
        const err = sshError('conflict', hostKeyPromptMessage())
        err.isPromptError = true
        err.promptId = e.promptId
        throw err
      }
      throw e
    }
    if (rec.closing) {
      try { client.end() } catch {}
      throw sshError('conflict', 'SSH session is closing')
    }
    let sftp = null
    if (rec.sftpEnabled) {
      try {
        sftp = await openSftp(client)
      } catch {
        sftp = null
      }
    }
    if (rec.closing) {
      try { client.end() } catch {}
      throw sshError('conflict', 'SSH session is closing')
    }
    rec.client = client
    rec.sftp = sftp
    rec.endpoint = `${host.username}@${host.host}:${host.port || 22}`
    rec.connectionGeneration += 1
    rec.reconnectAttempt = 0
    applyStatus(rec, SSH_STATUS_CONNECTED)
    attachTransport(rec, client, onTransportDrop)
    return sessionSummary(rec)
  }

  async function runAutoReconnect(rec) {
    if (rec.closing || rec.reconnectRunner) return
    const host = getHostById?.(rec.hostId)
    if (host && host.authType === 'keyboardInteractive') {
      tombstone(rec)
      return
    }
    rec.reconnectRunner = true
    try {
      for (let attempt = 1; attempt <= SSH_RECONNECT_MAX_ATTEMPTS; attempt++) {
        if (rec.closing) return
        if (typeof isHostAuthorized === 'function' && !isHostAuthorized(rec.projectPathKey, rec.hostId)) {
          // Host was revoked while disconnected: tombstone it, never resurrect.
          tombstone(rec)
          return
        }
        markReconnecting(rec, attempt)
        const delay = SSH_RECONNECT_DELAYS_MS[attempt - 1] || SSH_RECONNECT_DELAYS_MS[SSH_RECONNECT_DELAYS_MS.length - 1]
        try {
          await sleep(delay)
        } catch {
          return
        }
        if (rec.closing) return
        try {
          await reconnectOnce(rec)
          return
        } catch (e) {
          // A host-key/MFA prompt cannot self-resolve by retrying: park the
          // session and wait for the manual reconnect after confirmation.
          if (e && e.isPromptError) {
            tombstone(rec)
            return
          }
        }
      }
      tombstone(rec)
    } finally {
      rec.reconnectRunner = false
    }
  }

  function onTransportDrop(rec) {
    if (rec.closing) return
    const host = getHostById?.(rec.hostId)
    if (host && host.authType === 'keyboardInteractive') {
      tombstone(rec)
      return
    }
    void runAutoReconnect(rec)
  }

  async function reconnectSession(sessionId, { manual = true, signal, projectPathKey } = {}) {
    const rec = sessions.get(String(sessionId || ''))
    if (!rec) throw sshError('not_found', 'session not found')
    const key = normalizeProjectKey(projectPathKey)
    if (!key) throw sshError('bad_request', 'projectPathKey required')
    if (rec.projectPathKey !== key) throw sshError('forbidden', 'session not in this workspace')
    if (rec.closing) throw sshError('conflict', 'SSH session is closing')
    if (isLiveStatus(rec.status, rec.running) && rec.client) return { ok: true, session: sessionSummary(rec) }
    if (rec.reconnectRunner) throw sshError('conflict', 'SSH reconnect already in progress')
    const host = getHostById?.(rec.hostId)
    if (host && host.authType === 'keyboardInteractive') throw sshError('bad_request', kbiReconnectError())
    rec.reconnectRunner = true
    try {
      markReconnecting(rec, 1)
      const session = await reconnectOnce(rec, { signal })
      return { ok: true, session }
    } catch (e) {
      tombstone(rec)
      throw e
    } finally {
      rec.reconnectRunner = false
    }
  }

  function waitForLive(sessionId, timeoutMs) {
    const rec = sessions.get(String(sessionId || ''))
    if (!rec) return Promise.reject(sshError('not_found', 'session not found'))
    if (isLiveStatus(rec.status, rec.running) && rec.client) return Promise.resolve(rec)
    const deadline = Date.now() + (Number(timeoutMs) || SSH_RECONNECT_ATTEMPT_TIMEOUT_MS)
    return new Promise((resolve, reject) => {
      const tick = () => {
        const cur = sessions.get(String(sessionId || ''))
        if (!cur) {
          reject(sshError('not_found', 'session not found'))
          return
        }
        if (isLiveStatus(cur.status, cur.running) && cur.client) {
          resolve(cur)
          return
        }
        if (cur.status === SSH_STATUS_DISCONNECTED || Date.now() >= deadline) {
          reject(sshError('conflict', 'session not running'))
          return
        }
        setTimeout(tick, 100)
      }
      tick()
    })
  }

  function requireLiveSession(sessionId, projectPathKey) {
    const s = sessions.get(String(sessionId || ''))
    if (!s) throw sshError('not_found', 'session not found')
    const key = normalizeProjectKey(projectPathKey)
    if (!key) throw sshError('bad_request', 'projectPathKey required')
    if (s.projectPathKey !== key) throw sshError('forbidden', 'session not in this workspace')
    if (!isLiveStatus(s.status, s.running) || !s.client) throw sshError('conflict', 'session not running')
    // Grant revocation must take effect on established sessions, not only new
    // connections. The session is bound to one workspace; re-check it on every use.
    if (typeof isHostAuthorized === 'function' && !isHostAuthorized(s.projectPathKey, s.hostId)) {
      throw sshError('forbidden', 'SSH session host is not authorized for the current workspace.')
    }
    return s
  }

  function closeSessionsForHost(projectPathKey, hostId) {
    const key = normalizeProjectKey(projectPathKey)
    const closed = []
    for (const s of [...sessions.values()]) {
      if (s.projectPathKey === key && s.hostId === String(hostId) && !s.closing) {
        closeSession(s.id, s.projectPathKey, { force: true })
        closed.push(s.id)
      }
    }
    return { closed: closed.length, sessionIds: closed }
  }

  function closeSession(sessionId, projectPathKey, { force = false } = {}) {
    const s = sessions.get(sessionId)
    if (!s) throw sshError('not_found', 'session not found')
    if (!force) {
      const key = normalizeProjectKey(projectPathKey)
      if (!key) throw sshError('bad_request', 'projectPathKey required')
      if (s.projectPathKey !== key) throw sshError('forbidden', 'session not in this workspace')
    }
    s.closing = true
    s.openingShell?.cancel()
    try {
      if (s.shellStream) s.shellStream.close()
    } catch {}
    try {
      s.client?.end()
    } catch {}
    applyStatus(s, SSH_STATUS_DISCONNECTED)
    sessions.delete(sessionId)
    return { ok: true }
  }

  /**
   * Close every session this registry holds.
   *
   * Sessions belong to the plugin fiber: once it unloads, no route can reach
   * them any more, so the client sockets (and ssh2's keepalive timers) must not
   * outlive it. Going through `closeSession` keeps the per-session teardown in
   * one place — shell stream, client socket, map removal.
   * @returns {{closed: number, sessionIds: string[]}}
   */
  function closeAll() {
    const closed = []
    for (const s of [...sessions.values()]) {
      try {
        closeSession(s.id, s.projectPathKey, { force: true })
        closed.push(s.id)
      } catch {
        /* Already closed by an in-flight reconnect: nothing left to unwind. */
      }
    }
    return { closed: closed.length, sessionIds: closed }
  }

  async function execOnSession(session, command, opts = {}) {
    opts.signal?.throwIfAborted()
    // Check before dialing, not only when the result comes back: the remote
    // side must not see a single byte of work from a revoked host.
    if (typeof isHostAuthorized === 'function' && !isHostAuthorized(session.projectPathKey, session.hostId)) {
      throw sshError('forbidden', 'SSH session host is not authorized for the current workspace.')
    }
    const client = session.client
    if (!isLiveStatus(session.status, session.running) || !client) {
      throw sshError('conflict', 'session not running')
    }
    const timeoutMs = clampTimeoutMs(opts.timeoutMs, SSH_EXEC_DEFAULT_TIMEOUT_MS)
    const maxBytes = clampMaxBytes(opts.maxBytes, MAX_BYTES_EXEC_DEFAULT)
    const saved = getRemoteDir?.(session.projectPathKey, session.hostId)
    const directory = opts.cwd === undefined ? saved : opts.cwd
    const cwd = directory === undefined ? undefined : validateRemoteDir(directory)
    const probe = isDrivePath(cwd) ? new AbortController() : null
    let stream
    const run = shell => new Promise((resolve, reject) => {
        const cmd = inDirectory(cwd, command, shell)
        client.exec(cmd, (err, st) => {
          if (err) {
            reject(err)
            return
          }
          stream = st
          // Aggregate raw bytes and decode once at the end: a multi-byte UTF-8
          // sequence split across data events must not become U+FFFD.
          const outParts = []
          const errParts = []
          let total = 0
          const capture = (parts, data) => {
            const keep = Math.min(data.length, Math.max(0, maxBytes - total))
            if (keep) parts.push(Buffer.from(data.subarray(0, keep)))
            total += data.length
          }
          stream.on('data', d => capture(outParts, d))
          stream.stderr.on('data', d => capture(errParts, d))
          stream.on('close', (code, sig) => {
            const toText = (parts) => {
              let buf = Buffer.concat(parts)
              if (buf.length > maxBytes) buf = buf.subarray(0, maxBytes)
              return buf.toString('utf8')
            }
            const exitKnown = typeof code === 'number'
            resolve({
              stdout: toText(outParts),
              stderr: toText(errParts),
              exitKnown,
              code: exitKnown ? code : null,
              signal: exitKnown ? null : sig || null,
              // ssh2 sends exit-status on normal exit and exit-signal on signal
              // death. Neither arrives when the connection itself was cut.
              connectionDropped: !exitKnown && !sig,
              truncated: total > maxBytes,
              cwd: cwd || null,
            })
          })
          stream.on('error', reject)
        })
      })
    const work = probe ? detectWindowsShell(client, probe.signal).then(shell => {
      probe.signal.throwIfAborted()
      opts.signal?.throwIfAborted()
      if (session.closing || session.client !== client || !isLiveStatus(session.status, session.running)) {
        throw sshError('conflict', 'SSH connection changed during Windows shell detection')
      }
      if (isHostAuthorized && !isHostAuthorized(session.projectPathKey, session.hostId)) {
        throw sshError('forbidden', 'SSH session host is not authorized for the current workspace.')
      }
      if (getRemoteDir?.(session.projectPathKey, session.hostId) !== saved) {
        throw sshError('conflict', 'Remote directory changed during Windows shell detection')
      }
      return run(shell)
    }) : run()
    return withTimeout(
      work,
      timeoutMs,
      {
        signal: opts.signal,
        onTimeout: () => {
          probe?.abort()
          try {
            stream?.close()
          } catch {}
          try {
            stream?.destroy?.()
          } catch {}
        },
      },
    )
  }

  async function ensureShell(session, opts = {}) {
    opts.signal?.throwIfAborted()
    const client = session.client
    const checkLive = () => {
      if (session.closing || !client || session.client !== client || !isLiveStatus(session.status, session.running)) {
        throw sshError('conflict', 'session not running')
      }
      if (isHostAuthorized && !isHostAuthorized(session.projectPathKey, session.hostId)) {
        throw sshError('forbidden', 'SSH session host is not authorized for the current workspace.')
      }
    }
    checkLive()
    if (session.shellStream) return session.shellStream
    const timeoutMs = clampTimeoutMs(opts.timeoutMs, SSH_SHELL_OPEN_TIMEOUT_MS)
    // Polling, resize and keyboard input can all arrive before the first callback.
    if (session.openingShell) return withTimeout(session.openingShell.promise, timeoutMs, { signal: opts.signal })
    const directory = getRemoteDir?.(session.projectPathKey, session.hostId)
    const cwd = directory === undefined ? undefined : validateRemoteDir(directory)
    const probe = isDrivePath(cwd) ? new AbortController() : null
    const marker = cwd === undefined ? '' : `DSH_READY_${randomUUID()}`
    const pty = { term: 'xterm-color' }
    let opened
    let cancelled = false
    let cancel
    const work = new Promise((resolve, reject) => {
      const fail = error => {
        if (cancelled) return
        cancelled = true
        probe?.abort()
        reject(error)
        if (session.shellStream === opened) session.shellStream = null
        try { opened?.close() } catch {}
        try { opened?.destroy?.() } catch {}
      }
      cancel = () => fail(sshError('conflict', 'SSH connection changed while opening the terminal'))
      const onOpen = (err, stream) => {
        if (cancelled) {
          try { stream?.close() } catch {}
          return
        }
        if (err) return fail(err)
        opened = stream
        let ready = false
        let preamble = ''
        function publish() {
          try { checkLive() } catch (error) { return fail(error) }
          ready = true
          session.shellStream = stream
          resolve(stream)
        }
        stream.on('error', fail)
        stream.once('close', () => {
          if (session.shellStream === stream) session.shellStream = null
          if (!ready && !cancelled) {
            cancelled = true
            reject(sshError('conflict', `Could not start the remote terminal in ${cwd}. Check the directory and login shell.`))
          }
        })
        for (const channel of [stream, stream.stderr].filter(Boolean)) {
          const decoder = new StringDecoder('utf8')
          channel.on('data', d => {
            if (cancelled) return
            const text = Buffer.isBuffer(d) ? decoder.write(d) : decoder.end() + String(d)
            if (ready) return session.pushOutput(text)
            if (channel !== stream) return
            preamble += text
            if (preamble.length > MAX_OUT) return fail(sshError('conflict', 'Remote terminal startup output too large'))
            const index = preamble.indexOf(marker)
            if (index === -1) return
            publish()
            if (ready) session.pushOutput(preamble.slice(0, index) + preamble.slice(index + marker.length))
            preamble = ''
          })
          stream.once('close', () => { if (ready) session.pushOutput(decoder.end()) })
        }
        if (!marker) publish()
      }
      // ssh2's callback acknowledges the channel, not cd. Wait for stdout
      // from the same PTY before releasing input. Never inject cd as keystrokes.
      const start = shell => {
        if (cancelled) return
        checkLive()
        if (getRemoteDir?.(session.projectPathKey, session.hostId) !== directory) {
          throw sshError('conflict', 'Remote directory changed during terminal startup')
        }
        client.exec(inDirectory(cwd, null, shell, marker), { pty }, onOpen)
      }
      if (!marker) client.shell(pty, onOpen)
      else if (probe) detectWindowsShell(client, probe.signal).then(start).catch(fail)
      else start()
    })
    const pending = { cancel, promise: withTimeout(work, timeoutMs, { signal: opts.signal, onTimeout: cancel }) }
    session.openingShell = pending
    try {
      return await pending.promise
    } finally {
      if (session.openingShell === pending) session.openingShell = null
    }
  }

  return {
    sessions,
    sessionSummary,
    listSessionsForProject,
    findReusableSession,
    createLiveSession,
    requireLiveSession,
    closeSession,
    closeSessionsForHost,
    closeAll,
    execOnSession,
    ensureShell,
    openSftp,
    reconnectSession,
    waitForLive,
    get(id) {
      return sessions.get(id)
    },
  }
}
