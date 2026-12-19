// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { UnauthorizedError } from './auth.js'
import { hashPosterKey, type ChannelName, type PosterStatus } from './autopostDoc.js'
import {
  createAutopostHandler,
  createPosterStatusHandler,
  createPosterTextHandler,
  type Deps,
} from './autopostHandlers.js'
import { emptyChannel, PauseNotReadyError, type AutopostStore, type ChannelRow } from './autopostStore.js'

// 保存先を手元のメモリに差し替えて、画面と Mac の投稿役が使う3つの受け口を通す。
// Supabase 側の「読んで→書く」の取り合い（版が違えば書かない）は、本番の SQL でしか確かめられないので、
// ここでは同じ約束をメモリで再現して、ハンドラが約束どおりに使っているかを見る。

function memoryStore(): AutopostStore & {
  rows: Map<string, ChannelRow>
  keys: Map<string, string>
  /** X（くり返し）の専用の連携（user_id → username）。 */
  repeatAccounts: Map<string, { username: string }>
  /** 止める機能の表（SQL 006）があるか。false にすると、本番で表がまだ無いときを再現する。 */
  pauseTable: { ready: boolean }
} {
  const rows = new Map<string, ChannelRow>()
  const keys = new Map<string, string>()
  const repeatAccounts = new Map<string, { username: string }>()
  const pauseTable = { ready: true }
  const id = (userId: string, channel: ChannelName) => `${userId}/${channel}`
  return {
    rows,
    keys,
    repeatAccounts,
    pauseTable,
    async getChannel(userId, channel) {
      const row = rows.get(id(userId, channel)) ?? emptyChannel(channel)
      // 表が無いあいだは、止めている行があっても読めない（常に「止めていない」・pauseReady false）
      return structuredClone(
        pauseTable.ready ? row : { ...row, paused: false, pausedAt: null, pauseReady: false }
      )
    },
    async saveText(userId, channel, next, baseVersion) {
      const current = rows.get(id(userId, channel)) ?? emptyChannel(channel)
      if (current.version !== baseVersion) return null
      const saved: ChannelRow = { ...current, ...next, version: baseVersion + 1, savedAt: '2026-10-07T12:00:00.000Z' }
      rows.set(id(userId, channel), saved)
      return structuredClone(saved)
    },
    async writeStatus(userId, channel, status: PosterStatus) {
      const current = rows.get(id(userId, channel)) ?? emptyChannel(channel)
      rows.set(id(userId, channel), { ...current, status })
    },
    async setPaused(userId, channel, paused) {
      if (!pauseTable.ready) throw new PauseNotReadyError()
      const current = rows.get(id(userId, channel)) ?? emptyChannel(channel)
      const next: ChannelRow = {
        ...current,
        paused,
        // すでに止めているなら、止めた時刻は動かさない
        pausedAt: paused ? (current.paused ? current.pausedAt : '2026-10-07T12:10:00.000Z') : null,
      }
      rows.set(id(userId, channel), next)
      return structuredClone(next)
    },
    async saveSettings(userId, channel, settings) {
      const current = rows.get(id(userId, channel)) ?? emptyChannel(channel)
      rows.set(id(userId, channel), { ...current, settings })
      return structuredClone({ ...current, settings })
    },
    async listChannel(channel) {
      return [...rows.entries()]
        .filter(([key, row]) => key.endsWith(`/${channel}`) && row.messages.length > 0)
        .map(([key, row]) => ({ userId: key.split('/')[0], row: structuredClone(row) }))
    },
    async repeatAccount(userId) {
      return repeatAccounts.get(userId) ?? null
    },
    async userIdForPosterKey(tokenHash) {
      return keys.get(tokenHash) ?? null
    },
  }
}

interface Reply {
  status: number
  body: unknown
}

