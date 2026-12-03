import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  callRoute,
  fakeContext,
  sleep,
  telegramMock,
  waitFor,
  withTempInbox,
} from './helpers.mjs'
import { git } from './git-helpers.mjs'

const TOKEN = '123456789:AAHfakeTOKENvalue_0123456789abcdef'
const CHAT = '555'
const STATE_PATH = '/api/dsh-inbox/state'
const SETTINGS_PATH = '/api/dsh-inbox/queue/settings'

/** Create one bare remote for the queue and return its path. */
async function makeRemote(root) {
  const remote = join(root, 'remote.git')
  await git(['init', '--bare', '-q', remote], root)
  return remote
}

/** Seed the plugin state file. */
async function seedState(dir, overrides = {}) {
  await writeFile(join(dir, 'state.json'), JSON.stringify({
    version: 4,
    offset: 0,
    enabled: false,
    botUsername: '',
    allowedChatIds: [CHAT],
    currentChatSession: {},
    pendingLists: {},
    commandsMenu: { version: '', at: 0, ok: false },
    deviceId: '',
    queue: { listener: false },
    messages: [],
    ...overrides,
  }), 'utf8')
}

/** One text update. */
function messageUpdate(updateId, text, chatId = CHAT) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1763800000,
      from: { id: Number(chatId), first_name: 'Иван' },
      chat: { id: Number(chatId), type: 'private', first_name: 'Иван' },
      text,
    },
  }
}

