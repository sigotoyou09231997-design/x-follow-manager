// yay.space の画面を操作する部品（専用 Chrome にログイン済みの画面へ CDP でつなぐ）。
//   タイムライン  : https://yay.space/            ("timeline")
//   サークル      : https://yay.space/group/<番号> ("group:<番号>")
// 投稿は「画面の投稿欄に入れて『投稿』を押す」、削除は「カードの … → 削除 → はい」。
// 画面の作りに依存するので、見つからないときは推測せず投げる（呼び出し側は止まる）。
// playwright は、このアプリ（poster/ の2つ上）の node_modules を使う（poster/discord と同じ）。
import { createRequire } from "node:module";
import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { passGooglePopup } from "../relogin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "../../node_modules/"));
const { chromium } = require("playwright");

export const PORT = 9334;
const COMPOSER = "textarea[placeholder='気軽につぶやいてみよう！']";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

export const urlOf = (target) =>
  target === "timeline" ? "https://yay.space/" : `https://yay.space/group/${target.replace(/^group:/, "")}`;

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PROFILE = join(HERE, "chrome-profile");

// 専用 Chrome（chrome-profile/）へつなぐ。起動していなければ自分で起動する（ログインはプロフィールに残っている）。
// タブが1枚も無いと Playwright が接続に失敗するので、その場合はタブを開き直す
async function attach() {
  try {
    return await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  } catch (e) {
    if (/Browser context management is not supported/.test(e.message)) {
      await fetch(`http://127.0.0.1:${PORT}/json/new?https://yay.space/`, { method: "PUT" }).catch(() => {});
      await sleep(1500);
      return await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    }
    throw e;
  }
}

// Chrome を起動するときの引数。headless のとき画面（ウインドウ）を出さずに裏で動かす
export function chromeArgs({ port, profile, headless = false }) {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    // 画面なしの既定の大きさは 800x600 と狭く、Yay が携帯向けの並びになって投稿欄（textarea）が出ない
    // （2026-11-13 の試験で「locator.click: Timeout」になった）。普通の画面の大きさにそろえる
    ...(headless ? ["--headless=new", "--window-size=1280,900"] : []),
    "https://yay.space/",
  ];
}

// config.json の "headless": true で画面なしにする（試験中。通らなければ false か項目ごと消せば元の画面ありに戻る）
function headlessFromConfig() {
  try {
    return JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")).headless === true;
  } catch {
    return false;
  }
}

export async function connect() {
  let browser = await attach().catch(() => null);
  if (!browser) {
    spawn(CHROME, chromeArgs({ port: PORT, profile: PROFILE, headless: headlessFromConfig() }), { detached: true, stdio: "ignore" }).unref();
    for (let i = 0; i < 40 && !browser; i++) {
      await sleep(1000);
      browser = await attach().catch(() => null);
    }
    if (!browser) throw new Error("Chrome に接続できません");
  }
  const ctx = browser.contexts()[0];
  // 待ち時間は空のページに戻している（parkPage）ので、それも使い回す。使い回さないと、つなぎ直すたびにタブが1枚ずつ増える
  const page =
    ctx.pages().find((p) => !p.isClosed() && p.url().includes("yay.space")) ??
    ctx.pages().find((p) => !p.isClosed() && p.url() === "about:blank") ??
    (await ctx.newPage());
  return { browser, page };
}

// 次の周回までの待ち時間は、空のページにしておく。yay.space を開いたままだと、タイムラインの描画が
// CPU を常に30〜70%使い、メモリも数百MB〜数GBまでふくらんで、Mac 全体が重くなる（2026-10-12 に実測: 634MB・CPU約50%）。
// どの操作も page.goto から始まる（前の画面の状態には頼っていない）ので、空にしても次の投稿には響かない。
// 失敗しても投稿には関係しないので投げない（ここで止まって投稿が止まるほうが困る）
export async function parkPage(page) {
  try {
    if (!page.isClosed() && page.url() !== "about:blank") await page.goto("about:blank");
  } catch {
    // 画面が閉じられていた等。次の周回の closedPattern で、つなぎ直しが拾う
  }
}

