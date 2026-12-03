/**
 * Settings of the shared command queue.
 *
 * `dsh-inbox` keeps its own document in `~/.dsh/dsh-inbox/queue.json`:
 * `{ version, remote, branch, updatedAt }`. The git queue reads it directly, so
 * the plugin no longer depends on `dsh-sync`: the queue works with any private
 * git remote the owner names here.
 *
 * A remote found in `~/.dsh/dsh-sync.json` is used only as a read-only fallback
 * for installations that never configured the queue in the plugin. That foreign
 * file is never written: the page and the `telegram_queue_setup` tool let the
 * owner copy the fallback into the plugin's own file with one save.
 *
 * Everything here tolerates a missing, empty or broken own file: the queue then
 * stays local (inline mode) and the status carries an error instead of throwing.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { inboxDir } from './paths.mjs'
import { QUEUE_BRANCH } from './queue.mjs'

/** Version of the queue settings document. */
export const QUEUE_SETTINGS_VERSION = 1

/** Fallback branch when neither the file nor the environment names one. */
export const DEFAULT_QUEUE_BRANCH = QUEUE_BRANCH

/** Warning shown while the remote comes from the foreign dsh-sync file. */
export const SYNC_FALLBACK_WARNING = 'remote взят из ~/.dsh/dsh-sync.json. Сохраните его в настройках очереди, чтобы dsh-inbox не зависел от dsh-sync.'

/** Path of the plugin's own queue settings; `DSH_INBOX_QUEUE_CONFIG` overrides it. */
export function queueSettingsFile() {
  const override = process.env.DSH_INBOX_QUEUE_CONFIG
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return join(inboxDir(), 'queue.json')
}

/** Path of the foreign dsh-sync settings, read for compatibility only. */
export function syncSettingsFile() {
  const override = process.env.DSH_INBOX_SYNC_CONFIG
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return join(homedir(), '.dsh', 'dsh-sync.json')
}

/**
 * Validate and normalise a git remote.
 *
 * Accepted forms: `https://`, `http://`, `ssh://`, `git://` and `file://` URLs,
 * an scp-like `git@host:path`, and an absolute local path (a bare repository in
 * tests or on one machine). Everything with whitespace or control characters is
 * rejected; an empty value means "no shared queue".
 *
 * @param value - raw remote text.
 * @returns the trimmed remote, or '' when it is not acceptable.
 */
export function normalizeQueueRemote(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  if (text.length > 2048) return ''
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return ''
  if (/^(?:https?|ssh|git|file):\/\/.+$/i.test(text)) return text
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/.test(text)) return text
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/).+$/.test(text)) return text
  return ''
}

/**
 * Validate and normalise a queue branch name.
 *
 * @param value - raw branch text.
 * @returns the trimmed branch, or '' when it is not a valid git branch name.
 */
export function normalizeQueueBranch(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text.length > 120) return ''
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(text)) return ''
  if (text.startsWith('/') || text.startsWith('-') || text.endsWith('/') || text.endsWith('.')) return ''
  if (text.includes('..') || text.includes('//') || text.includes('@{') || text === '@') return ''
  if (text === 'HEAD' || text.endsWith('.lock')) return ''
  return text
}

