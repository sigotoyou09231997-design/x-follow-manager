import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForUserLogin } from "./yay.mjs";

// Google が本人確認（パスキー）を求めたあと、本人が通して Yay がログイン済みになるのを待つところ（2026-12-13）。
// 時計と待ちは偽物（本当には待たない）。steps を1回の見回りごとに1つ進む: { google: 窓が開いているか, in: ログイン済みに見えるか }
function setup(steps) {
  let i = 0;
  let t = 0;
  const cur = () => steps[Math.min(i, steps.length - 1)];
  const waits = [];
  return {
    waits,
    page: {},
    ctx: { pages: () => (cur().google ? [{ isClosed: () => false, url: () => "https://accounts.google.com/v3/signin/challenge/pk" }] : []) },
    opts: {
      pollMs: 3000,
      now: () => t,
      sleepFn: async (ms) => {
        t += ms;
        i++;
      },
      loggedIn: async () => cur().in,
      onWait: (ms) => waits.push(ms),
    },
  };
}

test("本人が通すまで待ち、Yay がログイン済みになったら続きへ進む", async () => {
  const s = setup([{ google: true, in: false }, { google: true, in: false }, { google: false, in: false }, { google: false, in: true }, { google: false, in: true }]);
  assert.deepEqual(await waitForUserLogin(s.page, s.ctx, { ...s.opts, timeoutMs: 60_000 }), { ok: true });
  assert.ok(s.waits.length >= 3, "待っている間、呼び出し元へ知らせ続ける");
});

test("Google の窓が開いている間や、切り替わりの一瞬だけの「ログイン済み」は数えない", async () => {
  // 窓が開いたまま「ログイン済み」に見えても通さない。1回だけ見えて戻ったのも通さない
  const s = setup([{ google: true, in: true }, { google: true, in: true }, { google: false, in: true }, { google: false, in: false }, { google: false, in: null }]);
  const r = await waitForUserLogin(s.page, s.ctx, { ...s.opts, timeoutMs: 30_000 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /済んでいません/);
});

test("待っている間に止められたら、そこでやめる", async () => {
  const s = setup([{ google: true, in: false }]);
  let n = 0;
  const r = await waitForUserLogin(s.page, s.ctx, { ...s.opts, timeoutMs: 12 * 3600_000, stopReason: () => (++n > 2 ? "待っている間に止められました" : null) });
  assert.deepEqual(r, { ok: false, reason: "待っている間に止められました" });
});

test("時間いっぱい待っても通らなければ、理由を付けて返す", async () => {
  const s = setup([{ google: true, in: false }]);
  const r = await waitForUserLogin(s.page, s.ctx, { ...s.opts, timeoutMs: 9000 });
  assert.equal(r.ok, false);
  assert.equal(s.waits.length, 3);
});

// ログアウトの見た目になるのを待つところ（2026-12-15 23:20、鍵を消した直後の3秒では間に合わず失敗扱いで止まった）
import { waitLoggedOut } from "./yay.mjs";

function clock(outAt) {
  let t = 0;
  return {
    opts: { timeoutMs: 20000, pollMs: 1000, now: () => t, sleepFn: async (ms) => (t += ms), check: async () => t >= outAt },
    time: () => t,
  };
}

test("waitLoggedOut: 数秒遅れてログアウトの見た目になるなら待って true", async () => {
  const c = clock(8000);
  assert.equal(await waitLoggedOut({}, c.opts), true);
  assert.equal(c.time(), 8000);
});

test("waitLoggedOut: すでにログアウトなら待たずに true", async () => {
  const c = clock(0);
  assert.equal(await waitLoggedOut({}, c.opts), true);
  assert.equal(c.time(), 0);
});

test("waitLoggedOut: ならないままなら時間切れで false", async () => {
  const c = clock(Infinity);
  assert.equal(await waitLoggedOut({}, c.opts), false);
  assert.equal(c.time(), 20000);
});