// 投稿欄のある画面を開く。ログインが切れていたら投げる
export async function openTarget(page, target) {
  await page.goto(urlOf(target), { waitUntil: "domcontentloaded" });
  try {
    await page.locator(COMPOSER).first().waitFor({ state: "visible", timeout: 20000 });
  } catch {
    const loggedOut = await page.getByText("ログイン", { exact: false }).first().isVisible().catch(() => false);
    throw new Error(loggedOut ? `ログインが切れています (${page.url()})` : `投稿欄が見つかりません (${page.url()})`);
  }
  await page.locator(".PostList__item").first().waitFor({ state: "attached", timeout: 15000 }).catch(() => {});
}

// 自分のユーザー番号（ヘッダーの「プロフィールを見る」のリンクから）。途中で変わらないので、一度読んだら覚える
// （投稿そのもののページなど、作りの違うページではこのリンクが出ないため）
let cachedSelf = null;
let selfFromFallback = false;
/** 直近の selfId が、画面から読めず、覚えた番号で代用したものか（ログ用） */
export const usedSelfFallback = () => selfFromFallback;
//   fallback: 画面から読めないときに使う、前回までに覚えた番号。Yay の回数制限（429）で自分のユーザー情報が読み込めないと、
//   プロフィールのリンクが仮の表示（/user/:userId）のままになり、番号が読めない（2026-11-03、起動時に止まった）。
//   覚えた番号が古くても（アカウントを替えた直後など）、削除の前に「この投稿は自分のものか」を画面で確かめるので、他人の投稿は消さない。
export async function selfId(page, { fallback } = {}) {
  if (cachedSelf) return cachedSelf;
  for (let i = 0; i < 20; i++) {
    const href = await page.evaluate(() => {
      const a = [...document.querySelectorAll("a[href^='/user/']")].find((x) => x.innerText.includes("プロフィールを見る"));
      return a?.getAttribute("href") ?? "";
    });
    const m = /\/user\/(\d+)/.exec(href);
    if (m) return (cachedSelf = m[1]);
    await sleep(500);
  }
  if (fallback) {
    selfFromFallback = true;
    return (cachedSelf = String(fallback));
  }
  throw new Error("自分のユーザー番号を読み取れません（ログイン状態を確認してください）");
}

// 参加中のサークルの一覧: [{ id, name }]。「サークル」の画面（/groups）が自分で取りにいく
// サーバーの答え（GET /v2/groups/mine）をそのまま読む。画面の作りではなく答えの中身を見るので、
// 見た目が変わっても影響されにくい。形が想定と違うときは推測せず投げる（呼び出し側は前の一覧で続ける）
export async function listJoinedGroups(page) {
  const reply = page.waitForResponse((r) => new URL(r.url()).pathname === "/v2/groups/mine", { timeout: 25000 });
  reply.catch(() => {});
  await page.goto("https://yay.space/groups", { waitUntil: "domcontentloaded" });
  const res = await reply.catch(() => null);
  if (!res) throw new Error("参加中のサークルの一覧を取得できません（サーバーの答えが無い）");
  if (res.status() !== 200) throw new Error(`参加中のサークルの一覧を取得できません（HTTP ${res.status()}）`);
  const body = await res.json().catch(() => null);
  if (!body || body.result !== "success" || !Array.isArray(body.groups)) {
    throw new Error("参加中のサークルの一覧の形が想定と違います");
  }
  const seen = new Set();
  const groups = [];
  // pinned_groups（ピン留め）が groups と別に返ることがあるので、両方から集めて番号で重複を除く
  for (const g of [...body.groups, ...(Array.isArray(body.pinned_groups) ? body.pinned_groups : [])]) {
    const id = String(g?.id ?? "");
    if (!/^\d+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    groups.push({ id, name: String(g.topic ?? g.title ?? "") });
  }
  return groups;
}

// 画面に出ている投稿の一覧: [{ id, user, text }]
export function listPosts(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".PostList__item")]
      .map((el) => {
        const link = [...el.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).find((h) => /\/post\/\d+/.test(h)) ?? "";
        const user = /^\/user\/(\d+)/.exec(el.querySelector("a[href^='/user/']")?.getAttribute("href") ?? "");
        return { id: /\/post\/(\d+)/.exec(link)?.[1], user: user?.[1], text: el.querySelector(".PostText")?.innerText ?? "" };
      })
      .filter((p) => p.id),
  );
}

