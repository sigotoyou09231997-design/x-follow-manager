// 専用 Chrome が固まったときに、確実に終わらせる部品（掲示板の投稿役が使う）。
//
// 2026-12-10、掲示板の専用 Chrome（ポート 9333）が 11/26 から14日起動しっぱなしで、その間に Chrome 本体が
// 2回更新された。古い本体のまま動き続けた Chrome は、CDP の待ち受け（/json/version）には答えるのに、
// Playwright の接続（connectOverCDP）には答えず、投稿役が 0:53 から 19:57 まで止まった。
// 画面の「投稿役を再起動する」はプログラムだけを入れ替えるので、同じ固まった Chrome にまたつなぎに行って止まる。
// Yay は 12/1 に同じ考えで yay/yay.mjs の forceShutChrome を持っている（中身は同じ。ポートを引数にしたもの）。

import { execFileSync } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** このポートで Chrome が待ち受けているか（2秒で答えなければ、いないものとする）。 */
export async function portAlive(port, ms = 2000) {
  return fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ms) }).then(
    () => true,
    () => false,
  );
}

/**
 * このポートの Chrome を終わらせる。プロフィール（ログイン）は残る。
 * Playwright でつなぐと固まった Chrome と一緒に固まるので、ブラウザ本体へ直接 Browser.close を送る。
 * それでも残っていれば、ポートで待ち受けているプロセスを止める。
 * @returns {Promise<boolean>} 終わったら true
 */
export async function forceShutChrome(port) {
  const portGone = async () => {
    for (let i = 0; i < 20; i++) {
      if (!(await portAlive(port))) return true;
      await sleep(500);
    }
    return false;
  };
  const ver = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })
    .then((r) => r.json())
    .catch(() => null);
  if (!ver) return true;
  await new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(ver.webSocketDebuggerUrl);
    } catch {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      resolve();
    }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    ws.onclose = ws.onerror = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  if (await portGone()) return true;
  let pids = [];
  try {
    pids = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).toString().split(/\s+/).filter(Boolean);
  } catch {
    // 待ち受けが見つからない＝もう終わっている
  }
  for (const pid of pids) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
  return portGone();
}
