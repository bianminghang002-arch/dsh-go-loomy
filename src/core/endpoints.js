/**
 * Every remote this plugin talks to, and the fixed client identity Loomy expects.
 *
 * Loomy is a desktop app (iFlytek "Loomy") whose model traffic is metered by the
 * account's points balance. There is no public API key: an account logs in through
 * iFlytek's CAccount service, receives a `session` string, and every later call
 * carries that string — either as a `token` header (points/business API) or as both
 * `Authorization: Bearer` and `token` (model gateway).
 *
 * Four hosts, and they are genuinely different services:
 *
 *   account   https://account.xfinfr.com      CAccount login (HMAC-SHA1 signed)
 *   api       https://loomyad.xunfei.cn       points, models, onboarding, pet-work
 *   gateway   https://loomyad.xunfei.cn/api/v1   OpenAI-compatible chat/completions
 *   web       https://loomy.xunfei.cn         site pages (share, docs)
 *
 * The CAccount credentials below are the desktop client's own, shipped inside
 * `resources/.env.prod` (encrypted with a passphrase that ships beside it). They
 * identify the *client application*, not a user: a login still requires the user's
 * own phone and an SMS code. They are accepted here because the alternative is
 * "the plugin only works if you reverse-engineer your own copy of Loomy", and
 * because they are inert without a user's credentials.
 *
 * All three can be overridden from the environment, which is what a build against
 * a staging deployment needs.
 */

const env = (key, fallback) => {
  const value = process.env[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

export const ACCOUNT_BASE_URL = env('LOOMY_ACCOUNT_BASE_URL', 'https://account.xfinfr.com')
export const API_BASE_URL = env('LOOMY_API_BASE_URL', 'https://loomyad.xunfei.cn')
export const WEB_BASE_URL = env('LOOMY_WEB_BASE_URL', 'https://loomy.xunfei.cn')

/** The model gateway root; chat lives at `${GATEWAY_BASE_URL}/chat/completions`. */
export const GATEWAY_BASE_URL = env('LOOMY_GATEWAY_BASE_URL', `${API_BASE_URL}/api/v1`)

/** CAccount signing identity (the desktop client's application credentials). */
export const ACCOUNT_ACCESS_KEY_ID = env('LOOMY_ACCOUNT_ACCESS_KEY_ID', '2thryby66wxi53sk')
export const ACCOUNT_ACCESS_KEY_SECRET = env('LOOMY_ACCOUNT_ACCESS_KEY_SECRET', 'zsak6eadrbawz683wf5r3m2snrwj868r')
export const ACCOUNT_APP_ID = env('LOOMY_ACCOUNT_APP_ID', 'GM3LOOMY')

/**
 * The `base` block every CAccount request carries. `modelid`/`devid` are the
 * desktop client's placeholders; the server uses them for channel attribution, not
 * for authentication, so the literal values are what matters rather than realism.
 */
export const ACCOUNT_CLIENT_UA = 'Loomy|Desktop|Electron|macOS'

/** `loomy-version` header. The gateway logs it; no observed behaviour depends on it. */
export const CLIENT_VERSION = env('LOOMY_CLIENT_VERSION', '0.9.39')

/**
 * The request-purpose protocol value the official client sends for a chat turn.
 * The gateway uses it to attribute points consumption; an unknown value is dropped
 * rather than rejected, so a caller that cannot classify a request sends nothing.
 */
export const PURPOSE_CHAT_MESSAGE = 'chat.message'

/**
 * A Loomy desktop login session, as parked by that app on this machine.
 *
 * Reading it is how a user can adopt an existing Loomy login instead of going
 * through SMS again. The path is the Windows layout the desktop client uses
 * (`C:\Users\Public\Loomy\<user-hash>\userData\auth-session.json`); on other
 * platforms the same file lives under the app's userData directory, so the
 * resolver walks the documented candidates and gives up quietly.
 */
export const LOOMY_DESKTOP_SESSION_PATTERNS = {
  win32: [
    'C:\\Users\\Public\\Loomy',
    'C:\\Users\\Public\\Loomy\\userData'
  ],
  darwin: ['~/Library/Application Support/Loomy'],
  linux: ['~/.config/loomy']
}
