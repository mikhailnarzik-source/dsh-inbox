import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  QUEUE_SETTINGS_VERSION,
  SYNC_FALLBACK_WARNING,
  normalizeQueueBranch,
  normalizeQueueRemote,
  queueSettingsFile,
  readQueueSettings,
  readSyncRemote,
  syncSettingsFile,
  writeQueueSettings,
} from '../lib/queue-settings.mjs'
import { withTempInbox } from './helpers.mjs'

/** Read the plugin's own queue.json, or `undefined` when it does not exist. */
async function readOwn() {
  try {
    return JSON.parse(await readFile(queueSettingsFile(), 'utf8'))
  } catch {
    return undefined
  }
}

test('normalizeQueueRemote: принимает http/https/ssh/git/scp/локальный путь', () => {
  for (const value of [
    'https://github.com/user/dsh-sync.git',
    'http://example.com/repo.git',
    'ssh://git@example.com/user/repo.git',
    'git://example.com/user/repo.git',
    'git@example.com:user/repo.git',
    'C:\\repos\\remote.git',
    '/srv/git/remote.git',
  ]) {
    assert.equal(normalizeQueueRemote(value), value.trim(), value)
  }
  assert.equal(normalizeQueueRemote('  https://example.com/repo.git  '), 'https://example.com/repo.git')
})

test('normalizeQueueRemote: отвергает пустые, пробельные и не-git значения', () => {
  for (const value of ['', '   ', 'not a url', 'javascript:alert(1)', 'https://example.com/repo with space.git', 'ftp://example.com/repo', 'https://example.com/repo\nother']) {
    assert.equal(normalizeQueueRemote(value), '', JSON.stringify(value))
  }
  assert.equal(normalizeQueueRemote(undefined), '')
})

test('normalizeQueueBranch: обычные ветки проходят, опасные — нет', () => {
  for (const value of ['inbox', 'queue/inbox', 'feature-1', 'release_0.5']) {
    assert.equal(normalizeQueueBranch(value), value)
  }
  for (const value of ['', 'bad branch', 'a..b', '-start', 'end.', 'end.lock', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'HEAD', 'a//b', '@{1}']) {
    assert.equal(normalizeQueueBranch(value), '', JSON.stringify(value))
  }
})

test('без queue.json и без dsh-sync: очередь локальная, без исключений', async () => {
  await withTempInbox(async () => {
    const settings = await readQueueSettings()
    assert.equal(settings.remote, '')
    assert.equal(settings.branch, 'inbox')
    assert.equal(settings.source, 'none')
    assert.equal(settings.fallback, false)
    assert.equal(settings.warning, '')
    assert.equal(settings.error, '')
    assert.equal(settings.file, queueSettingsFile())
    assert.equal(await readOwn(), undefined)
  })
})

