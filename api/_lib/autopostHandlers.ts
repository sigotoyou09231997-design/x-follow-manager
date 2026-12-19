import type { VercelRequest, VercelResponse } from '@vercel/node'
import { requireUserId, UnauthorizedError } from './auth.js'
import {
  CHANNELS,
  DocError,
  MAX_LENGTH,
  applySave,
  cleanSettings,
  hashPosterKey,
  isChannelName,
  isMacChannel,
  readPosterReport,
  scheduleAt,
  type ChannelName,
  type Hours,
} from './autopostDoc.js'
import { PauseNotReadyError, supabaseAutopostStore, type AutopostStore, type ChannelRow } from './autopostStore.js'
import { NOT_READY, RestartNotReadyError, supabaseRestartStore, type RestartStore } from './restartStore.js'

// 掲示板・Yay の自動投稿の受け口。
//   画面（X のアプリ。Supabase のログインが要る）…… api/autopost.ts
//     GET  = 全投稿先の文・履歴・状態（?part=restart なら、再起動の依頼の状態だけ）
//     POST = 文の保存／止める・再開する（{ channel, paused }）／投稿役の再起動を依頼する（{ restart: true }）
//   投稿側（Mac。合鍵が要る）…………………………… api/poster-text.ts / api/poster-status.ts / api/poster-command.ts
//     GET  = 投稿する文（いまの時間に使う文だけ）と、止められているかを読む
//     POST = 「動いている・最後の投稿・いま止まっているか」を報告する
//     poster-command … 画面からの「再起動」の依頼を受け取り、結果を書き戻す（_lib/posterCommandHandler.ts）
//
// 投稿側の2つは、以前の編集画面（ch-post-editor）と同じ URL・同じ返し方にしてある。
// そのため Mac 側は config.json の cloud.url を差し替えるだけでつなぎ替えられる。

export interface Deps {
  store: AutopostStore
  /** 再起動の依頼の預かり場所。無ければ（古いテストなど）再起動は「準備中」として扱う。 */
  restart?: RestartStore
  /** Authorization ヘッダーからユーザーIDを引く。通らなければ UnauthorizedError。 */
  authenticate: (authorization: string | undefined) => Promise<string>
}

export function defaultDeps(): Deps {
  return { store: supabaseAutopostStore(), restart: supabaseRestartStore(), authenticate: requireUserId }
}

function readBody(req: VercelRequest): Record<string, unknown> | null {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body ?? {})
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function snapshot(row: ChannelRow, at: Date, account?: { username: string } | null) {
  return {
    // X（くり返し）が投稿するアカウント（専用の連携）。ほかの投稿先には付けない
    ...(row.channel === 'xrepeat' ? { account: account ?? null } : {}),
    channel: row.channel,
    messages: row.messages,
    hours: row.hours,
    // いま（日本時間の何時か）どの文が使われるか。画面が「いまの文」の印と、休んでいる時間の案内に使う
    schedule: scheduleAt(row.channel, row.hours, at, row.settings.quietHours),
    archive: [...row.archive].reverse(), // 新しいものが先
    version: row.version,
    savedAt: row.savedAt,
    status: row.status,
    paused: row.paused,
    pausedAt: row.pausedAt,
    pauseReady: row.pauseReady,
    settings: row.settings,
    limits: { maxLength: MAX_LENGTH, maxMessages: CHANNELS[row.channel].maxMessages },
  }
}

const PAUSE_SETUP_MESSAGE =
  '止める機能の準備がまだです。Supabase の SQL Editor で supabase/sql/006_autopost_pause.sql を実行すると使えるようになります'

const RESTART_SETUP_MESSAGE =
  '再起動の準備がまだです。Supabase の SQL Editor で supabase/sql/008_autopost_restart.sql を実行すると使えるようになります'

function channelOf(req: VercelRequest, body: Record<string, unknown> | null): ChannelName | null {
  const q = req.query?.ch
  const fromQuery = Array.isArray(q) ? q[0] : q
  // 指定が無ければ discord。以前の投稿側（ディスコード用）はこの形で呼んでくる。
  const name = fromQuery ?? body?.channel ?? 'discord'
  return isChannelName(name) ? name : null
}