async function call(
  handler: (req: VercelRequest, res: VercelResponse) => Promise<unknown>,
  init: { method: string; authorization?: string; query?: Record<string, string>; body?: unknown }
): Promise<Reply> {
  const reply: Reply = { status: 200, body: undefined }
  const res = {
    setHeader: () => res,
    status(code: number) {
      reply.status = code
      return res
    },
    json(body: unknown) {
      reply.body = body
      return res
    },
  } as unknown as VercelResponse
  const req = {
    method: init.method,
    headers: { authorization: init.authorization },
    query: init.query ?? {},
    body: init.body,
  } as unknown as VercelRequest
  await handler(req, res)
  return reply
}

const OWNER = 'user-owner'
const OTHER = 'user-other'

function setup() {
  const store = memoryStore()
  store.keys.set(hashPosterKey('mac-key'), OWNER)
  const deps: Deps = {
    store,
    authenticate: async (header) => {
      if (header === 'Bearer owner-token') return OWNER
      if (header === 'Bearer other-token') return OTHER
      throw new UnauthorizedError('ログインが必要です')
    },
  }
  return {
    store,
    screen: createAutopostHandler(deps),
    posterText: createPosterTextHandler(deps),
    posterStatus: createPosterStatusHandler(deps, () => new Date('2026-10-07T12:30:00.000Z')),
  }
}

const AS_OWNER = { authorization: 'Bearer owner-token' }
const AS_MAC = { authorization: 'Bearer mac-key' }