test('свой queue.json: remote и ветка — основной источник', async () => {
  await withTempInbox(async () => {
    const written = await writeQueueSettings({ remote: '  https://example.com/private/queue.git  ', branch: 'inbox-team' })
    assert.equal(written.ok, true)
    assert.equal(written.settings.remote, 'https://example.com/private/queue.git')
    assert.equal(written.settings.branch, 'inbox-team')
    assert.equal(written.settings.source, 'own')
    const record = await readOwn()
    assert.equal(record.version, QUEUE_SETTINGS_VERSION)
    assert.equal(record.remote, 'https://example.com/private/queue.git')
    assert.equal(record.branch, 'inbox-team')
    assert.match(record.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
    const settings = await readQueueSettings()
    assert.equal(settings.remote, record.remote)
    assert.equal(settings.branch, 'inbox-team')
    assert.equal(settings.source, 'own')
    assert.equal(settings.fallback, false)
    assert.equal(settings.updatedAt, record.updatedAt)
  })
})

test('fallback: нет своего файла — remote берётся из dsh-sync, файл не пишется', async () => {
  await withTempInbox(async () => {
    const syncFile = syncSettingsFile()
    const syncBody = JSON.stringify({ remote: 'git@example.com:user/sync.git', branch: 'main' })
    await mkdir(dirname(syncFile), { recursive: true })
    await writeFile(syncFile, syncBody, 'utf8')
    const settings = await readQueueSettings()
    assert.equal(settings.remote, 'git@example.com:user/sync.git')
    assert.equal(settings.source, 'dsh-sync')
    assert.equal(settings.fallback, true)
    assert.equal(settings.warning, SYNC_FALLBACK_WARNING)
    // Никакой записи в чужой конфиг и в свой файл.
    assert.equal(await readFile(syncFile, 'utf8'), syncBody)
    assert.equal(await readOwn(), undefined)
  })
})

test('fallback: пустой queue.json считается пустым, а не сломанным', async () => {
  await withTempInbox(async () => {
    await writeFile(queueSettingsFile(), '  \n', 'utf8')
    await writeFile(syncSettingsFile(), JSON.stringify({ remote: 'https://example.com/sync.git' }), 'utf8')
    const settings = await readQueueSettings()
    assert.equal(settings.error, '')
    assert.equal(settings.source, 'dsh-sync')
    assert.equal(settings.fallback, true)
    assert.equal(settings.remote, 'https://example.com/sync.git')
  })
})

test('fallback: сохранение в свой файл копирует remote и не трогает dsh-sync', async () => {
  await withTempInbox(async () => {
    const syncFile = syncSettingsFile()
    const syncBody = JSON.stringify({ remote: 'https://example.com/sync.git', branch: 'main' })
    await writeFile(syncFile, syncBody, 'utf8')
    const before = await readQueueSettings()
    assert.equal(before.source, 'dsh-sync')
    const saved = await writeQueueSettings({ remote: before.remote, branch: before.branch })
    assert.equal(saved.ok, true)
    const after = await readQueueSettings()
    assert.equal(after.source, 'own')
    assert.equal(after.fallback, false)
    assert.equal(after.warning, '')
    assert.equal(after.remote, 'https://example.com/sync.git')
    assert.equal(await readFile(syncFile, 'utf8'), syncBody)
  })
})

test('битый queue.json: ошибка без падения, fallback не подставляется', async () => {
  await withTempInbox(async () => {
    await writeFile(queueSettingsFile(), '{ это не json', 'utf8')
    await writeFile(syncSettingsFile(), JSON.stringify({ remote: 'https://example.com/sync.git' }), 'utf8')
    const settings = await readQueueSettings()
    assert.equal(settings.remote, '')
    assert.equal(settings.source, 'none')
    assert.equal(settings.fallback, false)
    assert.match(settings.error, /повреждён/)
    // Чужой файл по-прежнему не изменён.
    assert.equal((await readSyncRemote()).remote, 'https://example.com/sync.git')
  })
})

test('неверный remote в queue.json: ошибка без падения', async () => {
  await withTempInbox(async () => {
    await writeFile(queueSettingsFile(), JSON.stringify({ remote: 'просто строка', branch: 'inbox' }), 'utf8')
    const settings = await readQueueSettings()
    assert.equal(settings.remote, '')
    assert.match(settings.error, /неверный remote/)
    assert.equal(settings.fallback, false)
  })
})

test('writeQueueSettings: неверные remote и ветка отклоняются без записи', async () => {
  await withTempInbox(async () => {
    const badRemote = await writeQueueSettings({ remote: 'not a url' })
    assert.equal(badRemote.ok, false)
    assert.match(badRemote.message, /Неверный remote/)
    assert.equal(await readOwn(), undefined)
    const badBranch = await writeQueueSettings({ remote: 'https://example.com/repo.git', branch: 'bad branch' })
    assert.equal(badBranch.ok, false)
    assert.match(badBranch.message, /Неверная ветка/)
    assert.equal(await readOwn(), undefined)
  })
})

test('writeQueueSettings: атомарная запись, tmp-файлов не остаётся', async () => {
  await withTempInbox(async () => {
    for (let index = 0; index < 5; index += 1) {
      const result = await writeQueueSettings({ remote: `https://example.com/repo-${index}.git` })
      assert.equal(result.ok, true)
      const record = await readOwn()
      assert.equal(record.remote, `https://example.com/repo-${index}.git`)
    }
    const files = await readdir(dirname(queueSettingsFile()))
    assert.equal(files.some(name => name.endsWith('.tmp')), false, 'временных файлов нет')
  })
})

test('writeQueueSettings: параллельные записи не оставляют битый файл', async () => {
  await withTempInbox(async () => {
    const results = await Promise.all([
      writeQueueSettings({ remote: 'https://example.com/a.git', branch: 'a' }),
      writeQueueSettings({ remote: 'https://example.com/b.git', branch: 'b' }),
      writeQueueSettings({ remote: 'https://example.com/c.git', branch: 'c' }),
    ])
    assert.equal(results.every(result => result.ok === true), true)
    const record = await readOwn()
    assert.ok(['https://example.com/a.git', 'https://example.com/b.git', 'https://example.com/c.git'].includes(record.remote), record.remote)
    assert.ok(['a', 'b', 'c'].includes(record.branch), record.branch)
    const files = await readdir(dirname(queueSettingsFile()))
    assert.equal(files.some(name => name.endsWith('.tmp')), false, 'временных файлов нет')
  })
})

test('пустой remote в своём файле — явный локальный режим без fallback', async () => {
  await withTempInbox(async () => {
    await writeFile(syncSettingsFile(), JSON.stringify({ remote: 'https://example.com/sync.git' }), 'utf8')
    const saved = await writeQueueSettings({ remote: '', branch: 'inbox' })
    assert.equal(saved.ok, true)
    const settings = await readQueueSettings()
    assert.equal(settings.remote, '')
    assert.equal(settings.source, 'own')
    assert.equal(settings.fallback, false)
  })
})

test('DSH_INBOX_QUEUE_REMOTE/BRANCH переопределяют файл (тесты и ручная настройка)', async () => {
  await withTempInbox(async () => {
    const previousRemote = process.env.DSH_INBOX_QUEUE_REMOTE
    const previousBranch = process.env.DSH_INBOX_QUEUE_BRANCH
    process.env.DSH_INBOX_QUEUE_REMOTE = 'https://example.com/env.git'
    process.env.DSH_INBOX_QUEUE_BRANCH = 'env-branch'
    try {
      const settings = await readQueueSettings()
      assert.equal(settings.remote, 'https://example.com/env.git')
      assert.equal(settings.branch, 'env-branch')
      assert.equal(settings.source, 'env')
      assert.equal(settings.fallback, false)
    } finally {
      if (previousRemote === undefined) delete process.env.DSH_INBOX_QUEUE_REMOTE
      else process.env.DSH_INBOX_QUEUE_REMOTE = previousRemote
      if (previousBranch === undefined) delete process.env.DSH_INBOX_QUEUE_BRANCH
      else process.env.DSH_INBOX_QUEUE_BRANCH = previousBranch
    }
  })
})
