import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseAdmin } from './supabaseAdmin.js'
import { DEFAULT_SETTINGS, readSettings, type ChannelName, type ChannelSettings, type Hours, type PosterStatus } from './autopostDoc.js'

/** 投稿先1つぶん。まだ何も保存していない投稿先は version 0・文なしで返す。 */
export interface ChannelRow {
  channel: ChannelName
  messages: string[]
  /** messages と同じ並びで、それぞれの文を投稿してよい時間帯。null は終日。 */
  hours: Hours[]
  archive: string[]
  version: number
  savedAt: string | null
  status: PosterStatus | null
  /** 画面で「止める」にしているか。止める機能の表（SQL 006）が無いあいだは常に false。 */
  paused: boolean
  /** 止めた時刻。止めていなければ null。 */
  pausedAt: string | null
  /** 止める機能の表があるか。無ければ画面は、止めるボタンの代わりに SQL 006 を案内する。 */
  pauseReady: boolean
  /** 投稿先ごとの設定（いまは xrepeat の間隔だけ）。保存していなければ既定値。 */
  settings: ChannelSettings
}

export function emptyChannel(channel: ChannelName): ChannelRow {
  return {
    channel,
    messages: [],
    hours: [],
    archive: [],
    version: 0,
    savedAt: null,
    status: null,
    paused: false,
    pausedAt: null,
    pauseReady: true,
    // 投稿しない時間帯の配列を、ほかの行と取り違えて共有しないよう、毎回作り直す
    settings: { ...DEFAULT_SETTINGS, quietHours: [] },
  }
}

/** 止める機能の表（SQL 006）がまだ無い。文の保存や投稿には影響しない。 */
export class PauseNotReadyError extends Error {
  constructor() {
    super('止める機能の表（autopost_pause）がまだありません')
  }
}

/**
 * 保存先。ハンドラはこの形だけを知っていて、本番は Supabase、テストでは手元のメモリに差し替える。
 */
export interface AutopostStore {
  getChannel(userId: string, channel: ChannelName): Promise<ChannelRow>
  /**
   * 文を保存する。baseVersion は「この画面が見ていた版」。別の端末で先に保存されて
   * 版が進んでいたら、上書きせず null を返す。
   */
  saveText(
    userId: string,
    channel: ChannelName,
    next: { messages: string[]; hours: Hours[]; archive: string[] },
    baseVersion: number
  ): Promise<ChannelRow | null>
  writeStatus(userId: string, channel: ChannelName, status: PosterStatus): Promise<void>
  /**
   * 止める／再開する。文の版（version）は動かさない（止めても、書きかけの文の取り合いには関係しないため）。
   * 表が無ければ PauseNotReadyError。
   */
  setPaused(userId: string, channel: ChannelName, paused: boolean): Promise<ChannelRow>
  /** 設定を保存する（文の版は動かさない。間隔を変えても、書きかけの文の取り合いには関係しないため）。 */
  saveSettings(userId: string, channel: ChannelName, settings: ChannelSettings): Promise<ChannelRow>
  /** その投稿先の行を、全員ぶん読む（X のくり返し投稿を、毎分の実行が回すため）。文が無い人は除く。 */
  listChannel(channel: ChannelName): Promise<{ userId: string; row: ChannelRow }[]>
  /**
   * X（くり返し）が投稿する X アカウント（専用の連携。x_repeat_accounts）。画面に出す username だけ。
   * 連携していない・表（SQL 012）がまだ無いときは null（null のあいだ、X（くり返し）は投稿しない）。
   */
  repeatAccount(userId: string): Promise<{ username: string } | null>
  /** 合鍵（の sha256）から持ち主を引く。無ければ null。 */
  userIdForPosterKey(tokenHash: string): Promise<string | null>
}

/**
 * 保存先（messages 列。jsonb）での文の形。時間帯を決めていない文は、これまでどおりの文字列のまま。
 * 時間帯を決めた文だけ { text, hours } にする。列を足さずに済むので、SQL を流す前から使え、
 * 時間帯を知らない古い読み手にも「時間帯を決めていない文」は今までどおり読める。
 */
type StoredMessage = string | { text: string; hours: number[] }

export function encodeMessages(messages: string[], hours: Hours[]): StoredMessage[] {
  return messages.map((text, i) => {
    const h = hours[i] ?? null
    return h ? { text, hours: h } : text
  })
}