describe('画面向け /api/autopost', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('ログインしていなければ読めない・書けない', async () => {
    expect((await call(t.screen, { method: 'GET' })).status).toBe(401)
    expect((await call(t.screen, { method: 'POST', body: { messages: ['a'], baseVersion: 0 } })).status).toBe(401)
    expect(t.store.rows.size).toBe(0)
  })

  it('まだ何も保存していなくても、全投稿先を空の状態で返す', async () => {
    const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
    expect(r.status).toBe(200)
    const { channels } = r.body as { channels: Record<string, { messages: string[]; version: number; limits: { maxMessages: number } }> }
    expect(Object.keys(channels).sort()).toEqual(['discord', 'xrepeat', 'yay'])
    expect(channels.discord).toMatchObject({ messages: [], version: 0, limits: { maxMessages: 10 } })
    expect(channels.yay.limits.maxMessages).toBe(5) // 時間帯ごとに文を変えるため
  })

  it('保存すると版が進み、差し替えで外れた文が履歴に残る（新しい順）', async () => {
    const save = (messages: string[], baseVersion: number, channel = 'discord') =>
      call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel, messages, baseVersion } })

    const first = await save(['一つ目'], 0)
    expect(first.status).toBe(200)
    expect((first.body as { snapshot: { version: number } }).snapshot.version).toBe(1)

    await save(['二つ目'], 1)
    const third = await save(['三つ目'], 2)
    expect((third.body as { snapshot: { messages: string[]; archive: string[] } }).snapshot).toMatchObject({
      messages: ['三つ目'],
      archive: ['二つ目', '一つ目'],
    })
  })

  it('別の端末で先に保存されていたら上書きせず、最新を添えて409を返す', async () => {
    await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['先に保存'], baseVersion: 0 } })
    const stale = await call(t.screen, {
      method: 'POST',
      ...AS_OWNER,
      body: { channel: 'discord', messages: ['古い画面の内容'], baseVersion: 0 },
    })
    expect(stale.status).toBe(409)
    expect((stale.body as { snapshot: { messages: string[] } }).snapshot.messages).toEqual(['先に保存'])
    expect(t.store.rows.get(`${OWNER}/discord`)?.messages).toEqual(['先に保存'])
  })

  it('空の文・長すぎる文・多すぎる文は保存しない', async () => {
    const save = (messages: unknown, channel = 'discord') =>
      call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel, messages, baseVersion: 0 } })
    expect((await save([])).status).toBe(400)
    expect((await save(['  \n '])).status).toBe(400)
    expect((await save(['あ'.repeat(1001)])).status).toBe(400)
    expect((await save(Array.from({ length: 11 }, (_, i) => `文${i}`))).status).toBe(400)
    expect((await save(Array.from({ length: 6 }, (_, i) => `文${i}`), 'yay')).status).toBe(400) // yay は5つまで
    expect(t.store.rows.size).toBe(0)
  })

  it('見ていた版が分からない・投稿先が違う送信は受けない', async () => {
    const post = (body: unknown) => call(t.screen, { method: 'POST', ...AS_OWNER, body })
    expect((await post({ channel: 'discord', messages: ['a'] })).status).toBe(400)
    expect((await post({ channel: 'discord', messages: ['a'], baseVersion: -1 })).status).toBe(400)
    expect((await post({ channel: 'twitter', messages: ['a'], baseVersion: 0 })).status).toBe(400)
  })

  describe('止める／再開する', () => {
    const pause = (paused: unknown, channel = 'discord', extra: object = {}) =>
      call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel, paused, ...extra } })
    const snapshotOf = (r: Reply) =>
      (r.body as { snapshot: { paused: boolean; pausedAt: string | null; version: number; messages: string[] } }).snapshot

    it('止めると印が付き、再開すると外れる。文の版は動かない', async () => {
      await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['a'], baseVersion: 0 } })

      const stopped = snapshotOf(await pause(true))
      expect(stopped).toMatchObject({ paused: true, pausedAt: '2026-10-07T12:10:00.000Z', version: 1, messages: ['a'] })

      const listed = (await call(t.screen, { method: 'GET', ...AS_OWNER })).body as {
        channels: Record<string, { paused: boolean }>
      }
      expect(listed.channels.discord.paused).toBe(true)

      const resumed = snapshotOf(await pause(false))
      expect(resumed).toMatchObject({ paused: false, pausedAt: null, version: 1 })
    })

    it('止めた投稿先だけが止まる（もう一方は動いたまま）', async () => {
      await pause(true, 'yay')
      const listed = (await call(t.screen, { method: 'GET', ...AS_OWNER })).body as {
        channels: Record<string, { paused: boolean }>
      }
      expect(listed.channels.yay.paused).toBe(true)
      expect(listed.channels.discord.paused).toBe(false)
    })

    it('止めたまま押し直しても、止めた時刻は変わらない', async () => {
      await pause(true)
      const again = snapshotOf(await pause(true))
      expect(again.pausedAt).toBe('2026-10-07T12:10:00.000Z')
    })

    it('文の保存とは混ぜられない・真偽値以外は受けない', async () => {
      expect((await pause('true')).status).toBe(400)
      expect((await pause(1)).status).toBe(400)
      expect((await pause(null)).status).toBe(400)
      expect((await pause(true, 'discord', { messages: ['a'], baseVersion: 0 })).status).toBe(400)
      expect((await pause(true, 'twitter')).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })

    it('ログインしていない人・合鍵では止められない', async () => {
      expect((await call(t.screen, { method: 'POST', body: { channel: 'discord', paused: true } })).status).toBe(401)
      expect((await call(t.screen, { method: 'POST', ...AS_MAC, body: { channel: 'discord', paused: true } })).status).toBe(401)
      expect(t.store.rows.size).toBe(0)
    })

    it('ほかの人が止めた印は見えない', async () => {
      await pause(true)
      const r = await call(t.screen, { method: 'GET', authorization: 'Bearer other-token' })
      const { channels } = r.body as { channels: Record<string, { paused: boolean }> }
      expect(channels.discord.paused).toBe(false)
    })

    it('表（SQL 006）が無いあいだは、止める操作だけが断られ、文の保存と読み込みは通る', async () => {
      t.store.pauseTable.ready = false

      const refused = await pause(true)
      expect(refused.status).toBe(503)
      expect((refused.body as { error: string }).error).toContain('006_autopost_pause.sql')

      const listed = await call(t.screen, { method: 'GET', ...AS_OWNER })
      expect(listed.status).toBe(200)
      const { channels } = listed.body as { channels: Record<string, { paused: boolean; pauseReady: boolean }> }
      expect(channels.discord).toMatchObject({ paused: false, pauseReady: false })

      const saved = await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['a'], baseVersion: 0 } })
      expect(saved.status).toBe(200)
    })
  })

  it('ほかの人の文は見えない', async () => {
    await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['自分の文'], baseVersion: 0 } })
    const r = await call(t.screen, { method: 'GET', authorization: 'Bearer other-token' })
    const { channels } = r.body as { channels: Record<string, { messages: string[] }> }
    expect(channels.discord.messages).toEqual([])
  })
})

