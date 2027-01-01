/**
 * Adopt the login the Loomy desktop app already has.
 *
 * The desktop client keeps its session in an `electron-store` file called
 * `auth-session.json`, next to its other per-user state. On Windows that state does
 * not live in `%APPDATA%`: Loomy relocates it to
 * `C:\Users\Public\Loomy\<sha256(username)[:12]>\userData\`, so the account
 * directory has to be derived from the current user rather than guessed.
 *
 * That directory sits under `C:\Users\Public`, which is shared by every local account
 * on the machine. Only this user's hashed directory is ever read: see
 * `candidateDirectories` for why enumeration would be wrong. An explicit directory is
 * honoured when the caller names one, because that is the user's own decision.
 *
 * The file is plain JSON (`{ session, userid, phone, updatedAt }`) — it is not
 * encrypted, which is why this import is a convenience and not a security boundary.
 *
 * Nothing here writes to the desktop app's files: the import is read-only, and the
 * copy this plugin keeps lives in its own directory.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

const SESSION_FILE = 'auth-session.json'

/** The hash Loomy derives its per-user config root from. */
function userHash() {
  try {
    return createHash('sha256').update(userInfo().username).digest('hex').slice(0, 12)
  } catch {
    return ''
  }
}

/**
 * Candidate `userData` directories belonging to the current user, most specific first.
 *
 * Deliberately NOT a scan of `C:\Users\Public\Loomy\*`. That root is machine-wide, so
 * every local user's session sits beside ours and "the most recently updated one" is
 * simply "whoever ran Loomy last" — importing it would hand this plugin someone else's
 * account. The hashed directory for the current username is ours by construction; the
 * Electron default under `%APPDATA%` is per-user too.
 *
 * The un-hashed `C:\Users\Public\Loomy\userData` root is left out for the same reason.
 * A user whose client really uses that layout can still point at it explicitly
 * (`/loomy import <directory>`), which is a choice rather than a guess.
 */
function candidateDirectories() {
  const dirs = []
  if (process.platform === 'win32') {
    const hash = userHash()
    if (hash.length > 0) dirs.push(join('C:\\Users\\Public\\Loomy', hash, 'userData'))
    // An older or differently-configured install may still use the Electron default,
    // which is per-user and therefore safe to include.
    const roaming = process.env.APPDATA
    if (typeof roaming === 'string' && roaming.length > 0) dirs.push(join(roaming, 'Loomy'))
  } else if (process.platform === 'darwin') {
    dirs.push(join(homedir(), 'Library', 'Application Support', 'Loomy'))
  } else {
    dirs.push(join(homedir(), '.config', 'loomy'))
  }
  return dirs
}

/**
 * Read one `auth-session.json` and answer a usable record, or `undefined`.
 *
 * A session without a `userid` is useless — the points API keys balances by user, and
 * the model list is scoped per account — so it is treated as absent.
 */
function readSessionFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const session = typeof parsed?.session === 'string' ? parsed.session.trim() : ''
    const userid = typeof parsed?.userid === 'string' ? parsed.userid.trim() : String(parsed?.userid ?? '').trim()
    if (session.length === 0 || userid.length === 0) return undefined
    return {
      session,
      userid,
      phone: typeof parsed?.phone === 'string' ? parsed.phone.trim() : '',
      updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0,
      path
    }
  } catch {
    return undefined
  }
}

/** Accept a `userData` directory or the session file itself. */
function asSessionFile(target) {
  try {
    if (statSync(target).isDirectory()) return join(target, SESSION_FILE)
  } catch {
    // missing path — let the read report it
  }
  return target
}

/**
 * The most recently updated desktop session for this user, or `undefined`.
 *
 * `directory` is only used for an explicit, user-requested import; without it the
 * search stays inside this user's own directories.
 */
export function findDesktopSession(directory) {
  const explicit = typeof directory === 'string' ? directory.trim() : ''
  if (explicit.length > 0) return readSessionFile(asSessionFile(explicit))

  const candidates = []
  for (const dir of candidateDirectories()) {
    const record = readSessionFile(join(dir, SESSION_FILE))
    if (record !== undefined) candidates.push(record)
  }
  if (candidates.length === 0) return undefined
  // "Most recent" rather than "first": the hashed and the `%APPDATA%` layouts can both
  // exist after an app update, and the stale one still parses cleanly.
  candidates.sort((left, right) => right.updatedAt - left.updatedAt)
  return candidates[0]
}

/** Where the desktop client keeps its state, for the panel's "not found" message. */
export function describeSearchPaths() {
  return candidateDirectories()
}