/** 保存先の文を、文と時間帯に分ける。読めない形の要素は捨てる（画面が開けなくなるよりよい）。 */
export function decodeMessages(raw: unknown): { messages: string[]; hours: Hours[] } {
  const messages: string[] = []
  const hours: Hours[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item === 'string') {
      messages.push(item)
      hours.push(null)
    } else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
      const h = (item as { hours?: unknown }).hours
      messages.push((item as { text: string }).text)
      hours.push(Array.isArray(h) && h.length > 0 && h.every((n) => Number.isInteger(n) && n >= 0 && n <= 23) ? h : null)
    }
  }
  return { messages, hours }
}

interface DbRow {
  channel: ChannelName
  messages: StoredMessage[] | null
  archive: string[] | null
  version: number
  saved_at: string | null
  status: PosterStatus | null
  settings?: unknown
}

type PauseLookup = { ready: true; paused: boolean; pausedAt: string | null } | { ready: false }

/** 文の行（まだ保存していない投稿先は null）と、止めているかの読み取りを、画面に返す1つの形にする。 */
function toChannelRow(channel: ChannelName, row: DbRow | null, pause: PauseLookup): ChannelRow {
  const base: ChannelRow = row
    ? {
        ...emptyChannel(channel),
        ...decodeMessages(row.messages),
        archive: row.archive ?? [],
        version: row.version,
        savedAt: row.saved_at,
        status: row.status,
        settings: readSettings(row.settings),
      }
    : emptyChannel(channel)
  return {
    ...base,
    paused: pause.ready && pause.paused,
    pausedAt: pause.ready ? pause.pausedAt : null,
    pauseReady: pause.ready,
  }
}

const COLUMNS = 'channel, messages, archive, version, saved_at, status, settings'
/** Postgres の unique_violation。別の端末が先に最初の保存をした。 */
const UNIQUE_VIOLATION = '23505'

const PAUSE_TABLE = 'autopost_pause'
/** 表が見つからないときのコード。PostgREST は PGRST205、古い版や直接の問い合わせは Postgres の 42P01。 */
const MISSING_TABLE_CODES = ['PGRST205', '42P01']

interface PauseRow {
  paused: boolean
  paused_at: string | null
}

/** 「表が無い」だけを見分ける。通信の失敗などは別物として投げ、止まっていないことにしてしまわない。 */
function isMissingPauseTable(error: { code?: string; message?: string }): boolean {
  if (error.code && MISSING_TABLE_CODES.includes(error.code)) return true
  return !!error.message?.includes(PAUSE_TABLE) && /not find|does not exist/i.test(error.message)
}

