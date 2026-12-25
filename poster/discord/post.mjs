// discord-ch.site の「掲示板に募集する」へ、決めた文を順番に回して投稿する。
//
// 使い方:
//   node post.mjs --dry     … 文を入れるだけで送信しない（動作確認用）
//   node post.mjs --max 1   … 1回だけ投稿して終わる
//   node post.mjs           … 「今すぐ投稿できます」が出るたびに投稿し続ける
// 止めるとき: Ctrl-C、またはこのフォルダに STOP という名前のファイルを作る（プロセスごと終わる）。
//   アプリの「自動投稿」タブの「投稿を止める」なら、プロセスは動いたまま投稿だけを見合わせる（再開もそこから）。
// Mac をスリープさせないために `caffeinate -i node post.mjs` で走らせる。
//
// 動かし方: 専用プロファイル(chrome-profile/)の Chrome へ DevTools で接続して操作する。
// Discord へのログインは手で一度だけ。Cloudflare の認証は Chrome が自動で通るので、
// こちらでは何も細工しない（通らなければ通知して、手で押すのを待つ）。
// playwright は、このアプリ（poster/ の2つ上）の node_modules を使う。
import { createRequire } from "node:module";
import { spawn, execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readConfig, readMessages, saveMessages } from "./config.mjs";
import { loadCloud, pullState, pushStatus } from "./cloud-client.mjs";
import { createPauseTracker } from "../pause-state.mjs";
import { intervalNow } from "../awake.mjs";
import { createEroypePoster } from "./eroype.mjs";
import { createDissokuPoster } from "./dissoku.mjs";
import { checkBoard } from "../board-visibility.mjs";
import { createVisibilityWatch } from "../yay/visibility.mjs";
import { acquireLock, keepAwake } from "./single-instance.mjs";
import { holdAfterReboot } from "../boot-guard.mjs";
import { createProblem } from "../problem.mjs";
import { chromeArgs } from "./chrome-args.mjs";
import { forceShutChrome, portAlive } from "../chrome-shut.mjs";
import { approveDiscordConsent, createReloginGate } from "../relogin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "../../node_modules/"));
const { chromium } = require("playwright");

const CONFIG = readConfig();
const LOGS = join(HERE, "logs");
const STATE = join(LOGS, "state.json");
const POSTED = join(LOGS, "posted.log");
const RUN_LOG = join(LOGS, "run.log");
const STOP = join(HERE, "STOP");
const PROFILE = join(HERE, "chrome-profile");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CDP = `http://127.0.0.1:${CONFIG.debugPort}`;
const CREATE_PATH = new URL(CONFIG.url).pathname;

const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const MAX = args.includes("--max") ? Number(args[args.indexOf("--max") + 1]) : Infinity;

