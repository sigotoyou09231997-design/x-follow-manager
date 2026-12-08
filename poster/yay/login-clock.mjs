// Yay のログインは、ログインした時刻のちょうど24時間後に切れる（2026-12-03〜12-08 の run.log で、毎日
// 「ログインし直しました」の24時間と数十秒後に切れていた。アクセスの鍵の cookie は1年残るが、サーバー側で無効になる）。
// 切れてから気づくまでの数分と、気づいた周回の残りで投稿が抜けていた（12/8 はタイムラインが30分空いた）ので、
// 切れる前の、周回と周回のあいだの空き時間に、自分からログインし直す。そのための「いつログインしたか」の控え。
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const LOGIN_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** 控えた時刻（ミリ秒）。無い・読めないときは null（そのときは、切れてから入り直す今までの動きだけになる） */
export function readLoginAt(file) {
  if (!existsSync(file)) return null;
  try {
    const at = Date.parse(JSON.parse(readFileSync(file, "utf8")).at);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export function writeLoginAt(file, at) {
  writeFileSync(`${file}.tmp`, JSON.stringify({ at: new Date(at).toISOString() }) + "\n");
  renameSync(`${file}.tmp`, file);
}

/**
 * いま（周回の終わり）入り直しておくべきか。次の周回が終わるまでに切れるなら、いま入り直す。
 * 次の周回の途中で切れると、そこから先の投稿先が失敗する（12/8 の形）ため、周回1つ分＋余裕を前倒しする。
 * @param {{ loginAt: number | null, now: number, cycleMs: number, marginMs?: number, lifetimeMs?: number }} a
 */
export function loginRefreshDue({ loginAt, now, cycleMs, marginMs = 15 * 60 * 1000, lifetimeMs = LOGIN_LIFETIME_MS }) {
  if (loginAt === null) return false;
  return now >= loginAt + lifetimeMs - cycleMs - marginMs;
}