describe('Mac の投稿役向け（合鍵）', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('合鍵が無い・違うときは401', async () => {
    expect((await call(t.posterText, { method: 'GET' })).status).toBe(401)
    expect((await call(t.posterText, { method: 'GET', authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await call(t.posterStatus, { method: 'POST', authorization: 'Bearer wrong', body: { lastPost: null, today: 0 } })).status).toBe(401)
    // 画面のログイン用トークンでは、合鍵の受け口に入れない
    expect((await call(t.posterText, { method: 'GET', ...AS_OWNER })).status).toBe(401)
  })

  it('文がまだ無ければ404、保存すれば以前の編集画面と同じ形で返す', async () => {
    expect((await call(t.posterText, { method: 'GET', ...AS_MAC })).status).toBe(404)

    await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['a', 'b'], baseVersion: 0 } })
    await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'yay', messages: ['やっほー'], baseVersion: 0 } })

    // 投稿先を付けない呼び方は、以前どおりディスコード
    const discord = await call(t.posterText, { method: 'GET', ...AS_MAC })
    expect(discord).toEqual({
      status: 200,
      body: { messages: ['a', 'b'], updatedAt: '2026-10-07T12:00:00.000Z', paused: false, pausedAt: null, idle: false },
    })

    const yay = await call(t.posterText, { method: 'GET', ...AS_MAC, query: { ch: 'yay' } })
    expect((yay.body as { messages: string[] }).messages).toEqual(['やっほー'])
  })

  describe('時間帯ごとの文', () => {
    const at = (hour: number) => () => new Date(Date.UTC(2026, 9, 18, (hour - 9 + 24) % 24, 30)) // 日本時間の「時」
    const save = (channel: string, messages: string[], hours: unknown) =>
      call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel, messages, hours, baseVersion: 0 } })

    it('投稿役には、いまの時間に使う文だけを渡す（選び分けはサーバーがやるので、投稿役を入れ替えなくてよい）', async () => {
      await save('discord', ['朝の文', 'いつもの文'], [[6, 7, 8], null])
      const morning = await call(createPosterTextHandler({ store: t.store }, at(7)), { method: 'GET', ...AS_MAC })
      expect(morning.body).toMatchObject({ messages: ['朝の文'], paused: false, idle: false })
      const noon = await call(createPosterTextHandler({ store: t.store }, at(12)), { method: 'GET', ...AS_MAC })
      expect(noon.body).toMatchObject({ messages: ['いつもの文'], paused: false, idle: false })
    })

    it('使える文が無い時間は、投稿役が見合わせるように paused: true（idle 付き）で答える', async () => {
      await save('discord', ['朝の文'], [[6, 7, 8]])
      const night = await call(createPosterTextHandler({ store: t.store }, at(3)), { method: 'GET', ...AS_MAC })
      expect(night.body).toMatchObject({ messages: [], paused: true, idle: true })
    })

    it('画面には時間帯と、いまの選び分けを返す', async () => {
      await save('yay', ['朝の文', 'いつもの文'], [[6, 7, 8], null])
      const r = await call(createAutopostHandler({ store: t.store, authenticate: async () => OWNER }, at(7)), {
        method: 'GET',
        ...AS_OWNER,
      })
      const yay = (r.body as { channels: Record<string, { hours: unknown; schedule: unknown }> }).channels.yay
      expect(yay.hours).toEqual([[6, 7, 8], null])
      expect(yay.schedule).toEqual({ hour: 7, activeIndexes: [0], idle: false, nextHour: null, quiet: false })
    })

    it('投稿しない時間帯は、文が当たっていても投稿役に paused: true（idle 付き）で答え、外れれば文を渡す', async () => {
      await save('discord', ['いつもの文'], [null])
      const quiet = await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', settings: { quietHours: [3, 4, 5, 17, 18, 19] } } })
      expect(quiet.status).toBe(200)
      expect((quiet.body as { snapshot: { settings: unknown } }).snapshot.settings).toEqual({
        intervalMinutes: 60,
        quietHours: [3, 4, 5, 17, 18, 19],
      })
      const text = (hour: number) => call(createPosterTextHandler({ store: t.store }, at(hour)), { method: 'GET', ...AS_MAC })
      expect((await text(4)).body).toMatchObject({ messages: [], paused: true, idle: true })
      expect((await text(18)).body).toMatchObject({ messages: [], paused: true, idle: true })
      expect((await text(6)).body).toMatchObject({ messages: ['いつもの文'], paused: false, idle: false })
      // 画面には、いまが投稿しない時間帯であることと、再開の時刻を返す
      const screen = await call(createAutopostHandler({ store: t.store, authenticate: async () => OWNER }, at(17)), {
        method: 'GET',
        ...AS_OWNER,
      })
      const discord = (screen.body as { channels: Record<string, { schedule: unknown }> }).channels.discord
      expect(discord.schedule).toEqual({ hour: 17, activeIndexes: [], idle: true, nextHour: 20, quiet: true })
    })

    it('投稿しない時間帯は Yay にも効き、空にすれば元どおり投稿する', async () => {
      await save('yay', ['いつもの文'], [null])
      const post = (quietHours: unknown) =>
        call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'yay', settings: { quietHours } } })
      const text = () => call(createPosterTextHandler({ store: t.store }, at(4)), { method: 'GET', ...AS_MAC, query: { ch: 'yay' } })
      await post([3, 4, 5])
      expect((await text()).body).toMatchObject({ messages: [], paused: true, idle: true })
      await post([])
      expect((await text()).body).toMatchObject({ messages: ['いつもの文'], paused: false, idle: false })
    })

    it('投稿しない時間帯の形がおかしい・一日中は保存しない', async () => {
      const post = (quietHours: unknown) =>
        call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', settings: { quietHours } } })
      expect((await post([24])).status).toBe(400)
      expect((await post([1.5])).status).toBe(400)
      expect((await post('3-6')).status).toBe(400)
      expect((await post(Array.from({ length: 24 }, (_, h) => h))).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })

    it('時間帯の形がおかしければ保存しない', async () => {
      expect((await save('discord', ['a'], [[]])).status).toBe(400)
      expect((await save('discord', ['a', 'b'], [null])).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })
  })

  describe('止められているか', () => {
    const stop = (channel = 'discord') =>
      call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel, paused: true } })

    it('止めているあいだは paused: true で返し、再開すれば false に戻る', async () => {
      await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['a'], baseVersion: 0 } })
      expect(((await call(t.posterText, { method: 'GET', ...AS_MAC })).body as { paused: boolean }).paused).toBe(false)

      await stop()
      const stopped = (await call(t.posterText, { method: 'GET', ...AS_MAC })).body as { paused: boolean; messages: string[] }
      expect(stopped).toMatchObject({ paused: true, messages: ['a'] })

      await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', paused: false } })
      expect(((await call(t.posterText, { method: 'GET', ...AS_MAC })).body as { paused: boolean }).paused).toBe(false)
    })

    it('止めたのは、その投稿先だけ', async () => {
      await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['a'], baseVersion: 0 } })
      await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'yay', messages: ['やっほー'], baseVersion: 0 } })
      await stop('yay')
      const discord = (await call(t.posterText, { method: 'GET', ...AS_MAC })).body as { paused: boolean }
      const yay = (await call(t.posterText, { method: 'GET', ...AS_MAC, query: { ch: 'yay' } })).body as { paused: boolean }
      expect(discord.paused).toBe(false)
      expect(yay.paused).toBe(true)
    })

    it('文をまだ保存していなくても、止めていれば404にせず止めていることを伝える', async () => {
      await stop()
      const r = await call(t.posterText, { method: 'GET', ...AS_MAC })
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ messages: [], paused: true })
    })

    it('投稿役の「いま止まっています」の報告を保存し、画面に返す', async () => {
      const report = { lastPost: null, today: 3, paused: true }
      expect((await call(t.posterStatus, { method: 'POST', ...AS_MAC, body: report })).status).toBe(200)
      const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
      const { channels } = r.body as { channels: Record<string, { status: PosterStatus | null }> }
      expect(channels.discord.status).toEqual({ ...report, at: '2026-10-07T12:30:00.000Z' })
    })

    it('止める機能より前の投稿役は paused を送らない（それでも受ける）', async () => {
      expect((await call(t.posterStatus, { method: 'POST', ...AS_MAC, body: { lastPost: null, today: 0 } })).status).toBe(200)
      const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
      const { channels } = r.body as { channels: Record<string, { status: PosterStatus | null }> }
      expect(channels.discord.status).not.toHaveProperty('paused')
    })

    it('paused が真偽値でない報告は受けない（"false" を真と読み違えない）', async () => {
      const post = (paused: unknown) =>
        call(t.posterStatus, { method: 'POST', ...AS_MAC, body: { lastPost: null, today: 0, paused } })
      expect((await post('false')).status).toBe(400)
      expect((await post(0)).status).toBe(400)
      expect((await post(null)).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })
  })

  describe('X のくり返し投稿（xrepeat）', () => {
    it('X（くり返し）だけに、投稿するアカウント（専用の連携の username）を付ける。無ければ null', async () => {
      const read = async () =>
        (await call(t.screen, { method: 'GET', ...AS_OWNER })).body as { channels: Record<string, { account?: unknown }> }
      expect((await read()).channels.xrepeat.account).toBeNull()
      expect((await read()).channels.discord).not.toHaveProperty('account')
      t.store.repeatAccounts.set(OWNER, { username: 'lmpdtdgtd' })
      expect((await read()).channels.xrepeat.account).toEqual({ username: 'lmpdtdgtd' })
    })

    it('画面には xrepeat も並び、間隔は既定の60分', async () => {
      const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
      const { channels } = r.body as { channels: Record<string, { settings: { intervalMinutes: number } }> }
      expect(Object.keys(channels).sort()).toEqual(['discord', 'xrepeat', 'yay'])
      expect(channels.xrepeat.settings).toEqual({ intervalMinutes: 60, quietHours: [] })
    })

    it('画面から間隔を保存できる。範囲の外・xrepeat 以外・文と混ぜた送信は受けない', async () => {
      const post = (body: unknown) => call(t.screen, { method: 'POST', ...AS_OWNER, body })
      const ok = await post({ channel: 'xrepeat', settings: { intervalMinutes: 30 } })
      expect(ok.status).toBe(200)
      expect((ok.body as { snapshot: { settings: unknown } }).snapshot.settings).toEqual({ intervalMinutes: 30, quietHours: [] })
      expect((await post({ channel: 'xrepeat', settings: { intervalMinutes: 5 } })).status).toBe(400)
      expect((await post({ channel: 'xrepeat', settings: { intervalMinutes: 30.5 } })).status).toBe(400)
      expect((await post({ channel: 'discord', settings: { intervalMinutes: 30 } })).status).toBe(400)
      expect((await post({ channel: 'xrepeat', settings: { intervalMinutes: 30 }, messages: ['x'] })).status).toBe(400)
    })

    it('間隔と投稿しない時間帯は、送った方だけが変わる（間隔を変えても、休む時間は消えない）', async () => {
      const post = (settings: unknown) => call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'xrepeat', settings } })
      await post({ quietHours: [3, 4, 5] })
      const r = await post({ intervalMinutes: 120 })
      expect((r.body as { snapshot: { settings: unknown } }).snapshot.settings).toEqual({ intervalMinutes: 120, quietHours: [3, 4, 5] })
      const q = await post({ quietHours: [17, 18, 19] })
      expect((q.body as { snapshot: { settings: unknown } }).snapshot.settings).toEqual({ intervalMinutes: 120, quietHours: [17, 18, 19] })
      expect((await post({})).status).toBe(400)
    })

    it('Mac の合鍵では xrepeat を読めず、状態も書けない（次に消す投稿の番号を書き換えさせない）', async () => {
      expect((await call(t.posterText, { method: 'GET', ...AS_MAC, query: { ch: 'xrepeat' } })).status).toBe(400)
      const report = { lastPost: null, today: 0 }
      expect((await call(t.posterStatus, { method: 'POST', ...AS_MAC, query: { ch: 'xrepeat' }, body: report })).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })
  })

  describe('いま投稿できていない理由（problem）', () => {
    const problem = { message: 'ログインが切れています', since: '2026-10-07T12:00:00.000Z', count: 3, stopped: true }

    it('報告に載った理由を保存して画面に返し、null が来たら消す（投稿できたら Mac が null を送る）', async () => {
      const screenStatus = async () => {
        const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
        return (r.body as { channels: Record<string, { status: PosterStatus | null }> }).channels.yay.status
      }
      const post = (body: unknown) => call(t.posterStatus, { method: 'POST', ...AS_MAC, query: { ch: 'yay' }, body })
      expect((await post({ lastPost: null, today: 0, problem })).status).toBe(200)
      expect((await screenStatus())?.problem).toEqual(problem)
      expect((await post({ lastPost: null, today: 1, problem: null })).status).toBe(200)
      expect((await screenStatus())?.problem).toBeNull()
    })

    it('形のおかしい理由は受けない（読み違えて警告を出したり消したりしない）', async () => {
      const post = (p: unknown) => call(t.posterStatus, { method: 'POST', ...AS_MAC, body: { lastPost: null, today: 0, problem: p } })
      expect((await post('ログイン切れ')).status).toBe(400)
      expect((await post({ ...problem, message: '' })).status).toBe(400)
      expect((await post({ ...problem, message: 'あ'.repeat(301) })).status).toBe(400)
      expect((await post({ ...problem, since: 'きのう' })).status).toBe(400)
      expect((await post({ ...problem, count: 0 })).status).toBe(400)
      expect((await post({ ...problem, stopped: 'true' })).status).toBe(400)
      expect(t.store.rows.size).toBe(0)
    })
  })

  it('状態の報告は文に触らず、画面の状態に反映される', async () => {
    await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'yay', messages: ['やっほー'], baseVersion: 0 } })
    const report = { lastPost: { t: '2026-10-07T12:25:00.000Z', text: 'やっほー' }, today: 12 }
    expect((await call(t.posterStatus, { method: 'POST', ...AS_MAC, query: { ch: 'yay' }, body: report })).status).toBe(200)

    const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
    const { channels } = r.body as { channels: Record<string, { messages: string[]; version: number; status: PosterStatus | null }> }
    expect(channels.yay.messages).toEqual(['やっほー'])
    expect(channels.yay.version).toBe(1)
    expect(channels.yay.status).toEqual({ ...report, at: '2026-10-07T12:30:00.000Z' })
  })

  it('文を保存する前に報告が来ても、その後の保存ができる（版0のまま）', async () => {
    await call(t.posterStatus, { method: 'POST', ...AS_MAC, body: { lastPost: null, today: 0 } })
    const r = await call(t.screen, { method: 'GET', ...AS_OWNER })
    expect((r.body as { channels: { discord: { version: number } } }).channels.discord.version).toBe(0)

    const saved = await call(t.screen, { method: 'POST', ...AS_OWNER, body: { channel: 'discord', messages: ['初めての文'], baseVersion: 0 } })
    expect(saved.status).toBe(200)
  })

  it('形のおかしい報告は受けない', async () => {
    const post = (body: unknown) => call(t.posterStatus, { method: 'POST', ...AS_MAC, body })
    expect((await post({ lastPost: null, today: -1 })).status).toBe(400)
    expect((await post({ lastPost: null, today: 1.5 })).status).toBe(400)
    expect((await post({ lastPost: { t: 1, text: 'x' }, today: 0 })).status).toBe(400)
    expect((await post({ lastPost: { t: 'x', text: 'あ'.repeat(2001) }, today: 0 })).status).toBe(400)
    expect(t.store.rows.size).toBe(0)
  })
})