/** Branches present in one bare remote. */
async function remoteBranches(remote) {
  const result = await git(['--git-dir', remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], remote)
  return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

test('без dsh-sync: очередь локальная, статус без ошибок, настройки сохраняются в свой файл', async () => {
  await withTempInbox(async dir => {
    const mock = telegramMock()
    await seedState(dir)
    const module = await import('../index.js')
    const ctx = fakeContext({ token: TOKEN })
    module.apply(ctx)
    try {
      const state = await callRoute(ctx, STATE_PATH, {})
      assert.equal(state.queue.configured, false)
      assert.equal(state.queue.mode, 'inline')
      assert.equal(state.queue.source, 'none')
      assert.equal(state.queue.fallback, false)
      assert.equal(state.queue.remote, '')
      assert.equal(state.queue.branch, 'inbox')
      assert.equal(state.queue.settingsError, '')
      assert.equal(state.queue.lastError, '')
      const tool = ctx.toolsList.find(item => item.name === 'telegram_queue_status')
      const text = await tool.execute({})
      assert.match(text, /Общая очередь команд: не настроена/)
      assert.match(text, /dsh-sync для этого не нужен/)
      assert.match(text, /~\/\.dsh\/dsh-inbox\/queue\.json/)
      assert.equal(text.includes('заполните remote в ~/.dsh/dsh-sync.json'), false, 'больше не требует dsh-sync')

      const bad = await callRoute(ctx, SETTINGS_PATH, { remote: 'not a url' })
      assert.equal(bad.ok, false)
      assert.match(bad.message, /Неверный remote/)

      const remote = await makeRemote(dir)
      const saved = await callRoute(ctx, SETTINGS_PATH, { remote, branch: 'inbox-team' })
      assert.equal(saved.ok, true, saved.message)
      assert.equal(saved.queue.configured, true)
      assert.equal(saved.queue.source, 'own')
      assert.equal(saved.queue.branch, 'inbox-team')
      assert.equal(saved.queue.remote, remote)

      const own = JSON.parse(await readFile(join(dir, 'queue.json'), 'utf8'))
      assert.equal(own.remote, remote)
      assert.equal(own.branch, 'inbox-team')
      assert.match(own.updatedAt, /^\d{4}-\d{2}-\d{2}T/)

      const after = await callRoute(ctx, STATE_PATH, {})
      assert.equal(after.queue.configured, true)
      assert.equal(after.queue.branch, 'inbox-team')

      const changedBranch = await callRoute(ctx, SETTINGS_PATH, { remote, branch: 'inbox-other' })
      assert.equal(changedBranch.ok, true, changedBranch.message)
      assert.equal(changedBranch.queue.branch, 'inbox-other')
      const ownAfter = JSON.parse(await readFile(join(dir, 'queue.json'), 'utf8'))
      assert.equal(ownAfter.branch, 'inbox-other')
    } finally {
      await ctx.disposeAll()
      mock.restore()
    }
  })
})

test('fallback dsh-sync: статус «взято из dsh-sync», сохранение пишет свой файл', async () => {
  await withTempInbox(async dir => {
    const mock = telegramMock()
    const remote = await makeRemote(dir)
    const syncFile = process.env.DSH_INBOX_SYNC_CONFIG
    const syncBody = JSON.stringify({ remote, branch: 'main' })
    await writeFile(syncFile, syncBody, 'utf8')
    await seedState(dir)
    const module = await import('../index.js')
    const ctx = fakeContext({ token: TOKEN })
    module.apply(ctx)
    try {
      const state = await callRoute(ctx, STATE_PATH, {})
      assert.equal(state.queue.configured, true)
      assert.equal(state.queue.source, 'dsh-sync')
      assert.equal(state.queue.fallback, true)
      assert.match(state.queue.warning, /dsh-sync/)
      assert.equal(state.queue.remote, remote)

      const saved = await callRoute(ctx, SETTINGS_PATH, { remote, branch: 'inbox' })
      assert.equal(saved.ok, true, saved.message)
      assert.equal(saved.queue.source, 'own')
      assert.equal(saved.queue.fallback, false)
      assert.equal(saved.queue.warning, '')
      // Чужой конфиг не переписан.
      assert.equal(await readFile(syncFile, 'utf8'), syncBody)
      const own = JSON.parse(await readFile(join(dir, 'queue.json'), 'utf8'))
      assert.equal(own.remote, remote)
      assert.equal(own.branch, 'inbox')
    } finally {
      await ctx.disposeAll()
      mock.restore()
    }
  })
})

test('битый queue.json: статус с ошибкой без падения; сохранение исправляет', async () => {
  await withTempInbox(async dir => {
    const mock = telegramMock()
    await writeFile(join(dir, 'queue.json'), '{ не json', 'utf8')
    await seedState(dir)
    const module = await import('../index.js')
    const ctx = fakeContext({ token: TOKEN })
    module.apply(ctx)
    try {
      const state = await callRoute(ctx, STATE_PATH, {})
      assert.equal(state.queue.configured, false)
      assert.equal(state.queue.mode, 'inline')
      assert.match(state.queue.settingsError, /повреждён/)
      assert.match(state.queue.lastError, /повреждён/)
      const tool = ctx.toolsList.find(item => item.name === 'telegram_queue_status')
      const text = await tool.execute({})
      assert.match(text, /повреждён/)
      // Очередь без ошибки выполняет команду локально: падения нет.
      const remote = await makeRemote(dir)
      const saved = await callRoute(ctx, SETTINGS_PATH, { remote })
      assert.equal(saved.ok, true, saved.message)
      assert.equal(saved.queue.configured, true)
      assert.equal(saved.queue.settingsError, '')
      const own = JSON.parse(await readFile(join(dir, 'queue.json'), 'utf8'))
      assert.equal(own.remote, remote)
    } finally {
      await ctx.disposeAll()
      mock.restore()
    }
  })
})

test('свой queue.json: команды уходят в выбранную git-ветку очереди', async () => {
  await withTempInbox(async dir => {
    process.env.DSH_INBOX_QUEUE_CLAIM_WAIT_MS = '20'
    process.env.DSH_INBOX_QUEUE_INTERVAL_MS = '80'
    let calls = 0
    const mock = telegramMock({
      getUpdates: () => {
        calls += 1
        return Response.json({ ok: true, result: calls === 1 ? [messageUpdate(700, '/help')] : [] })
      },
    })
    const remote = await makeRemote(dir)
    await writeFile(join(dir, 'queue.json'), JSON.stringify({
      version: 1,
      remote,
      branch: 'inbox-team',
      updatedAt: new Date().toISOString(),
    }), 'utf8')
    await seedState(dir, { enabled: true, queue: { listener: true } })
    const module = await import('../index.js')
    const ctx = fakeContext({ token: TOKEN })
    module.apply(ctx)
    try {
      const done = await waitFor(async () => {
        try {
          const files = await readdir(join(dir, 'queue', 'inbox', 'done'))
          return files.length === 1
        } catch {
          return false
        }
      }, 10000)
      assert.equal(done, true, 'команда выполнена через очередь')
      const branches = await remoteBranches(remote)
      assert.ok(branches.includes('inbox-team'), `ветки remote: ${branches.join(', ')}`)
      assert.equal(branches.includes('inbox'), false, 'ветка по умолчанию не создавалась')
      const state = await callRoute(ctx, STATE_PATH, {})
      assert.equal(state.queue.branch, 'inbox-team')
      assert.equal(state.queue.configured, true)
    } finally {
      delete process.env.DSH_INBOX_QUEUE_CLAIM_WAIT_MS
      delete process.env.DSH_INBOX_QUEUE_INTERVAL_MS
      await ctx.disposeAll()
      mock.restore()
      await sleep(20)
    }
  })
})