export function supabaseAutopostStore(client: SupabaseClient = getSupabaseAdmin()): AutopostStore {
  /**
   * 止めているかを別の表から読む。文の表とは別にしてあるので、表（SQL 006）が無くても文の読み書きは通る。
   * 表が無いときだけ ready: false。それ以外の失敗は投げる（読めなかったのに「止めていない」と答えると、
   * 止めたはずの投稿役がまた投稿してしまうため）。
   */
  async function readPause(userId: string, channel: ChannelName): Promise<PauseLookup> {
    const { data, error } = await client
      .from(PAUSE_TABLE)
      .select('paused, paused_at')
      .eq('user_id', userId)
      .eq('channel', channel)
      .maybeSingle<PauseRow>()
    if (error) {
      if (isMissingPauseTable(error)) return { ready: false }
      throw new Error(`${PAUSE_TABLE} の読み込みに失敗しました: ${error.message}`)
    }
    return { ready: true, paused: data?.paused ?? false, pausedAt: data?.paused_at ?? null }
  }

  const store: AutopostStore = {
    async getChannel(userId, channel) {
      const [{ data, error }, pause] = await Promise.all([
        client
          .from('autopost_channels')
          .select(COLUMNS)
          .eq('user_id', userId)
          .eq('channel', channel)
          .maybeSingle<DbRow>(),
        readPause(userId, channel),
      ])
      if (error) throw new Error(`autopost_channels の読み込みに失敗しました: ${error.message}`)
      return toChannelRow(channel, data, pause)
    },

    async saveText(userId, channel, next, baseVersion) {
      const patch = {
        messages: encodeMessages(next.messages, next.hours),
        archive: next.archive,
        version: baseVersion + 1,
        saved_at: new Date().toISOString(),
      }

      // 版が見ていたものと同じときだけ書き換える（読んで→書くの間に別の保存が入れば0行になる）。
      // version 0 は「行がまだ無い」か「Mac の報告だけで行ができている」のどちらか。
      const { data: updated, error: updateError } = await client
        .from('autopost_channels')
        .update(patch)
        .eq('user_id', userId)
        .eq('channel', channel)
        .eq('version', baseVersion)
        .select(COLUMNS)
        .returns<DbRow[]>()
      if (updateError) throw new Error(`文の保存に失敗しました: ${updateError.message}`)
      if (updated && updated.length > 0) return toChannelRow(channel, updated[0], await readPause(userId, channel))

      if (baseVersion !== 0) return null

      const { data: inserted, error: insertError } = await client
        .from('autopost_channels')
        .insert({ user_id: userId, channel, ...patch })
        .select(COLUMNS)
        .single<DbRow>()
      if (insertError) {
        if (insertError.code === UNIQUE_VIOLATION) return null
        throw new Error(`文の保存に失敗しました: ${insertError.message}`)
      }
      return toChannelRow(channel, inserted, await readPause(userId, channel))
    },

    async writeStatus(userId, channel, status) {
      // 列を絞って upsert する。行が既にあれば status だけが書き換わり、文には触らない。
      const { error } = await client
        .from('autopost_channels')
        .upsert({ user_id: userId, channel, status }, { onConflict: 'user_id,channel' })
      if (error) throw new Error(`状態の報告を保存できませんでした: ${error.message}`)
    },

    async setPaused(userId, channel, paused) {
      const before = await readPause(userId, channel)
      if (!before.ready) throw new PauseNotReadyError()
      // すでにその状態なら書き換えない（止めた時刻を、押し直しのたびに更新しないため）。
      if (before.paused !== paused) {
        const { error } = await client
          .from(PAUSE_TABLE)
          .upsert(
            { user_id: userId, channel, paused, paused_at: paused ? new Date().toISOString() : null },
            { onConflict: 'user_id,channel' }
          )
        if (error) {
          if (isMissingPauseTable(error)) throw new PauseNotReadyError()
          throw new Error(`停止の切り替えを保存できませんでした: ${error.message}`)
        }
      }
      return store.getChannel(userId, channel)
    },

    async saveSettings(userId, channel, settings) {
      // 文と同じく、行が無ければ作る（設定だけ先に決めてもよい）。文の版には触らない
      const { error } = await client
        .from('autopost_channels')
        .upsert({ user_id: userId, channel, settings }, { onConflict: 'user_id,channel' })
      if (error) throw new Error(`設定を保存できませんでした: ${error.message}`)
      return store.getChannel(userId, channel)
    },

    async listChannel(channel) {
      const { data, error } = await client
        .from('autopost_channels')
        .select(`user_id, ${COLUMNS}`)
        .eq('channel', channel)
        .returns<(DbRow & { user_id: string })[]>()
      if (error) throw new Error(`autopost_channels の読み込みに失敗しました: ${error.message}`)
      const rows = (data ?? []).filter((r) => Array.isArray(r.messages) && r.messages.length > 0)
      // 止めているかは1人ずつ読む（使う人は数人なので、まとめて読む仕組みは置かない）
      return Promise.all(
        rows.map(async (r) => ({ userId: r.user_id, row: toChannelRow(channel, r, await readPause(r.user_id, channel)) }))
      )
    },

    async repeatAccount(userId) {
      const { data, error } = await client
        .from('x_repeat_accounts')
        .select('username')
        .eq('user_id', userId)
        .maybeSingle<{ username: string }>()
      if (error) {
        if (error.code && MISSING_TABLE_CODES.includes(error.code)) return null
        throw new Error(`x_repeat_accounts の読み込みに失敗しました: ${error.message}`)
      }
      return data ? { username: data.username } : null
    },

    async userIdForPosterKey(tokenHash) {
      const { data, error } = await client
        .from('autopost_poster_keys')
        .select('user_id')
        .eq('token_hash', tokenHash)
        .maybeSingle<{ user_id: string }>()
      if (error) throw new Error(`合鍵の確認に失敗しました: ${error.message}`)
      return data?.user_id ?? null
    },
  }
  return store
}