/** Read one file without throwing; `missing` separates "no file" from "broken". */
async function readText(file) {
  try {
    return { ok: true, text: await readFile(file, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, missing: true, text: '' }
    return { ok: false, missing: false, text: '', message: String(error?.message ?? error) }
  }
}

/** A settings object with the neutral defaults. */
function emptySettings(file) {
  return {
    version: QUEUE_SETTINGS_VERSION,
    remote: '',
    branch: QUEUE_BRANCH,
    updatedAt: '',
    source: 'none',
    fallback: false,
    warning: '',
    error: '',
    file,
  }
}

/**
 * Read the plugin's own file.
 *
 * Classifies the file as `missing`, `empty` (a zero-byte/whitespace file — the
 * fallback may be used), `explicit` (valid JSON; even without a remote it is a
 * deliberate local mode) or `broken` (invalid JSON, wrong shape or an invalid
 * remote; the fallback is NOT used, the error is reported).
 *
 * @param file - own settings path.
 * @param settings - result object to fill in place.
 * @returns `{ missing, hasRemote, broken, branch }`.
 */
async function readOwnSettings(file, settings) {
  const read = await readText(file)
  if (!read.ok) {
    if (read.missing) return { missing: true, hasRemote: false, broken: false, branch: QUEUE_BRANCH }
    settings.error = `не удалось прочитать ${file}: ${read.message}`
    return { missing: false, hasRemote: false, broken: true, branch: QUEUE_BRANCH }
  }
  if (read.text.trim() === '') {
    return { missing: false, empty: true, hasRemote: false, broken: false, branch: QUEUE_BRANCH }
  }
  let parsed
  try {
    parsed = JSON.parse(read.text)
  } catch {
    settings.error = `файл ${file} повреждён: это не JSON — настройки очереди не прочитаны.`
    return { missing: false, hasRemote: false, broken: true, branch: QUEUE_BRANCH }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    settings.error = `файл ${file} повреждён: ожидался объект с полями remote и branch.`
    return { missing: false, hasRemote: false, broken: true, branch: QUEUE_BRANCH }
  }
  if (Number.isFinite(parsed.version)) settings.version = parsed.version
  if (typeof parsed.updatedAt === 'string') settings.updatedAt = parsed.updatedAt
  const rawRemote = typeof parsed.remote === 'string' ? parsed.remote.trim() : ''
  const rawBranch = typeof parsed.branch === 'string' ? parsed.branch.trim() : ''
  const branch = rawBranch === '' ? QUEUE_BRANCH : normalizeQueueBranch(rawBranch)
  if (rawBranch !== '' && branch === '') {
    settings.error = `файл ${file}: неверная ветка «${rawBranch}» — используется ${QUEUE_BRANCH}.`
    settings.branch = QUEUE_BRANCH
  } else {
    settings.branch = branch
  }
  if (rawRemote === '') {
    settings.source = 'own'
    return { missing: false, hasRemote: false, broken: false, branch: settings.branch }
  }
  const remote = normalizeQueueRemote(rawRemote)
  if (remote === '') {
    settings.error = `файл ${file}: неверный remote «${rawRemote}» — нужен https://, ssh://, git://, git@host:path или локальный путь.`
    return { missing: false, hasRemote: false, broken: true, branch: settings.branch }
  }
  settings.remote = remote
  settings.source = 'own'
  return { missing: false, hasRemote: true, broken: false, branch: settings.branch }
}

/**
 * Read the remote of the foreign dsh-sync file. Never writes it.
 *
 * @returns `{ remote, file }`; `remote` is '' when the file is absent, broken or
 *   has no acceptable remote.
 */
export async function readSyncRemote() {
  const file = syncSettingsFile()
  const read = await readText(file)
  if (!read.ok || read.text.trim() === '') return { remote: '', file }
  try {
    const parsed = JSON.parse(read.text)
    const remote = normalizeQueueRemote(parsed?.remote)
    return { remote, file }
  } catch {
    return { remote: '', file }
  }
}

/** Apply `DSH_INBOX_QUEUE_REMOTE`/`DSH_INBOX_QUEUE_BRANCH` overrides (tests, manual setup). */
function applyEnvironment(settings) {
  const rawRemote = typeof process.env.DSH_INBOX_QUEUE_REMOTE === 'string'
    ? process.env.DSH_INBOX_QUEUE_REMOTE.trim()
    : ''
  if (rawRemote !== '') {
    const remote = normalizeQueueRemote(rawRemote)
    if (remote !== '') {
      settings.remote = remote
      settings.source = 'env'
      settings.fallback = false
      settings.warning = ''
      settings.error = ''
    }
  }
  const rawBranch = typeof process.env.DSH_INBOX_QUEUE_BRANCH === 'string'
    ? process.env.DSH_INBOX_QUEUE_BRANCH.trim()
    : ''
  if (rawBranch !== '') {
    const branch = normalizeQueueBranch(rawBranch)
    if (branch !== '') settings.branch = branch
  }
  return settings
}

/**
 * Read the effective queue settings: own file first, the foreign dsh-sync file
 * as a read-only fallback, then environment overrides for tests and manual
 * setups. Never throws.
 *
 * @returns `{ version, remote, branch, updatedAt, source, fallback, warning,
 *   error, file }`. `source` is `own`, `dsh-sync`, `env` or `none`.
 */
export async function readQueueSettings() {
  const file = queueSettingsFile()
  const settings = emptySettings(file)
  const own = await readOwnSettings(file, settings)
  if (own.hasRemote) return applyEnvironment(settings)
  if (own.broken) return applyEnvironment(settings)
  if (!own.missing && !own.empty) {
    // A valid own file without a remote is an explicit "local queue" mode.
    settings.source = settings.source === 'own' ? 'own' : 'none'
    return applyEnvironment(settings)
  }
  // No own file (or an empty one): installations upgraded from the dsh-sync era
  // get their remote from the foreign file, with a visible warning and no write.
  const sync = await readSyncRemote()
  if (sync.remote !== '') {
    settings.remote = sync.remote
    settings.branch = own.branch
    settings.source = 'dsh-sync'
    settings.fallback = true
    settings.warning = SYNC_FALLBACK_WARNING
  }
  return applyEnvironment(settings)
}

/** Serialises writes of this process: two saves must not race on the same rename. */
let writeChain = Promise.resolve()

/** Queue one write behind the previous one. */
function serialWrite(work) {
  const run = writeChain.then(work, work)
  writeChain = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Save the queue settings into the plugin's own file with an atomic write
 * (`tmp` + `rename`), so a crash never leaves a half-written document.
 * Writes are serialised inside the process; the foreign dsh-sync file is never
 * touched.
 *
 * @param input - `{ remote?, branch? }`; an empty remote disables the shared
 *   queue and keeps the plugin working locally.
 * @returns `{ ok, message, settings? }`.
 */
export async function writeQueueSettings(input = {}) {
  return serialWrite(() => writeQueueSettingsNow(input))
}

/** The body of one serialised save. */
async function writeQueueSettingsNow(input = {}) {
  const rawRemote = typeof input?.remote === 'string' ? input.remote : ''
  const remote = normalizeQueueRemote(rawRemote)
  if (rawRemote.trim() !== '' && remote === '') {
    return {
      ok: false,
      message: 'Неверный remote: укажите https://, ssh://, git://, git@host:path или локальный путь без пробелов.',
    }
  }
  const rawBranch = typeof input?.branch === 'string' ? input.branch : ''
  const branch = rawBranch.trim() === '' ? QUEUE_BRANCH : normalizeQueueBranch(rawBranch)
  if (rawBranch.trim() !== '' && branch === '') {
    return { ok: false, message: 'Неверная ветка очереди: используйте имя без пробелов, «..» и спецсимволов, например inbox.' }
  }
  const record = {
    version: QUEUE_SETTINGS_VERSION,
    remote,
    branch,
    updatedAt: new Date().toISOString(),
  }
  const file = queueSettingsFile()
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    return { ok: false, message: `не удалось сохранить настройки очереди: ${error?.message ?? error}` }
  }
  return {
    ok: true,
    message: remote === ''
      ? 'Настройки очереди сохранены. Очередь локальная: команды выполняются на этом устройстве.'
      : 'Настройки очереди сохранены.',
    settings: {
      ...record,
      source: 'own',
      fallback: false,
      warning: '',
      error: '',
      file,
    },
  }
}
