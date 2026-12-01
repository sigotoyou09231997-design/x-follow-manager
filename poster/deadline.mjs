// 1つの操作に「ここまでに終わらなければ固まったと見なす」期限を付ける。
//
// 2026-12-01、Yay の画面なし Chrome で yay.space のタブが CPU 98% のまま固まり、投稿役が 12:19 から 18:31 まで
// 約6時間、何も書かずに待ち続けた。Playwright の page.evaluate・keyboard.insertText などは時間切れが無く、
// 固まったタブに投げると永久に返ってこない。ログも状態の報告も止まるので、自分では気づけなかった。
// 期限で打ち切れば、ふだんの失敗と同じ道（Chrome を開き直して続ける）に乗せられる。

/** 期限切れで投げるエラー。メッセージで見分けられるように、決まった言葉を入れておく。 */
export class HungError extends Error {}
export const hungPattern = /固まった可能性/;

/**
 * promise が ms 以内に終わらなければ HungError で投げる。
 * 打ち切った側の promise はあとから失敗しても誰も受け取らないので、ここで受け取っておく
 * （受け取らないと unhandled rejection でプロセスごと落ちる。2026-10-12 に別の待ちで実際に落ちた）。
 */
export function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new HungError(`${label}が${Math.round(ms / 60000)}分たっても終わりません（Chrome が固まった可能性）`)), ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
