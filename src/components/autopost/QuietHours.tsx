import { useEffect, useState } from 'react'
import { saveSettings, type ChannelName, type ChannelSnapshot } from '../../lib/autopost/api'
import { endChoices, hoursLabel, hoursToRanges, rangeLabel, rangesToHours, type Range } from '../../lib/autopost/hours'
import { Icon } from '../Icon'

// 投稿先ごとの「投稿しない時間帯」（2026-12-19、本人「3時から6時は投稿しないとか、17時から20時は投稿しないとか」）。
// 文ごとの「投稿する時間帯」は文を選び分けるためのもので、休ませたい時間を作るには全部の文に時間を付けて回る必要があった。
// こちらは投稿先に1つだけ持ち、この時間はどの文も投稿しない（サーバーが「休み」と答えるので、投稿役を入れ替えなくても効く）。
// 範囲を選んでいる途中で保存されると、思っていない時間に休んだり投稿したりするので、「保存する」を押すまでは送らない。

interface Props {
  channel: ChannelName
  snapshot: ChannelSnapshot
  onChanged: (snapshot: ChannelSnapshot) => void
}

/** 最初に足す範囲。本人が例に挙げた「3時から6時」。 */
const FIRST_RANGE: Range = { from: 3, to: 6 }

/** 2つ目からは、前の範囲が終わる時から3時間（日をまたがないように）。 */
function after(last: Range | undefined): Range {
  if (!last) return FIRST_RANGE
  const from = last.to % 24
  return { from, to: Math.min(from + 3, 24) }
}

/** 範囲の集まりを「時」の集まりに。範囲が無ければ空（一日中投稿する）。24時間ぜんぶは null（保存できない）。 */
function toHours(ranges: Range[]): number[] | null {
  if (ranges.length === 0) return []
  return rangesToHours(ranges)
}

const same = (a: number[] | null, b: number[]) => a !== null && a.length === b.length && a.every((h, i) => h === b[i])

export function QuietHours({ channel, snapshot, onChanged }: Props) {
  const saved = snapshot.settings?.quietHours ?? []
  const [ranges, setRanges] = useState<Range[]>(() => hoursToRanges(saved))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [justSaved, setJustSaved] = useState(false)

  // 別の端末で保存された・投稿先を切り替えた時は、保存済みの形から作り直す（書きかけが無いときだけ）
  const savedKey = saved.join(',')
  const [seen, setSeen] = useState(`${channel}:${savedKey}`)
  if (seen !== `${channel}:${savedKey}`) {
    setSeen(`${channel}:${savedKey}`)
    setRanges(hoursToRanges(saved))
    setError(undefined)
  }

  useEffect(() => {
    if (!justSaved) return
    const t = window.setTimeout(() => setJustSaved(false), 4000)
    return () => window.clearTimeout(t)
  }, [justSaved])

  const hours = toHours(ranges)
  const dirty = !same(hours, saved)
  const allDay = hours === null

  function setRange(i: number, patch: Partial<Range>) {
    const cur = ranges[i]
    const from = patch.from ?? cur.from
    let to = patch.to ?? cur.to
    // 開始を動かして終了と同じ時（24時間ぜんぶ）になるときは、終了を1時間後にずらす（HoursPicker と同じ）
    if (to % 24 === from % 24) to = from + 1 > 24 ? 1 : from + 1
    if (from === 0 && to === 24) to = 23
    setRanges(ranges.map((r, j) => (j === i ? { from, to } : r)))
    setJustSaved(false)
  }

  function change(next: Range[]) {
    setRanges(next)
    setJustSaved(false)
    setError(undefined)
  }

  async function save() {
    if (busy || !dirty || hours === null) return
    setBusy(true)
    setError(undefined)
    try {
      onChanged(await saveSettings(channel, { quietHours: hours }))
      setJustSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const summary = saved.length === 0 ? '決めていません。一日中、投稿します。' : `${hoursLabel(saved)}は投稿しません。`

  return (
    <section className={`surface-card quiet${justSaved ? ' autopost__box--saved' : ''}`} aria-label="投稿しない時間帯">
      <div className="quiet__head">
        <div className="autopost__pause-text">
          <strong>投稿しない時間帯</strong>
          <span>{summary}</span>
        </div>
        {justSaved && (
          <span className="autopost__saved" role="status">
            <Icon name="check" size={14} />
            保存しました
          </span>
        )}
      </div>

      {ranges.length > 0 && (
        <ul className="hours__ranges">
          {ranges.map((r, i) => {
            const which = ranges.length > 1 ? `${i + 1}つ目の` : ''
            return (
              <li key={i} className="hours__range">
                <select
                  value={r.from}
                  onChange={(e) => setRange(i, { from: Number(e.target.value) })}
                  aria-label={`投稿しない${which}時間帯の開始`}
                >
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {h}時
                    </option>
                  ))}
                </select>
                <span>から</span>
                <select
                  value={r.to}
                  onChange={(e) => setRange(i, { to: Number(e.target.value) })}
                  aria-label={`投稿しない${which}時間帯の終了`}
                >
                  {endChoices(r.from).map((c) => (
                    <option key={c.to} value={c.to}>
                      {c.nextDay ? '翌' : ''}
                      {c.to}時
                    </option>
                  ))}
                </select>
                <span>まで</span>
                <button
                  type="button"
                  className="btn btn--ghost btn--small hours__range-remove"
                  onClick={() => change(ranges.filter((_, j) => j !== i))}
                  aria-label={`投稿しない時間帯「${rangeLabel(r)}」を外す`}
                >
                  <Icon name="close" size={14} />
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="quiet__actions">
        <button
          type="button"
          className="btn btn--ghost btn--small"
          onClick={() => change([...ranges, after(ranges.at(-1))])}
        >
          <Icon name="plus" size={14} />
          {ranges.length === 0 ? '投稿しない時間帯を決める' : '別の時間帯も休む'}
        </button>
        {dirty && (
          <>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => change(hoursToRanges(saved))}
            >
              やめる
            </button>
            <button type="button" className="btn btn--primary btn--small" disabled={busy || allDay} onClick={() => void save()}>
              {busy ? '保存中…' : '保存する'}
            </button>
          </>
        )}
      </div>

      {allDay ? (
        <p className="hours__hint hours__hint--err" role="alert">
          一日中を投稿しない時間帯にはできません。止めたいときは上の「止める」を使ってください。
        </p>
      ) : (
        error && (
          <p className="hours__hint hours__hint--err" role="alert">
            {error}
          </p>
        )
      )}
      {ranges.length > 0 && (
        <p className="hours__hint">
          日本時間です。この時間は、文ごとの「投稿する時間帯」にかかわらず投稿しません。終わりは、選んだ「◯時」ちょうどまで。「翌」は次の日です。
          {dirty && '「保存する」を押すと決まります。'}
        </p>
      )}
    </section>
  )
}