// 画面の投稿欄は、クリックすると入力用の本物の欄（編集用の部品）に入れ替わる。
// textarea に fill しても「投稿」ボタンが有効にならないので、クリックして実際にキー入力する
async function typeIntoComposer(page, text) {
  await page.locator(COMPOSER).first().click({ timeout: 10000 });
  await sleep(500);
  const active = await page.evaluate(() => ({ tag: document.activeElement?.tagName, ce: document.activeElement?.isContentEditable }));
  if (!(active.ce || active.tag === "TEXTAREA")) throw new Error(`投稿欄にカーソルが入りません (${active.tag})`);
  await page.keyboard.insertText(text);
  await sleep(500);
  const typed = await page.evaluate(() => document.activeElement?.innerText ?? document.activeElement?.value ?? "");
  if (!same(typed, text)) throw new Error(`投稿欄の文が一致しません: ${JSON.stringify(typed.slice(0, 40))}`);
}

async function clearComposer(page) {
  await page.keyboard.press("Meta+a");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await sleep(300);
}

// 有効な（押せる）「投稿」ボタンはちょうど1つのはず。そうでなければ押さずに投げる
async function enabledPostButton(page) {
  const buttons = page.locator("button:visible:not([disabled])", { hasText: /^投稿$/ });
  for (let i = 0; i < 20 && (await buttons.count()) === 0; i++) await sleep(250);
  const n = await buttons.count();
  if (n !== 1) throw new Error(`押せる「投稿」ボタンが${n}個あります（1個のはず）。押さずに止めます`);
  return buttons.first();
}

// 投稿して、できた投稿の番号を返す。dry なら文を入れるだけで送らない。
// 番号は画面から探さず、サーバーの返事（POST /api/posts）に入っているものを使う。
// 返事が「成功」で、番号と文が一致したときだけ採用する（画面の一覧は反映が遅れたり別のページに移ったりする）
export async function createPost(page, text, { target = "timeline", dry = false } = {}) {
  await typeIntoComposer(page, text);
  const button = await enabledPostButton(page);
  if (dry) {
    await clearComposer(page);
    return { dry: true, buttonWasEnabled: true };
  }
  const reply = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/posts", { timeout: 30000 });
  // クリックが先に失敗すると、この待ちは誰にも受け取られないまま30秒後に失敗し、投稿役のプロセスごと落ちる
  // （2026-10-12 12:20 に実際に落ちて、3時間止まった）。ほかの2か所と同じく、先に受け取り口を付けておく
  reply.catch(() => {});
  await button.click({ timeout: 10000 });
  const res = await reply;
  const raw = await res.text().catch(() => "");
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {}
  if (res.status() >= 400 || body?.result !== "success" || !/^\d+$/.test(String(body?.id ?? ""))) {
    const e = new Error(`投稿が受け付けられませんでした: HTTP ${res.status()} ${raw.slice(0, 160)}`);
    e.status = res.status();
    throw e;
  }
  const wantGroup = target === "timeline" ? null : Number(target.replace(/^group:/, ""));
  if ((body.group_id ?? null) !== wantGroup || !same(body.text ?? "", text)) {
    throw new Error(`投稿先か文が想定と違います（番号 ${body.id} / group_id=${body.group_id}）。手で確認してください`);
  }
  return { id: String(body.id), createdAt: body.created_at };
}