/**
 * Mac の投稿役（合鍵）が触れる投稿先だけ。xrepeat はサーバーが投稿していて、その状態（次に消す投稿の番号など）を
 * 合鍵で書き換えられると、別の投稿を消しに行く・二重に投稿するが起きうるので、Mac からは読み書きさせない。
 */
function macChannelOf(req: VercelRequest, body: Record<string, unknown> | null): ChannelName | null {
  const channel = channelOf(req, body)
  return channel && isMacChannel(channel) ? channel : null
}

function failure(res: VercelResponse, error: unknown) {
  if (error instanceof UnauthorizedError) return res.status(401).json({ error: error.message })
  console.error(error)
  return res.status(500).json({ error: 'サーバーでエラーが起きました' })
}

export function createAutopostHandler(deps?: Deps, now: () => Date = () => new Date()) {
  return async function autopost(req: VercelRequest, res: VercelResponse) {
    res.setHeader('cache-control', 'no-store')
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' })
    }
    const { store, authenticate, restart } = deps ?? defaultDeps()

    let userId: string
    try {
      userId = await authenticate(req.headers.authorization)
    } catch (error) {
      return failure(res, error)
    }

    try {
      if (req.method === 'GET') {
        // 再起動の依頼の状態だけ（画面が、依頼したあとの様子を短い間隔で見るため。文などは読まない）
        const part = Array.isArray(req.query?.part) ? req.query.part[0] : req.query?.part
        if (part === 'restart') return res.status(200).json({ restart: (await restart?.get(userId)) ?? NOT_READY })

        const names = Object.keys(CHANNELS) as ChannelName[]
        const [rows, account] = await Promise.all([
          Promise.all(names.map((name) => store.getChannel(userId, name))),
          store.repeatAccount(userId),
        ])
        return res
          .status(200)
          .json({ channels: Object.fromEntries(rows.map((r) => [r.channel, snapshot(r, now(), account)])) })
      }

      const body = readBody(req)
      if (!body) return res.status(400).json({ error: 'リクエストの形式が不正です' })

      if (body.restart !== undefined) {
        // 投稿役の再起動の依頼。どの投稿先の話でもなく、ほかの操作とは混ぜない
        if (body.restart !== true || body.messages !== undefined || body.paused !== undefined) {
          return res.status(400).json({ error: 'リクエストの形式が不正です' })
        }
        try {
          if (!restart) throw new RestartNotReadyError()
          return res.status(200).json({ restart: await restart.request(userId, now()) })
        } catch (error) {
          if (error instanceof RestartNotReadyError) return res.status(503).json({ error: RESTART_SETUP_MESSAGE })
          throw error
        }
      }

      const channel = channelOf(req, body)
      if (!channel) return res.status(400).json({ error: '投稿先が正しくありません' })

      if (body.settings !== undefined) {
        // 設定（X のくり返し投稿の間隔と、どの投稿先にもある「投稿しない時間帯」）。文の保存・止めるとは混ぜない
        if (body.messages !== undefined || body.paused !== undefined) {
          return res.status(400).json({ error: 'リクエストの形式が不正です' })
        }
        try {
          // 送ってきた項目だけを、いまの設定に重ねる（間隔だけを送る画面が、投稿しない時間帯を消さないように）
          const current = await store.getChannel(userId, channel)
          const settings = cleanSettings(body.settings, current.settings, channel)
          const account = channel === 'xrepeat' ? await store.repeatAccount(userId) : undefined
          return res
            .status(200)
            .json({ snapshot: snapshot(await store.saveSettings(userId, channel, settings), now(), account) })
        } catch (error) {
          if (error instanceof DocError) return res.status(400).json({ error: error.message })
          throw error
        }
      }

      if (body.paused !== undefined) {
        // 止める／再開するは、文の保存とは別の操作。1回の送信に文を混ぜない
        // （どちらをしたかったのか分からなくなり、止めたつもりで文だけ変わる、が起きうる）。
        if (typeof body.paused !== 'boolean' || body.messages !== undefined) {
          return res.status(400).json({ error: 'リクエストの形式が不正です' })
        }
        try {
          return res.status(200).json({ snapshot: snapshot(await store.setPaused(userId, channel, body.paused), now()) })
        } catch (error) {
          if (error instanceof PauseNotReadyError) return res.status(503).json({ error: PAUSE_SETUP_MESSAGE })
          throw error
        }
      }

      const baseVersion = body.baseVersion
      if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
        return res.status(400).json({ error: '画面が見ていた版が分かりません。読み直してください' })
      }

      const current = await store.getChannel(userId, channel)
      let next: { messages: string[]; hours: Hours[]; archive: string[] }
      try {
        next = applySave(current, body.messages, CHANNELS[channel].maxMessages, body.hours)
      } catch (error) {
        if (error instanceof DocError) return res.status(400).json({ error: error.message })
        throw error
      }

      const saved = await store.saveText(userId, channel, next, baseVersion)
      if (!saved) {
        // 別の端末で先に保存されていた。書いた内容は画面に残したまま、最新だけ渡す。
        const latest = await store.getChannel(userId, channel)
        return res.status(409).json({
          error: '別の端末で先に更新されています。内容を確かめてから、もう一度保存してください',
          snapshot: snapshot(latest, now()),
        })
      }
      return res.status(200).json({ snapshot: snapshot(saved, now()) })
    } catch (error) {
      return failure(res, error)
    }
  }
}

