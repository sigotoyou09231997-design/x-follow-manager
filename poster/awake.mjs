// 「今回だけ」、投稿しない時間帯でも投稿させる印。
//
// 投稿役のフォルダ（poster/discord・poster/yay）に AWAKE というファイルを置き、中にいつまでかを書くと、
// その時刻までは、時間帯による休み（api/poster-text の idle）を投稿役が無視する。時刻を過ぎれば自然に元へ戻る。
//   echo "2026-12-26T06:00:00+09:00" > poster/discord/AWAKE
// 後ろに秒数を足すと、その時刻までだけ投稿の間隔もその秒数にする（20分ごとなら "… 1200"）。
// 印を置く前から動いている投稿役は、この仕組みを知らなければ一度 launchd.sh restart する。
// 画面の「投稿を止める」（pausedAt が付く）は、これより優先する。
// 休みの間はサーバーが文を返さないので、直前まで使っていた文で投稿する。
import { readFileSync } from "node:fs";

/** ファイルに書かれた「いつまで」と間隔（秒）。無い・読めないときは until: 0（＝印なし）。 */
export function readAwake(file) {
  try {
    const [when, seconds] = readFileSync(file, "utf8").trim().split(/\s+/);
    const until = Date.parse(when);
    if (Number.isNaN(until)) return { until: 0, intervalSeconds: null };
    const n = Number(seconds);
    return { until, intervalSeconds: n > 0 ? n : null };
  } catch {
    return { until: 0, intervalSeconds: null };
  }
}

export function readAwakeUntil(file) {
  return readAwake(file).until;
}

/** いま使う投稿の間隔（秒）。印が有効で秒数があればそれ、なければ設定のまま。 */
export function intervalNow(file, configured, now = Date.now()) {
  const { until, intervalSeconds } = readAwake(file);
  return now < until && intervalSeconds ? intervalSeconds : configured;
}

/** サーバーの返事が「時間帯の休み」で、印がまだ有効なら true。 */
export function isAwake(body, until, now = Date.now()) {
  return body?.idle === true && !body.pausedAt && now < until;
}