// 画面の一覧にその投稿のカードが出るまで待つ（読み直しながら）。出なければ投げる
export async function waitForCard(page, target, id, timeoutMs = 120000) {
  const t0 = Date.now();
  while (true) {
    await openTarget(page, target);
    await sleep(2000);
    if (await stillThere(page, id)) return Math.round((Date.now() - t0) / 1000);
    if (Date.now() - t0 > timeoutMs) throw new Error(`投稿 ${id} が一覧に${Math.round(timeoutMs / 1000)}秒たっても出ません`);
    await sleep(5000);
  }
}

// 画面には他の確認画面の部品（ブロック・辞退など）も隠れて並んでいて、「はい」が複数ある。
// 「この投稿を削除」の確認画面の中の、いちばん手前に出ている「はい」だけを押す。1つに絞れなければ押さない
export async function confirmDelete(page) {
  const hit = await page.evaluate(() => {
    const hits = [...document.querySelectorAll("button")]
      .filter((b) => b.innerText.trim() === "はい")
      .map((b) => {
        const r = b.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const box = b.closest(".ConfirmBox");
        const ok = r.width > 0 && (top === b || b.contains(top)) && !!box && box.innerText.includes("この投稿を削除");
        return { ok, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .filter((h) => h.ok);
    return { n: hits.length, ...hits[0] };
  });
  if (hit.n !== 1) throw new Error(`削除の確認の『はい』を特定できません（${hit.n}個）。押さずに止めます`);
  await page.mouse.click(hit.x, hit.y);
}

// 番号を指定して、自分の投稿だけを消す。自分の投稿でなければ消さずに投げる
export async function deletePost(page, id) {
  const me = await selfId(page);
  const card = page.locator(".PostList__item", { has: page.locator(`a[href*="/post/${id}/"]`) }).first();
  if (!(await card.count())) throw new Error(`投稿 ${id} が画面に見つかりません`);
  if (!(await card.locator(`a[href="/user/${me}"]`).count())) throw new Error(`投稿 ${id} は自分の投稿ではないので消しません`);
  // 他の人の投稿に付いた動画カードは読み込みのあとで高さが変わり、押す瞬間に自分の投稿がずれる。
  // ずれた先に動画カードがあると「削除」のつもりのクリックがそれに当たり、YouTube が開いて確認画面が出ない
  // （2026-11-03 に何度も起きた）。位置が落ち着くのを待ってから押し、それでも別のタブが開いたら閉じる
  const ctx = page.context();
  const closeStray = (p) => {
    if (p !== page && !/^https:\/\/yay\.space\//.test(p.url())) setTimeout(() => p.close().catch(() => {}), 300);
  };
  ctx.on("page", closeStray);
  try {
    await card.scrollIntoViewIfNeeded({ timeout: 10000 }).catch(() => {});
    await waitSettled(card);
    try {
      await card.locator(".Menu__handle").first().click({ timeout: 10000 });
    } catch (e) {
      // ログインが切れていると、自分の投稿にもメニューが出ず、ここで時間切れになる。それを「一時的な不調」と
      // 見なして30分空回りしてから止まっていた（2026-11-25）。ログイン切れなら、すぐ止まって通知する言い方で投げ直す
      if (await loggedOutNow(page)) throw new Error(`ログインが切れています (${page.url()})`);
      throw e;
    }
    await card.locator(".Menu__panel__ul__a", { hasText: /^削除$/ }).first().click({ timeout: 10000 });
    await confirmDelete(page);
    await card.waitFor({ state: "detached", timeout: 15000 });
  } finally {
    ctx.off("page", closeStray);
    await sleep(500);
    for (const p of ctx.pages()) if (!p.isClosed() && p !== page && /youtube\.com/.test(p.url())) await p.close().catch(() => {});
  }
}

// 画面の上の帯に「ログイン」「新規登録」が出ているか（ログアウトした人の見た目）
export async function loggedOutNow(page) {
  const login = await page.getByText("ログイン", { exact: true }).first().isVisible().catch(() => false);
  const signup = await page.getByText("新規登録", { exact: true }).first().isVisible().catch(() => false);
  return login && signup;
}

// ログアウトの見た目（ログイン・新規登録の帯）になるまで待つ。なったら true、時間切れなら false。時計と待ちは試験で差し替える
export async function waitLoggedOut(page, { timeoutMs = 20000, pollMs = 1000, sleepFn = sleep, now = () => Date.now(), check = loggedOutNow } = {}) {
  const started = now();
  for (;;) {
    if (await check(page)) return true;
    if (now() - started >= timeoutMs) return false;
    await sleepFn(pollMs);
  }
}

// 専用 Chrome を終わらせる（ウインドウを閉じるのと同じ。プロフィールのログインは残る）。終わるまで待つ
async function shutChrome() {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null);
  if (!b) return;
  const s = await b.newBrowserCDPSession().catch(() => null);
  await s?.send("Browser.close").catch(() => {});
  await b.close().catch(() => {});
  for (let i = 0; i < 20; i++) {
    const alive = await fetch(`http://127.0.0.1:${PORT}/json/version`).then(() => true, () => false);
    if (!alive) return;
    await sleep(500);
  }
}

// 固まったタブがあっても、専用 Chrome を確実に終わらせる（2026-12-01、タブが CPU 98% のまま6時間固まった）。
// shutChrome のように Playwright でつなぐと、各タブの初期化の返事を待って一緒に固まりうるので、
// ブラウザ本体へ直接 Browser.close を送る。それでも残っていれば、ポートで待ち受けているプロセスを止める。
// 投稿役を入れ替えるだけでは同じ Chrome につなぎ直すので、固まったタブが残ったまま開けない（12/1 18:31 に実際そうなった）
export async function forceShutChrome() {
  const portGone = async () => {
    for (let i = 0; i < 20; i++) {
      const alive = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
      if (!alive) return true;
      await sleep(500);
    }
    return false;
  };
  const ver = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(5000) })
    .then((r) => r.json())
    .catch(() => null);
  if (!ver) return;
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
  if (await portGone()) return;
  let pids = [];
  try {
    pids = execFileSync("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-t"]).toString().split(/\s+/).filter(Boolean);
  } catch {
    // 待ち受けが見つからない＝もう終わっている
  }
  for (const pid of pids) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
  await portGone();
}