/** 合鍵から持ち主を引く。合鍵が無い・合わないときは null。 */
export async function posterUserId(store: AutopostStore, authorization: string | undefined): Promise<string | null> {
  const key = authorization?.replace(/^Bearer\s+/i, '').trim()
  if (!key) return null
  return store.userIdForPosterKey(hashPosterKey(key))
}

export function createPosterTextHandler(deps?: Pick<Deps, 'store'>, now: () => Date = () => new Date()) {
  return async function posterText(req: VercelRequest, res: VercelResponse) {
    res.setHeader('cache-control', 'no-store')
    if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' })
    try {
      const store = (deps ?? defaultDeps()).store
      const userId = await posterUserId(store, req.headers.authorization)
      if (!userId) return res.status(401).json({ error: 'unauthorized' })
      const channel = macChannelOf(req, null)
      if (!channel) return res.status(400).json({ error: '投稿先が正しくありません' })

      const row = await store.getChannel(userId, channel)
      // 止めているあいだは、文が無くても答える（投稿役が知りたいのは「止められているか」のほう）。
      if (row.messages.length === 0 && !row.paused) return res.status(404).json({ error: '文がまだ保存されていません' })
      // 時間帯ごとの文の選び分けは、ここ（サーバー）でやる。投稿役は「渡された文を順に使う」だけでよく、
      // 投稿役を入れ替えなくても時間帯が効く。
      const { activeIndexes, idle } = scheduleAt(channel, row.hours, now(), row.settings.quietHours)
      // 使える文が無い時間は、投稿役が見合わせるように「止められている」と答える。文を空で返しても、
      // 投稿役は読めない文として手元に控えた古い文で続けてしまう。画面の止めるとは区別できるよう idle も付ける。
      // paused は、止める機能より前の投稿役は読まない。そういう投稿役は止まらないので、
      // 画面は投稿役の報告（status.paused）が返るまで「停止中」と言い切らない。
      return res.status(200).json({
        messages: activeIndexes.map((i) => row.messages[i]),
        updatedAt: row.savedAt,
        paused: row.paused || idle,
        pausedAt: row.pausedAt,
        idle,
      })
    } catch (error) {
      return failure(res, error)
    }
  }
}

export function createPosterStatusHandler(deps?: Pick<Deps, 'store'>, now: () => Date = () => new Date()) {
  return async function posterStatus(req: VercelRequest, res: VercelResponse) {
    res.setHeader('cache-control', 'no-store')
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' })
    try {
      const store = (deps ?? defaultDeps()).store
      const userId = await posterUserId(store, req.headers.authorization)
      if (!userId) return res.status(401).json({ error: 'unauthorized' })
      const body = readBody(req)
      const channel = macChannelOf(req, body)
      if (!body || !channel) return res.status(400).json({ error: '形が違います' })

      let report: ReturnType<typeof readPosterReport>
      try {
        report = readPosterReport(body)
      } catch (error) {
        if (error instanceof DocError) return res.status(400).json({ error: error.message })
        throw error
      }
      await store.writeStatus(userId, channel, { ...report, at: now().toISOString() })
      return res.status(200).json({ ok: true })
    } catch (error) {
      return failure(res, error)
    }
  }
}
