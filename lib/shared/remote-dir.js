import { sshError } from './session-policy.js'

// The remote OS is independent of the client. A bare drive or D:folder is not absolute.
export function isDrivePath(value) {
  return typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value)
}

export function validateRemoteDir(value) {
  if (typeof value !== 'string' || (!value.startsWith('/') && !isDrivePath(value)) || /[\x00-\x1f\x7f]/u.test(value)) {
    throw sshError('bad_request', 'Expected an absolute POSIX or Windows drive directory without control characters')
  }
  return isDrivePath(value) ? value.replaceAll('\\', '/') : value
}

// Preserve literal POSIX backslashes, spaces and server-side symlink/.. resolution.
export function remotePathFrom(base, value, label = 'path') {
  if (typeof value !== 'string' || !value.trim()) throw sshError('bad_request', `${label} required`)
  if (isDrivePath(value)) return value.replaceAll('\\', '/')
  if (!base || value.startsWith('/')) return value
  if (value === '.') return base
  if (isDrivePath(base)) value = value.replaceAll('\\', '/')
  return base.endsWith('/') ? base + value : `${base}/${value}`
}