function googleAccountFromConfig() {
  try {
    return JSON.parse(readFileSync(join(HERE, "config.json"), "utf8")).googleAccount || undefined;
  } catch {
    return undefined;
  }
}

/**
 * ログインが切れたときに、自分でログインし直す（2026-11-25・26 に手でやった手順そのまま）。
 *   画面なしの Chrome を終わらせる → 画面ありで開き直す → 「ログイン」→「Google で続ける」→（必要ならアカウントを選ぶ）
 *   → ログインできたか確かめる → 画面ありの Chrome を終わらせる（次の connect() が config の headless で開き直す）
 * 画面ありにするのは、Google のログインの窓は画面なしの Chrome を受け付けないことがあるため。数十秒だけ窓が出る。
 * パスワードを求められたら押さずにやめる（パスワードは扱わない）。
 * force: ログインが生きていても入り直す（24時間で切れる前に入り直すため。login-clock.mjs）。この Chrome の中で
 *   Yay のログインの鍵（cookie）だけを消してから、いつもの手順を通す。Google のログインは消さない。
 * Google が本人確認（パスキーなど）を求めたとき（2026-12-13）: そこは本人にしか通せないので、userWaitMs を渡されていれば、
 *   窓を閉じずに前へ出し、Yay の画面がログイン済みになるまで待つ（本人が Touch ID を通せば、そのまま続きへ進む）。
 *   onNeedUser は待ち始めに1回、onWait は待っている間くり返し呼ぶ（知らせ・報告用）。stopReason が文を返したら待つのをやめる。
 * @returns {Promise<{ ok: boolean, reason?: string, needsUser?: boolean, byUser?: boolean }>}
 */