mkdirSync(LOGS, { recursive: true });
if (!DRY) {
  // Mac を再起動した直後は、勝手に再開せず止めたままにする（再開は bash launchd.sh restart）
  if (holdAfterReboot({ seenFile: join(LOGS, "boot-seen.txt"), stopFile: STOP })) {
    console.log("Mac が再起動されたので、STOP を置いて止めたままにします（再開: bash launchd.sh restart）");
    appendFileSync(join(LOGS, "run.log"), `[${new Date().toLocaleString("ja-JP", { hour12: false })}] Mac が再起動されたので、STOP を置いて止めました\n`);
    process.exit(0);
  }
  acquireLock(join(LOGS, "post.pid"), "post.mjs"); // 二重起動しない（自動起動と手動が重なっても1つだけ）
  keepAwake();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toLocaleString("ja-JP", { hour12: false });

function log(msg) {
  const line = `[${now()}] ${msg}`;
  console.log(line);
  appendFileSync(RUN_LOG, line + "\n");
}

function notify(msg) {
  execFile("osascript", ["-e", `display notification "${msg}" with title "ディスコード自動投稿"`], () => {});
}

// 投稿に使う文は、投稿の直前に読み直す（編集画面で保存した文が次の投稿から使われる）。
//   クラウドの設定があれば、クラウドが正。取れたら config.json にも控えておき、
//   クラウドに届かないときはその控え（直前に使えた文）で続ける。
//   クラウドの設定が無ければ、config.json をそのまま読む。
const CLOUD = loadCloud(CONFIG);
let messages = CONFIG.messages;
let cloudOk = true; // 直前の取得が成功したか。切り替わったときだけ記録する（毎回だと run.log が埋まる）

// アプリの「投稿を止める」。止められているあいだは、プロセスは動いたまま、投稿だけを見合わせる。
//   画面の状態が読めなかったときは、最後に分かっていた状態のまま（止めたはずが、通信の失敗で再開しない）。
//   その状態は logs/paused.json に控えるので、Mac を再起動した直後に通信がつながっていなくても、止めたまま始まる。
const PAUSE_POLL_MS = 3 * 60 * 1000; // 2026-11-12: 15秒→60秒、2026-11-28: 60秒→3分。Vercel 無料枠の CPU 時間(4時間)を超えないため(使用量の9割がこの確認)
const pause = createPauseTracker({
  file: CLOUD ? join(LOGS, "paused.json") : null,
  onChange: (paused) => {
    log(paused ? "画面で止められました。投稿を見合わせます" : "画面で再開されました。投稿を再開します");
    reportStatus(true); // 画面が「Mac が受け取った」と分かるように、すぐ知らせる
  },
});

// eroype.net にも、ディスコードに投稿できるたびに同じ文を送る（config.json に "eroype": { "enabled": true } があるときだけ）。
//   ディスコードの投稿に付いて動くので、画面で止められている・STOP があるあいだは送らない。
//   設定が読めなくても、ディスコードの投稿は今までどおり動かす。
let eroype = { postTogether: async () => ({ status: "off" }) };
try {
  eroype = createEroypePoster({
    config: CONFIG,
    logFile: join(LOGS, "eroype-posted.log"),
    idsFile: join(LOGS, "eroype-posts.json"), // 投稿して、まだ消していない投稿のID（次の回に消す）
    log: (msg) => log(`[eroype] ${msg}`),
    notify: (msg) => notify(`eroype: ${msg}`),
    approveConsent: (page) => approveDiscordConsent(page, { log: (msg) => log(`[eroype] ${msg}`) }),
    isHeld: () => (pause.paused && !DRY) || existsSync(STOP),
  });
} catch (e) {
  log(`[eroype] 設定を読めないので使いません: ${e.message}`);
}

// ディス速（dissoku.net）にも、同じ文を出して「アップ」する（config.json に "dissoku": { "enabled": true } があるときだけ）。
//   eroype と同じく、ディスコードの投稿に付いて動く。止められているあいだは出さない。設定が読めなくてもディスコードは動かす。
let dissoku = { postTogether: async () => ({ status: "off" }) };
try {
  dissoku = createDissokuPoster({
    config: CONFIG,
    logFile: join(LOGS, "dissoku-posted.log"),
    log: (msg) => log(`[dissoku] ${msg}`),
    notify: (msg) => notify(`ディス速: ${msg}`),
    approveConsent: (page) => approveDiscordConsent(page, { log: (msg) => log(`[dissoku] ${msg}`) }),
    isHeld: () => (pause.paused && !DRY) || existsSync(STOP),
  });
} catch (e) {
  log(`[dissoku] 設定を読めないので使いません: ${e.message}`);
}

// 投稿が「外から」（別のまっさらなブラウザで）掲示板の一覧に載って見えているかを、投稿のたびに確かめる。
//   自分のブラウザには本人のセッションがあるので、制限されて他の人に見えなくなっても気づけない（Yay で起きた）。
//   見えない投稿が出はじめたら通知し、3回続けて載っていなければ、出し続けても誰にも届かないので STOP を置いて止める。
//   確かめられない（読み込めない等）ときは数えない。config.json の "externalCheck": false で切れる。
const externalWatch = createVisibilityWatch({ limit: 3, blindLimit: 10 });
async function checkExternally(text) {
  if (CONFIG.externalCheck === false || DRY) return;
  const seen = await checkBoard({ chromium, url: CONFIG.url.replace(/\/create.*$/, "/"), text });
  const w = externalWatch.record(seen);
  if (seen !== "unknown") log(`外から見えるか: ${seen === "visible" ? "見えます" : "見えません"}${w.streak > 0 ? `（見えない${w.streak}回続き）` : ""}`);
  else if (w.blind) notify("外から見えるかを確かめられません（掲示板の一覧を読めない）。投稿は続けています");
  if (w.warn && !w.stop) notify("外から見えない投稿が出ました。続くと止めます");
  if (w.stop) {
    writeFileSync(STOP, "");
    log(`外から見えない投稿が${w.streak}回続いたので、STOP を置いて止めます（制限されている可能性があります）`);
    notify(`外から見えない投稿が${w.streak}回続いたので止めました`);
  }
}

// eroype も同じく、投稿のたびに、別のまっさらなブラウザでトップの新着一覧に載っているかを確かめる（一覧は新着12件ほど）。
//   見えない投稿が出はじめたら通知し、3回続けて載っていなければ、このプロセスでは eroype だけ出すのをやめる（ディスコードは続ける）。
const eroypeWatch = createVisibilityWatch({ limit: 3, blindLimit: 10 });
let eroypeHidden = false; // 外から見えない状態が続いたので、eroype への投稿をやめている
async function checkEroypeExternally(text) {
  if (CONFIG.externalCheck === false || DRY) return;
  const origin = new URL(CONFIG.eroype?.url ?? "https://eroype.net/create").origin;
  // 一覧の1件は、角丸のカード状のリンク（a）。形が変わって読めなければ、unknown になる（見えないとは数えない）
  const seen = await checkBoard({ chromium, url: `${origin}/`, text, selector: "a[class*='rounded-xl'][class*='bg-card']" });
  const w = eroypeWatch.record(seen);
  if (seen !== "unknown") log(`[eroype] 外から見えるか: ${seen === "visible" ? "見えます" : "見えません"}${w.streak > 0 ? `（見えない${w.streak}回続き）` : ""}`);
  else if (w.blind) notify("eroype: 外から見えるかを確かめられません（一覧を読めない）。投稿は続けています");
  if (w.warn && !w.stop) notify("eroype: 外から見えない投稿が出ました。続くと止めます");
  if (w.stop) {
    eroypeHidden = true;
    log(`[eroype] 外から見えない投稿が${w.streak}回続いたので、eroype への投稿をやめます（ディスコードは続けます）`);
    notify(`eroype: 外から見えない投稿が${w.streak}回続いたので止めました`);
  }
}

async function currentMessages() {
  if (CLOUD) {
    try {
      const fresh = await pullState(CLOUD);
      pause.observe(fresh.paused);
      // 止められていないのに文が使えないときだけ、失敗として手元の文で続ける
      if (fresh.problem && !fresh.paused) throw new Error(fresh.problem);
      if (!cloudOk) {
        cloudOk = true;
        log("クラウドから文を読めるようになりました");
      }
      if (fresh.messages && JSON.stringify(fresh.messages) !== JSON.stringify(messages)) {
        saveMessages(fresh.messages); // 手元にも控える（届かないときの代わり）
        messages = fresh.messages;
        log(`文が差し替わりました（クラウド・${fresh.messages.length}個）`);
      }
      return messages;
    } catch (e) {
      if (cloudOk) {
        cloudOk = false;
        log(`クラウドから文を読めません（${e.message}）。手元の文で続けます`);
      }
    }
  }
  try {
    const fresh = readMessages();
    if (JSON.stringify(fresh) !== JSON.stringify(messages)) {
      messages = fresh;
      log(`文が差し替わりました（${fresh.length}個）`);
    }
  } catch (e) {
    log(`config.json の文を読めないので、直前の文のまま続けます: ${e.message}`);
  }
  return messages;
}

// 画面に「Mac は動いている・最後の投稿はこれ・いま投稿できていない理由」を出すための報告。届かなくても投稿には影響しない。
// 止まる直前は待って送り切る（送り切る前に終わると、画面は「動いています」のまま残る）ので、Promise を返す
let lastReportAt = 0;
const problem = createProblem();
function reportStatus(force = false) {
  if (!CLOUD || (!force && Date.now() - lastReportAt < 2 * 60 * 1000)) return Promise.resolve();
  lastReportAt = Date.now();
  const last = postedLines().at(-1);
  return pushStatus(CLOUD, {
    lastPost: last ? { t: last.t, text: last.text } : null,
    today: todayCount(),
    paused: pause.paused,
    problem: problem.value,
  }).catch(() => {});
}
// 投稿できなかったことを、すぐ画面へ（止まるときは stopped: true で、送り切ってから止まる）
async function reportProblem(message, { stopped = false } = {}) {
  problem.fail(message, { stopped });
  await reportStatus(true);
}

// 画面で止められた（再開された）ことを、投稿の合間を待たずに知るため、一定の間隔で読み直す。
// 「今すぐ投稿できます」を待つ長い見張りの最中でも、「止まっています」の報告が遅れない。
if (CLOUD && !DRY) setInterval(() => currentMessages().catch(() => {}), PAUSE_POLL_MS).unref();

function loadIndex() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8")).index ?? 0;
  } catch {
    return 0;
  }
}

