import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve as pathResolve } from 'node:path'

/**
 * Local roots the path guard accepts, most specific first.
 *
 * The workspace the user actually opened (`explicitRoot`) is the real
 * boundary: on hosts whose workspace is a Windows drive path there is no
 * `/workspace` at all, and a fixed root rejects every real local path — which
 * breaks SFTP upload/download and the sidebar file browser. Relative local
 * paths resolve against the first root, so an explicit project root wins over
 * the `DSH_SSH_TUNNEL_WORKSPACE_ROOT` operator override.
 *
 * There is deliberately no implicit fallback root: guessing a root (e.g. the
 * host process cwd plus `/workspace`) silently widens the trust boundary.
 * Callers that cannot name a workspace must fail loudly instead.
 *
 * Read at call time so hosts and tests can set them after module load.
 */
export function workspaceRoots(explicitRoot = '') {
  const raw = []
  if (explicitRoot && String(explicitRoot).trim()) raw.push(String(explicitRoot).trim())
  const env = process.env.DSH_SSH_TUNNEL_WORKSPACE_ROOT
  if (env && String(env).trim()) raw.push(String(env).trim())
  const roots = []
  for (const r of raw) {
    const key = normalizeProjectKey(r)
    if (key && !roots.includes(key)) roots.push(key)
  }
  return roots
}

/** Primary local root: the base for resolving relative local paths. */
export function workspaceRoot(explicitRoot = '') {
  return workspaceRoots(explicitRoot)[0]
}

/** Normalize a workspace path key (absolute, no trailing slash except root). */
export function normalizeProjectKey(raw) {
  if (!raw || typeof raw !== 'string') return ''
  let p = raw.trim()
  if (!p) return ''
  try {
    p = pathResolve(p)
  } catch {
    return ''
  }
  p = normalize(p)
  while (p.length > 1 && (p.endsWith('/') || p.endsWith('\\'))) {
    const next = p.slice(0, -1)
    if (/^[A-Za-z]:$/.test(next)) break
    p = next
  }
  return p
}

/**
 * Comparison form for containment checks: unified separators, and on Windows
 * case-insensitive (Win32 paths are case-insensitive; keys are stored in
 * platform-native form, so string equality alone would misjudge containment).
 */
function comparablePath(p) {
  const s = p.replace(/\\/g, '/')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/**
 * Whether abs is inside one of the allowed roots (lexical, after resolve).
 * Does not follow symlinks — use constrainToWorkspace for FS operations.
 */
export function isPathInsideRoots(absPath, roots) {
  const abs = normalizeProjectKey(absPath)
  if (!abs) return false
  const list = (roots || []).map(normalizeProjectKey).filter(Boolean)
  const cAbs = comparablePath(abs)
  for (const root of list) {
    const cRoot = comparablePath(root)
    if (cAbs === cRoot) return true
    // Roots may end with '/' in comparison form ('/', or a drive root like
    // 'c:/'): strip trailing separators before appending one, so filesystem
    // roots still match their children.
    const base = cRoot.replace(/\/+$/, '')
    const prefix = base === '' ? '/' : base + '/'
    if (cAbs.startsWith(prefix)) return true
  }
  return false
}

function realExisting(abs) {
  let probe = abs
  while (true) {
    try {
      return { path: realpathSync(probe), probe }
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        const parent = dirname(probe)
        if (!parent || parent === probe) return null
        probe = parent
        continue
      }
      throw e
    }
  }
}

/**
 * Resolve a user-supplied local path and reject anything that is not under one
 * of the allowed local roots (`workspaceRoots(root)`, i.e. the project
 * workspace the caller passes plus any operator override) both lexically and
 * after following existing symlinks.
 *
 * `{ forUnlink: true }` allows deleting a symlink whose *lexical* path is
 * under an allowed root without following it (unlink the link, never the
 * target).
 */
export function constrainToWorkspace(inputPath, { forUnlink = false, root = '', roots = workspaceRoots(root) } = {}) {
  if (inputPath == null || String(inputPath).trim() === '') {
    throw new Error('local path required')
  }
  if (!roots.length) {
    throw new Error(
      'no local workspace root configured (open a workspace or set DSH_SSH_TUNNEL_WORKSPACE_ROOT)',
    )
  }
  let abs = String(inputPath)
  if (!isAbsolute(abs)) abs = join(roots[0], abs)
  abs = pathResolve(abs)
  abs = normalize(abs)
  if (!isPathInsideRoots(abs, roots)) {
    throw new Error('local path must be under ' + roots.join(' or '))
  }
  if (forUnlink) {
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) return abs
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) throw e
    }
  }
  const found = realExisting(abs)
  if (found && found.path && !isPathInsideRoots(found.path, roots)) {
    // A link was traversed only if the nearest existing ancestor resolves to a
    // path other than its own lexical form; a missing leaf must not be
    // reported as a symlink escape.
    if (comparablePath(found.path) !== comparablePath(found.probe)) {
      throw new Error('local path escapes ' + roots.join(' or ') + ' via symlink')
    }
    throw new Error('local path must be under ' + roots.join(' or '))
  }
  return abs
}

// A staged download creates siblings of the destination before committing it.
// The operator's transfer roots cannot widen a Session's sandbox policy.
export function checkDownloadTarget(local, project, policy) {
  const target = constrainToWorkspace(local, { root: project })
  if (policy?.mode === 'danger-full-access') return target
  if (policy?.mode !== 'workspace-write' || !isAbsolute(policy.workspaceRoot ?? '')) {
    throw new Error('Local download requires a writable DSH file policy')
  }
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].filter(root => {
    if (!isAbsolute(root)) return false
    try { return lstatSync(root).isDirectory() && comparablePath(realpathSync(root)) === comparablePath(normalizeProjectKey(root)) }
    catch { return false }
  })
  if (!roots.length) throw new Error('No available DSH writable directory for download')
  constrainToWorkspace(dirname(target), { roots })
  return constrainToWorkspace(target, { roots })
}

export { isAbsolute, join, normalize, pathResolve }