// Yay のログインの鍵（2026-12-08 に専用 Chrome の cookie の名前で確かめた）。値は読まない
export const YAY_LOGIN_COOKIES = ["__Host-yay_web_access_token", "__Host-yay_web_user_id"];

// Yay の画面がログイン済みか（画面の字を読むだけ。押さない・通信しない）。読めなければ null
async function yayLoggedIn(page) {
  if (page.isClosed()) return null;
  return page
    .evaluate(() => {
      if (location.hostname !== "yay.space" || document.readyState !== "complete") return false;
      const shown = (t) =>
        [...document.querySelectorAll("a,button,span,div,p")].some((e) => e.childElementCount === 0 && e.textContent.trim() === t && e.offsetParent !== null);
      // 読み込みの途中の白い画面を「ログイン済み」と見ないよう、中身がある画面だけを数える
      return (document.body?.innerText.length ?? 0) > 200 && !(shown("ログイン") && shown("新規登録"));
    })
    .catch(() => null);
}

/**
 * 本人が Google の本人確認を通して、Yay の画面がログイン済みになるのを待つ。
 * Google の窓が開いている間は数えない。2回続けてログイン済みに見えたら通ったとする（切り替わりの一瞬を拾わないため）。
 * Google の窓が期限切れになっても、本人が Yay の画面で「Googleで続ける」からやり直せば、ここで気づける。
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function waitForUserLogin(
  page,
  ctx,
  { timeoutMs, stopReason = () => null, onWait = () => {}, pollMs = 3000, sleepFn = sleep, now = () => Date.now(), loggedIn = yayLoggedIn } = {},
) {
  const started = now();
  let streak = 0;
  while (now() - started < timeoutMs) {
    const stop = stopReason();
    if (stop) return { ok: false, reason: stop };
    const googleOpen = ctx.pages().some((p) => !p.isClosed() && /^https:\/\/accounts\.google\.com\//.test(p.url()));
    if (!googleOpen && (await loggedIn(page)) === true) {
      if (++streak >= 2) return { ok: true };
    } else streak = 0;
    onWait(now() - started);
    await sleepFn(pollMs);
  }
  return { ok: false, reason: "Google の本人確認（パスキー）が済んでいません" };
}

// 専用 Chrome の窓をいちばん前へ出す（できなくても先へ進む。知らせは別に出している）
function bringToFront(pid) {
  if (!pid) return;
  execFile("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`], () => {});
}

export async function reloginYay({ log = () => {}, force = false, userWaitMs = 0, onNeedUser = () => {}, onWait = () => {}, stopReason = () => null } = {}) {
  await shutChrome();
  const chrome = spawn(CHROME, chromeArgs({ port: PORT, profile: PROFILE, headless: false }), { detached: true, stdio: "ignore" });
  chrome.unref();
  let browser = null;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(1000);
    browser = await attach().catch(() => null);
  }
  if (!browser) return { ok: false, reason: "Chrome を開けない" };
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => !p.isClosed()) ?? (await ctx.newPage());
    if (force) {
      // 鍵を消さずに手順へ進むと「ログイン済み」で何もせず戻り、入り直したつもりで24時間の数え直しだけが進んでしまう
      for (const name of YAY_LOGIN_COOKIES) await ctx.clearCookies({ name, domain: "yay.space" });
    }
    await page.goto("https://yay.space/", { waitUntil: "domcontentloaded" });
    await sleep(3000);
    let out = await loggedOutNow(page);
    if (!out && force) {
      // 鍵を消した直後は、上の帯が組み上がるのが遅いだけのことがある（2026-12-15 23:20 は3秒では間に合わず、
      // 鍵だけ消えたまま失敗扱いで止まった）。待ってから、それでもだめなら読み込み直して、もう一度待つ
      out = await waitLoggedOut(page);
      if (!out) {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        out = await waitLoggedOut(page);
      }
    }
    if (!out) {
      if (force) return { ok: false, reason: "ログインの鍵を消してもログアウトの画面にならない（鍵の名前が変わった？）" };
      return { ok: true }; // 開き直しただけで戻った
    }
    await page.getByText("ログイン", { exact: true }).first().click();
    const google = page.getByText("Googleで続ける").first();
    await google.waitFor({ state: "visible", timeout: 15000 });
    const popupP = ctx.waitForEvent("page", { timeout: 15000 }).catch(() => null);
    await google.click();
    const popup = await popupP;
    if (popup) {
      const r = await passGooglePopup(popup, { account: googleAccountFromConfig(), log });
      if (r.status !== "done") {
        if (r.needsUser && userWaitMs > 0) {
          // 本人確認は本人にしか通せない。窓を閉じずに前へ出して、通るのを待つ
          await onNeedUser(r.reason);
          bringToFront(chrome.pid);
          await popup.bringToFront().catch(() => {});
          const w = await waitForUserLogin(page, ctx, {
            timeoutMs: userWaitMs,
            onWait,
            stopReason: () => stopReason() ?? (browser.isConnected() ? null : "Chrome の窓が閉じられました"),
          });
          return w.ok ? { ok: true, byUser: true } : { ok: false, reason: w.reason, needsUser: true };
        }
        await popup.close().catch(() => {});
        return { ok: false, reason: r.reason, needsUser: r.needsUser === true };
      }
    }
    await sleep(3000);
    await page.goto("https://yay.space/", { waitUntil: "domcontentloaded" });
    await sleep(3000);
    return (await loggedOutNow(page)) ? { ok: false, reason: "Google で続けたあとも、ログアウトしたままの画面" } : { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message.split("\n")[0] };
  } finally {
    await browser.close().catch(() => {});
    await shutChrome();
  }
}

// 要素の位置が2回続けて同じになるまで待つ（最長4秒）。落ち着かなくても投げない（その先の操作が判断する）
export async function waitSettled(locator, { tries = 8, gapMs = 500 } = {}) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const box = await locator.boundingBox().catch(() => null);
    const now = box ? `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.height)}` : "";
    if (now && now === last) return true;
    last = now;
    await sleep(gapMs);
  }
  return false;
}

export const postUrl = (target, id) =>
  target === "timeline" ? `https://yay.space/post/${id}` : `https://yay.space/group/${target.replace(/^group:/, "")}/post/${id}`;

// 投稿そのもののページを開いて、サーバーの答え（GET /v2/posts/<番号>）で確かめる: 200 = ある / 404 = 消えている。
// 「一覧に出てこない」は消えた証拠にならない（一覧が読めていない・流れて見えないだけのことがある）ので、これを使う。
// どちらとも言えないときは推測せず投げる
export async function postState(page, target, id) {
  const reply = page.waitForResponse((r) => new URL(r.url()).pathname === `/v2/posts/${id}`, { timeout: 20000 });
  reply.catch(() => {});
  await page.goto(postUrl(target, id), { waitUntil: "domcontentloaded" });
  const res = await reply.catch(() => null);
  if (!res) throw new Error(`投稿 ${id} の状態を確認できません（サーバーの答えが無い）`);
  if (res.status() === 200) return "exists";
  if (res.status() === 404) return "deleted";
  throw new Error(`投稿 ${id} の状態を確認できません（HTTP ${res.status()}）`);
}

export async function stillThere(page, id) {
  return (await listPosts(page)).some((p) => p.id === id);
}