function postedLines() {
  if (!existsSync(POSTED)) return [];
  return readFileSync(POSTED, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function lastPostMs() {
  const last = postedLines().at(-1);
  return last ? new Date(last.t).getTime() : 0;
}

function todayCount() {
  const today = new Date().toLocaleDateString("ja-JP");
  return postedLines().filter((p) => new Date(p.t).toLocaleDateString("ja-JP") === today).length;
}

// つなぐのを待つ上限。時間切れを付けないと、固まった Chrome に当たったとき永久に返ってこない
// （2026-12-10 19:47 に「Chrome を起動します」のまま10分止まった。待ち受けには答えるのに接続には答えなかった）
const CONNECT_TIMEOUT_MS = 20000;

async function connect() {
  try {
    return await chromium.connectOverCDP(CDP, { timeout: CONNECT_TIMEOUT_MS });
  } catch (e) {
    // 待ち受けているのにつながらない＝Chrome が固まっている。開き直さないと、何度入れ替えても同じ Chrome に当たって止まる
    if (await portAlive(CONFIG.debugPort)) {
      log(`Chrome が応答しません（${e.message.split("\n")[0].slice(0, 80)}）。Chrome を開き直します`);
      if (!(await forceShutChrome(CONFIG.debugPort))) throw new Error("固まった Chrome を終わらせられません");
    }
  }
  log("Chrome を起動します");
  spawn(
    CHROME,
    chromeArgs({ port: CONFIG.debugPort, profile: PROFILE, url: CONFIG.url, headless: CONFIG.headless === true }),
    { detached: true, stdio: "ignore" },
  ).unref();
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    try {
      return await chromium.connectOverCDP(CDP, { timeout: CONNECT_TIMEOUT_MS });
    } catch {}
  }
  throw new Error("Chrome に接続できません");
}

// 連続で落ちた回数。投稿が1回成功するたびに 0 に戻す
let crashes = 0;

// ログインが切れたら、止まる前に自分でログインし直す（2026-11-26 本人「毎回切れたら、今の工程を覚えて実行して欲しい」）。
//   1. 少し待って開き直す … Chrome を立ち上げ直した直後は、ログインを読み込む前に確かめてしまい「切れた」と見えることがある
//      （11/26 19:25 はこれで止まり、起こし直すだけで戻った）
//   2. Discord の許可画面に送られていたら、確かめてから「認証」を押す（relogin.mjs。パスワードの画面・知らないアプリでは押さない）
// 1時間に1回まで（すぐまた切れるなら別の原因なので、今までどおり止まって知らせる）。
const boardGate = createReloginGate();
async function reloginBoard(page) {
  if (!boardGate.take()) return false;
  log(`ログインが切れているようです (${page.url()})。自分でログインし直します`);
  await sleep(10000);
  await page.goto(CONFIG.url, { waitUntil: "domcontentloaded" });
  if (new URL(page.url()).pathname === CREATE_PATH) return true;
  const r = await approveDiscordConsent(page, { log });
  if (r.status !== "approved") {
    log(`自分ではログインし直せませんでした: ${r.reason ?? `許可画面ではない (${page.url()})`}`);
    return false;
  }
  await page.goto(CONFIG.url, { waitUntil: "domcontentloaded" });
  return new URL(page.url()).pathname === CREATE_PATH;
}

async function run(browser) {
  const ctx = browser.contexts()[0];
  // eroype への投稿のあとは、同じタブが eroype.net に居る。つなぎ直したとき、そのタブも見つけて使い回す（タブが増えない）
  const page =
    ctx.pages().find((p) => !p.isClosed() && (p.url().includes("discord-ch.site") || p.url().includes("eroype.net") || p.url().includes("dissoku.net"))) ??
    (await ctx.newPage());
  page.on("dialog", (d) => {
    log(`ダイアログ: ${d.message()} → OK`);
    d.accept();
  });

  let index = loadIndex();
  let done = 0;
  let failures = 0;
  // 前回止められたままなら、画面の今の状態を確かめてから始める（再開されていれば、すぐ追いつく）
  if (CLOUD) await currentMessages();
  log(`開始 (${DRY ? "dry-run" : MAX === Infinity ? "連続" : `最大${MAX}回`}) 次の文: ${(index % messages.length) + 1}番`);

  while (true) {
    if (existsSync(STOP)) {
      log("STOP ファイルがあるので終了します");
      break;
    }
    if (done >= MAX) break;

    // 画面で止められているあいだは、ページも開かず待つ。STOP を見逃さないよう、短く区切って待つ
    if (pause.paused && !DRY) {
      reportStatus();
      await sleep(5000);
      continue;
    }

    if (CONFIG.dailyCap && todayCount() >= CONFIG.dailyCap) {
      log(`今日の上限 ${CONFIG.dailyCap} 件に達したので待ちます`);
      await sleep(5 * 60 * 1000);
      continue;
    }

    // 投稿のタイミングは画面の表示で決める。この最短間隔は、表示の読み違いで
    // 連投してしまわないための保険と、本人が投稿を減らしたいときの間隔（サイト側の冷却は10分）
    // 「今回だけ」の印に間隔があれば、その間だけそちらを使う（../awake.mjs）
    const waitMs = lastPostMs() + intervalNow(join(HERE, "AWAKE"), CONFIG.minGapSeconds) * 1000 - Date.now();
    if (waitMs > 0 && !DRY) {
      // 待っている間も10分ごとに報告する。間隔を30分にすると無報告が20分を超え、
      // 画面が「Mac から応答がありません」と誤って出すため（2026-12-24）
      if (Date.now() - lastReportAt >= 10 * 60 * 1000) reportStatus();
      await sleep(Math.min(waitMs, 5000));
      continue;
    }

    await page.goto(CONFIG.url, { waitUntil: "domcontentloaded" });
    const loadedAt = Date.now();
    reportStatus();
    if (new URL(page.url()).pathname !== CREATE_PATH && (await reloginBoard(page))) {
      log("ログインし直しました。続けます");
      notify("ログインが切れたので、自動でログインし直しました");
    }
    if (new URL(page.url()).pathname !== CREATE_PATH) {
      log(`ログインが切れています (${page.url()})。Chrome 窓でログインし直してください`);
      notify("ログインが切れました。Chrome 窓でログインし直してください");
      await reportProblem("ログインが切れて止まりました。Mac の専用 Chrome でログインし直してください", { stopped: true });
      process.exitCode = 2;
      break;
    }

    const isPostable = () =>
      page
        .getByText("今すぐ投稿できます")
        .first()
        .waitFor({ state: "visible", timeout: 4000 })
        .then(() => true, () => false);

    if (!(await isPostable())) {
      // 「投稿可能まであと○分○秒」の表示が「今すぐ投稿できます」に変わるのを画面で見張る
      const status = await page
        .locator("#post-submit")
        .evaluate((b) => b.parentElement?.parentElement?.innerText.replace(/\s+/g, " ").slice(-100) ?? "")
        .catch(() => "");
      log(`見張り中: ${status}`);
      const changed = await page
        .waitForFunction(() => document.body.innerText.includes("今すぐ投稿できます"), null, {
          polling: 500,
          timeout: CONFIG.rewatchSeconds * 1000,
        })
        .then(() => true, () => false);
      if (!changed) continue; // 変わらないまま時間が来た → 読み直して見直す（表示が止まっている場合の保険）
      if (Date.now() - loadedAt > CONFIG.tokenMaxAgeSeconds * 1000) {
        log("合図が出ました。認証の値が古いので読み直してから投稿します");
        continue;
      }
      log("合図が出ました（今すぐ投稿できます）");
    }

    // Cloudflare の認証が終わるのを待つ。通らなければ通知して、手で押してもらう
    const tokenReady = () =>
      page.waitForFunction(
        () => document.querySelector('input[name="cf-turnstile-response"]')?.value,
        null,
        { timeout: 30000 },
      );
    try {
      await tokenReady();
    } catch {
      log("Cloudflare の認証が通っていません。Chrome 窓でチェックを押してください");
      notify("Cloudflare の認証を手で押してください");
      await reportProblem("Cloudflare の確認で待っています。Mac の専用 Chrome でチェックを押してください");
      try {
        await page.waitForFunction(
          () => document.querySelector('input[name="cf-turnstile-response"]')?.value,
          null,
          { timeout: 10 * 60 * 1000 },
        );
      } catch {
        continue;
      }
    }

    await page.waitForTimeout(1500); // 認証の表示が「成功」に変わるのを待つ

    // 投稿の直前に、画面の状態を読み直す。見張りの途中で止められていたら、ここで見送る
    const current = await currentMessages();
    if (pause.paused && !DRY) {
      log("画面で止められているので、この投稿は見送ります");
      continue;
    }
    const text = current[index % current.length];
    await page.locator("#message").fill(text);

    if (DRY) {
      const typed = await page.locator("#message").inputValue();
      await page.screenshot({ path: join(LOGS, "dry-run.png") });
      log(`dry-run: 入力まで確認 (入力値${typed === text ? "一致" : "不一致"}) → 送信せず終了`);
      await page.locator("#message").fill("");
      break;
    }

    const submit = page.locator("#post-submit");
    let resp;
    try {
      [resp] = await Promise.all([
        page.waitForResponse(
          (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/store",
          { timeout: 30000 },
        ),
        submit.click({ timeout: 10000 }).catch(() => submit.evaluate((b) => b.click())),
      ]);
      await page.waitForLoadState("domcontentloaded");
    } catch (e) {
      failures++;
      log(`送信の結果が確認できません (${failures}回目): ${e.message.split("\n")[0]}`);
      await reportProblem(`送信の結果が確認できません: ${e.message}`, { stopped: failures >= 3 });
      if (failures >= 3) {
        notify("送信が3回続けて確認できず止まりました");
        process.exitCode = 1;
        break;
      }
      continue;
    }

    const status = resp.status();
    if (status >= 400) {
      failures++;
      log(`送信が拒否されました: HTTP ${status} (${failures}回目)`);
      await reportProblem(`送信が拒否されました（HTTP ${status}）`, { stopped: status === 403 || status === 429 || failures >= 3 });
      // 403/429 は制限がかかっている可能性。続けず止める
      if (status === 403 || status === 429 || failures >= 3) {
        notify(`投稿が拒否されました (HTTP ${status})。止めました`);
        process.exitCode = 1;
        break;
      }
      continue;
    }

    // HTTP 200 だけでは入力エラーの画面も区別できないので、成功の表示で確かめる
    const succeeded = await page
      .getByText("投稿が成功しました")
      .first()
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true, () => false);
    if (!succeeded) {
      failures++;
      log(`HTTP ${status} だが成功の表示が出ていません (${failures}回目): ${page.url()}`);
      await reportProblem("送ったが「投稿が成功しました」が出ません", { stopped: failures >= 3 });
      if (failures >= 3) {
        notify("成功の表示が3回続けて出ず止まりました");
        process.exitCode = 1;
        break;
      }
      continue;
    }

    failures = 0;
    crashes = 0;
    done++;
    index++;
    writeFileSync(STATE, JSON.stringify({ index }));
    appendFileSync(
      POSTED,
      JSON.stringify({ t: new Date().toISOString(), text: text.replace(/\n/g, " / "), status, url: page.url() }) + "\n",
    );
    log(`投稿しました (HTTP ${status}, 今日${todayCount()}件目): ${text.replace(/\n/g, " / ")} → ${page.url()}`);
    problem.clear(); // 直ったことも、次の報告（すぐ下）で画面へ
    reportStatus(true);

    // 外から見えているかを、掲示板の流れが速いうち（直後）に確かめる
    await checkExternally(text);

    // 同じ文を eroype.net にも。うまくいかなくても、ここでは何も起きない（ディスコードの周回はそのまま続く）
    if (!eroypeHidden) {
      const posted = await eroype.postTogether(page, text);
      if (posted?.status === "posted") await checkEroypeExternally(text);
    }
    // ディス速にも（同じ文を入れ替えて、アップ）
    await dissoku.postTogether(page, text);
  }

  log("終了");
}

async function main() {
  const browser = await connect();
  try {
    await run(browser);
  } finally {
    await browser.close().catch(() => {}); // 接続を切るだけ。Chrome 本体は開いたまま
  }
}

// タブが閉じられたなどで落ちても、つなぎ直してやり直す。投稿に成功しないまま
// 5回続けて落ちたら、通知して止まる（直らない故障で回り続けないため）
while (true) {
  try {
    await main();
    break;
  } catch (e) {
    crashes++;
    log(`エラー: ${e.message.split("\n")[0]} (${crashes}回目)`);
    await reportProblem(crashes >= 5 ? `エラーが続いて止まりました: ${e.message}` : `エラー: ${e.message}`, { stopped: crashes >= 5 });
    if (crashes >= 5) {
      notify(`エラーが続いて止まりました: ${e.message.slice(0, 50)}`);
      process.exit(1);
    }
    await sleep(5000);
  }
}
