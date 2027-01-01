/**
 * Where this plugin keeps everything it owns.
 *
 * One directory, `$DSH_HOME/dsh-loomy/`: the account list, the login session for
 * each account, the model catalog cache and the daily-credit ledger. Keeping them
 * together means "reset the plugin" is one folder to delete.
 *
 * Credentials are written here rather than through the harness credentials service
 * for the same reason the WorkBuddy plugin does it: that service keeps one document
 * for every plugin, and these tokens have no business sharing a file or a ref
 * namespace with anything else.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** `$DSH_HOME`, falling back to `~/.dsh` the same way the harness does. */
function dshHome() {
  return typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/** The plugin's own directory, created owner-only on demand. */
export function ensurePluginDir() {
  const dir = join(dshHome(), 'dsh-loomy')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Absolute path of a file inside the plugin directory. */
export function pluginFile(name) {
  return join(ensurePluginDir(), name)
}

/**
 * Read a JSON file from the plugin directory, or `undefined` when it is missing or
 * unreadable. A corrupt file reads as absent: a broken cache must never break a start.
 */
export function readJson(name) {
  try {
    return JSON.parse(readFileSync(pluginFile(name), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Write a JSON file atomically: staged inside the directory (a temp file on another
 * volume makes `rename` fail with EXDEV), then renamed over the target.
 */
export function writeJson(name, value, options = {}) {
  const target = pluginFile(name)
  const staging = join(ensurePluginDir(), `.${name}.${process.pid}.tmp`)
  writeFileSync(staging, JSON.stringify(value, null, options.pretty === true ? 2 : 0), { mode: 0o600 })
  renameSync(staging, target)
  if (options.mode !== undefined) chmodSync(target, options.mode)
  return target
}

/** Delete a file from the plugin directory; a missing one is not an error. */
export function removeJson(name) {
  try {
    const target = pluginFile(name)
    readFileSync(target)
    renameSync(target, join(ensurePluginDir(), `.${name}.deleted.${Date.now()}.tmp`))
  } catch {
    // absent is the desired state
  }
}
