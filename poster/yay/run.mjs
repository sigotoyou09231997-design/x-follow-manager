// yay.space の連続運転: 一定間隔ごとに、各場所で「前の自分の投稿を消す → 新しく投稿する」を繰り返す。
//
//   caffeinate -i node run.mjs          … 連続運転（Mac をスリープさせない）
//   node run.mjs --cycles 2 --targets timeline --interval 60 --cleanup   … 動作確認用（有限回で終わる）
// 止めるとき: Ctrl-C、またはこのフォルダに STOP という名前のファイルを作る（いまの周回が終わってから止まる）。
//   アプリの「自動投稿」タブの「投稿を止める」なら、プロセスは動いたまま投稿だけを見合わせる（再開もそこから）。
//   周回の途中で止められたら、そこで打ち切る（いま出ている投稿は、消さずにそのまま残す）。
//
// 安全のため:
//   ・消すのは、この道具が投稿して logs/posted.jsonl に番号を残した投稿だけ（手で投稿した分は触らない）
//   ・前の投稿を消せなかった場所には、新しく投稿しない（同じ場所に何件も積み上がらないように）
//   ・ログイン切れ・HTTP 403/429・「投稿できませんでした」の連続・3回続けての失敗では、止まって通知する
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { connect, createPost, deletePost, forceShutChrome, listJoinedGroups, loggedOutNow, openTarget, parkPage, postState, reloginYay, selfId, usedSelfFallback, waitForCard } from "./yay.mjs";
import { loginRefreshDue, readLoginAt, writeLoginAt } from "./login-clock.mjs";
import { backoffMs, isTransient, nextStep, shouldGiveUp } from "./failure.mjs";
import { append, pending, stats } from "./ledger.mjs";
import { guardAccount, readId } from "../account-guard.mjs";
import { checkVisible, createVisibilityWatch } from "./visibility.mjs";
import { engagementRow, readEngagement } from "./engagement.mjs";
import { appendSnapshot, diffChats, dueForSnapshot, lastSnapshot, readChats } from "./chats.mjs";
import { pickCycleTargets } from "./rotation.mjs";
import { pickTargets } from "./targets.mjs";
import { loadCloud, pullState, pushStatus } from "./cloud.mjs";
import { createPauseTracker } from "../pause-state.mjs";
import { intervalNow } from "../awake.mjs";
import { acquireLock, keepAwake } from "./single-instance.mjs";
import { holdAfterReboot } from "../boot-guard.mjs";
import { createProblem } from "../problem.mjs";
import { createReloginGate } from "../relogin.mjs";
import { hungPattern, withDeadline } from "../deadline.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOGS = join(HERE, "logs");
const LEDGER = join(LOGS, "posted.jsonl");
const CHATS = join(LOGS, "chats.jsonl"); // チャット一覧の定期記録（分析用。analyze-chats.mjs で集計）
const CHAT_EVERY_MS = 30 * 60 * 1000;
const ENGAGEMENT = join(LOGS, "engagement.jsonl"); // 消す直前に読んだ反応（分析用。analyze-engagement.mjs で集計）
const STOP = join(HERE, "STOP");
const LOCK = join(LOGS, "run.pid");
const LOGIN_AT = join(LOGS, "login.json"); // 最後にログインし直した時刻（24時間で切れる前に入り直すため。login-clock.mjs）
mkdirSync(LOGS, { recursive: true });

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const config = () => JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
// 投稿先: config.json の targets が "auto"（既定）なら、周回の頭ごとに「参加中のサークル」を読み直して決める
// （新しく入ったサークルも次の周回から対象になる）。番号を並べた配列か --targets で渡したときは、その固定の一覧。
const FIXED_TARGETS = arg("--targets")?.split(",") ?? (Array.isArray(config().targets) ? config().targets : null);
const AUTO = !FIXED_TARGETS;
let TARGETS = FIXED_TARGETS ?? ["timeline"]; // auto のときは、最初の周回の頭で参加中のサークルを足す
const INTERVAL = Number(arg("--interval") ?? config().intervalSeconds ?? 300);
const CYCLES = Number(arg("--cycles") ?? Infinity);
const CLEANUP = args.includes("--cleanup"); // 動作確認用: 終わるときに、最後の投稿も消す

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => {
  const line = `[${new Date().toLocaleString("ja-JP", { hour12: false })}] ${m}`;
  console.log(line);
  appendFileSync(join(LOGS, "run.log"), line + "\n");
};
const notify = (msg) => execFile("osascript", ["-e", `display notification "${msg}" with title "yay自動投稿"`], () => {});

// Mac を再起動した直後は、勝手に再開せず止めたままにする（再開は bash launchd.sh restart）
if (holdAfterReboot({ seenFile: join(LOGS, "boot-seen.txt"), stopFile: STOP })) {
  log("Mac が再起動されたので、STOP を置いて止めたままにします（再開: bash launchd.sh restart）");
  process.exit(0);
}

// 二重起動の防止と、スリープ防止
acquireLock(LOCK, "run.mjs");
keepAwake();

class Fatal extends Error {}

// 前の投稿を消す。消えたことは「投稿そのもののページ（404）」で確かめてから記録する。
// 一覧に出てこないだけでは、消えたとは見なさない（2026-10-06 に、一覧が読めなかっただけの投稿を
// 「消えた」と早合点して記録を閉じ、2件が数時間残った。その反省）
async function removePrevious(page, target) {
  for (const prev of pending(LEDGER, target)) {
    let inList = true;
    try {
      await waitForCard(page, target, prev.id, 45000);
    } catch {
      inList = false;
    }
    if (!inList) {
      const state = await postState(page, target, prev.id); // 確認できなければここで投げる（新しく投稿しない）
      if (state === "deleted") {
        append(LEDGER, { target, id: prev.id, deleted: true, note: "投稿のページが404（すでに消えている）" });
        log(`前の投稿はすでに消えていました (${target}) ${prev.id}`);
        continue;
      }
      log(`一覧には出ませんが、投稿はまだあります。投稿のページから消します (${target}) ${prev.id}`);
    }
    // 消す直前に、この投稿に付いた反応（いいね・返信・通報）を記録する。分析用で、読めなくても消す流れは止めない
    const metrics = await readEngagement(prev.id);
    if (metrics) append(ENGAGEMENT, engagementRow({ prev, metrics }));
    await deletePost(page, prev.id); // 一覧のカード、または開いている投稿のページのカードから消す
    if ((await postState(page, target, prev.id)) !== "deleted") throw new Error(`削除したのに残っています (${prev.id})`);
    append(LEDGER, { target, id: prev.id, deleted: true });
    log(`消しました (${target}) ${prev.id}`);
  }
}

// 投稿する文は、周回の頭で読み直す（編集画面で保存した文が、次の周回から使われる）。
//   クラウドの設定があれば、クラウドが正。取れたら config.json の text にも控え、届かないときはその控えで続ける。
//   クラウドの設定が無ければ、config.json の text をそのまま読む。
const CLOUD = loadCloud(config());
let currentText = config().text;
let cloudOk = true; // 直前の取得が成功したか。切り替わったときだけ記録する（毎回だと run.log が埋まる）

// アプリの「投稿を止める」。止められているあいだは、プロセスは動いたまま、投稿だけを見合わせる。
//   画面の状態が読めなかったときは、最後に分かっていた状態のまま（止めたはずが、通信の失敗で再開しない）。
//   その状態は logs/paused.json に控えるので、Mac を再起動した直後に通信がつながっていなくても、止めたまま始まる。
const PAUSE_POLL_MS = 3 * 60 * 1000; // 2026-11-12: 15秒→60秒、2026-11-28: 60秒→3分。Vercel 無料枠の CPU 時間(4時間)を超えないため(使用量の9割がこの確認)
const pause = createPauseTracker({
  file: CLOUD ? join(LOGS, "paused.json") : null,
  onChange: (paused) => {
    log(paused ? "画面で止められました。投稿を見合わせます" : "画面で再開されました。投稿を再開します");
    reportStatus(); // 画面が「Mac が受け取った」と分かるように、すぐ知らせる
  },
});

function saveLocalText(text) {
  const file = join(HERE, "config.json");
  const next = { ...config(), text };
  writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

async function refreshText() {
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
      if (fresh.text && fresh.text !== currentText) {
        saveLocalText(fresh.text); // 手元にも控える
        currentText = fresh.text;
        log(`文が差し替わりました（クラウド）: ${fresh.text.replace(/\n/g, " / ")}`);
      }
      return;
    } catch (e) {
      if (cloudOk) {
        cloudOk = false;
        log(`クラウドから文を読めません（${e.message}）。手元の文で続けます`);
      }
    }
  }
  const local = config().text;
  if (typeof local === "string" && local.trim() && local !== currentText) {
    currentText = local;
    log(`文が差し替わりました（config.json）: ${local.replace(/\n/g, " / ")}`);
  }
}

// 画面に「Mac は動いている・最後の投稿はこれ・いま投稿できていない理由」を出すための報告。届かなくても投稿には影響しない。
// 止まる直前は待って送り切る（送り切る前に終わると、画面は「動いています」のまま残る）ので、Promise を返す
const problem = createProblem();
function reportStatus() {
  if (!CLOUD) return Promise.resolve();
  return pushStatus(CLOUD, { ...stats(LEDGER), paused: pause.paused, problem: problem.value }).catch(() => {});
}

// 画面で止められた（再開された）ことを、周回の途中や待ち時間にも早く知るため、一定の間隔で印だけ読み直す。
// 文は読み直さない（文の切り替えは、これまでどおり周回の頭だけ）。
if (CLOUD) {
  setInterval(() => {
    pullState(CLOUD)
      .then((state) => pause.observe(state.paused))
      .catch(() => {}); // 読めなければ、最後に分かっていた状態のまま
  }, PAUSE_POLL_MS).unref();
}

// 周回の頭で、投稿先（タイムライン＋参加中のサークル）を読み直す。
//   ・読めなかったときは、前に読めた一覧で続ける（読めない原因は、ログイン切れなら投稿のほうで止まる）
//   ・一覧が突然空になったときは、読み違いとみなして前の一覧で続ける
//   ・入れない決め（名前の「ショタ」「ロリ」など）は targets.mjs。除外したサークルは、理由と一緒にログへ出す
const TARGETS_FILE = join(LOGS, "targets.json");
let lastGood = null; // 前回うまく決められた投稿先 { targets, excluded }
let listOk = true; // 直前の読み込みが成功したか。切り替わったときだけ記録する

function readSavedTargets() {
  try {
    const saved = JSON.parse(readFileSync(TARGETS_FILE, "utf8"));
    return Array.isArray(saved.targets) && saved.targets[0] === "timeline" ? saved : null;
  } catch {
    return null;
  }
}

const groupsOf = (targets) => targets.filter((t) => t !== "timeline");

async function refreshTargets() {
  if (!AUTO) return;
  try {
    const joined = await listJoinedGroups(page);
    if (joined.length === 0 && groupsOf(lastGood?.targets ?? []).length > 0) throw new Error("参加中のサークルが0件と返ってきました（読み違いの可能性）");
    const picked = pickTargets(joined, config());
    const before = groupsOf(lastGood?.targets ?? TARGETS);
    const after = groupsOf(picked.targets);
    if (!lastGood) {
      log(`投稿先を参加中のサークルから決めました: タイムライン + ${after.length}サークル (${after.join(", ")})`);
    } else {
      const added = after.filter((t) => !before.includes(t));
      const removed = before.filter((t) => !after.includes(t));
      if (added.length || removed.length) log(`参加中のサークルが変わりました: 追加 [${added.join(", ")}] / 外れた [${removed.join(", ")}]`);
    }
    // 除外したものは、変わったときだけ理由つきで記録する（毎周回だと run.log が埋まる）
    const sig = (x) => JSON.stringify([x.excluded.map((e) => e.id), x.truncated]);
    if (!lastGood || sig(lastGood) !== sig(picked)) {
      for (const e of picked.excluded) log(`投稿しないサークル: ${e.id} 「${e.name}」（${e.reason}）`);
      if (picked.truncated > 0) {
        log(`サークルが多いため、上限で${picked.truncated}件は対象にしていません（config.json の maxGroups）`);
        notify(`サークルが多いため${picked.truncated}件は投稿していません`);
      }
    }
    if (!listOk) {
      listOk = true;
      log("参加中のサークルを読めるようになりました");
    }
    lastGood = picked;
    TARGETS = picked.targets;
    writeFileSync(TARGETS_FILE, JSON.stringify({ t: new Date().toISOString(), ...picked }, null, 2) + "\n");
  } catch (e) {
    if (listOk) {
      listOk = false;
      log(`参加中のサークルを読めません（${e.message.split("\n")[0]}）。前の一覧で続けます`);
    }
    if (!lastGood) {
      // 起動してすぐ読めなかったとき: 前に決めた一覧が残っていればそれで、無ければタイムラインだけで続ける
      const saved = readSavedTargets();
      if (saved) {
        lastGood = saved;
        TARGETS = saved.targets;
      }
    }
  }
}

// 同じサークルが3周続けて失敗したら、約1時間（12周）飛ばす。投稿できない設定のサークル（承認制など）が
// 毎周回の失敗を積み上げて、ほかの場所まで巻き込んで止めるのを防ぐ。タイムラインは飛ばさない
const badRounds = new Map();
const skipUntil = new Map();
const SKIP_AFTER = 3;
const SKIP_CYCLES = 12;

// 外から見えない投稿が続いたら止める（3回続き。見えた回があれば数え直す）
const visibilityWatch = createVisibilityWatch({ limit: 3 });

// チャット一覧を30分に1回記録する。周回の最後（画面を空にしたあと）にだけ呼ぶ＝投稿・削除とぶつからない。
// 読めなくても、記録を飛ばすだけで投稿は止めない。
async function snapshotChatsIfDue(page) {
  try {
    if (existsSync(STOP) || pause.paused) return;
    const prev = lastSnapshot(CHATS);
    if (!dueForSnapshot(prev, CHAT_EVERY_MS)) return;
    const snap = await readChats(page);
    if (!snap) { log("チャット一覧を読めませんでした（今回の記録は飛ばします）"); return; }
    appendSnapshot(CHATS, snap);
    const d = diffChats(prev, snap);
    log(`チャット記録: 会話${snap.rooms.length}件 / リクエスト${snap.requests ?? "?"}件${d.first ? "（最初の記録）" : ` / 新しい会話${d.newRooms}・相手から新着${d.incoming}`}`);
  } catch {
    // 記録は分析用。ここで失敗しても投稿は続ける
  } finally {
    await parkPage(page);
  }
}

async function cycleTarget(page, target) {
  await removePrevious(page, target);
  await openTarget(page, target);
  const text = currentText;
  const made = await createPost(page, text, { target });
  append(LEDGER, { target, id: made.id, text }); // 投稿した直後に、消すための記録を残す
  log(`投稿しました (${target}) ${made.id}`);
  // 外（ログインしていない人）から、サークルの一覧に載って見えているかを確かめる。自分の画面では必ず見えるので、
  // 制限されて誰にも見えなくなっても気づけない（2026-11-03 に前のアカウントで起きた）。確かめられない（unknown）ときは数えない
  const seen = await checkVisible({ target, postId: made.id });
  const watch = visibilityWatch.record(seen);
  if (seen !== "unknown") log(`外から見えるか (${target}): ${seen === "visible" ? "見えます" : "見えません"}${watch.streak > 0 ? `（見えない${watch.streak}回続き）` : ""}`);
  // Mac の通知で知らせる。見えない投稿が出はじめた最初の1回と、確かめられない状態が続いたとき（止まるときは、止まった通知が別に出る）
  if (watch.warn && !watch.stop) notify(`外から見えない投稿が出ました（${target}）。続くと止めます`);
  if (watch.blind) notify("外から見えるかを確かめられません（Yayの一覧を読めない）。投稿は続けています");
  if (watch.stop) {
    throw new Error(`外から見えません（${watch.streak}回続けて、サークルの一覧に載っていません）。制限されている可能性があります`);
  }
}

const fatalPattern = /ログインが切れ|HTTP (403|429)|自分の投稿ではない|外から見えません/;
// 専用 Chrome のウインドウ／タブを閉じられた・Chrome を終了された、というときのエラー
const closedPattern = /has been closed|Target closed|Target page|Browser has been closed|Connection closed|disconnected|Session closed|ECONNREFUSED|Browser context management|Chrome に接続できません/i;
let failures = 0;
// 一時的な不調（時間切れ・サーバーの答えが無い 等。failure.mjs）の連続。ほんとうの失敗(failures)とは別に数え、
// すぐには止まらず、待って続ける。transientSince は、不調が途切れず続き始めた時刻（直れば null に戻す）
let transientStreak = 0;
let transientSince = null;
let cycles = 0;
let rotationOffset = 0; // サークルを順番に回すときの、次の始まり位置
let { browser, page } = await connect();
page.on("dialog", (d) => d.accept());

// 1つの投稿先（前の投稿を消す→開く→投稿→外から見えるか）にかけてよい時間。ふだんは長くても3〜4分
// （待ちの上限の合計）。これを過ぎたら Chrome が固まったと見なす（2026-12-01 に、固まったタブを6時間待ち続けた）
const TARGET_LIMIT_MS = 10 * 60 * 1000;
// 周回の後始末（空のページに戻す・チャットの記録）と、起動時の確認にかけてよい時間
const CHORE_LIMIT_MS = 5 * 60 * 1000;

// 固まった Chrome を終わらせて、新しく起動し直してつなぐ。プロフィール（ログイン）はそのまま残る。
// つなぎ直すだけ（reattach）では、同じ Chrome の固まったタブにまた当たるので、Chrome ごと開き直す
async function reopenChrome(reason) {
  log(`Chrome が固まったようです（${reason}）。Chrome を開き直します`);
  await withDeadline(browser.close(), 10_000, "接続を閉じる").catch(() => {});
  await forceShutChrome();
  ({ browser, page } = await connect());
  page.on("dialog", (d) => d.accept());
}

// 画面（ウインドウ／タブ）が閉じられたら、つなぎ直す。Chrome ごと終了されていれば、connect() が起動し直す
async function reattach(reason) {
  log(`Chrome の画面が閉じられたようです（${reason}）。つなぎ直します`);
  await browser.close().catch(() => {});
  ({ browser, page } = await connect());
  page.on("dialog", (d) => d.accept());
  await openTarget(page, TARGETS[0]);
}
// ログインが切れたら、止まる前に1回だけ自分でログインし直す（2026-11-26 本人「毎回切れたら、今の工程を覚えて実行して欲しい」）。
// Yay のログインは約24時間で切れることがあり（11/25 21時→11/26 20:57）、そのたびに止まって本人を待っていた。
// 1時間に1回まで。ログインし直してもすぐまた切れるなら、制限やパスワード変更など別の原因なので、今までどおり止まって知らせる。
const reloginGate = createReloginGate();
// 24時間前の自分からの入り直しは、別の枠にする。同じ枠だと、その入り直しが失敗したとき、切れたあとの入り直しが
// 「1時間に1回まで」で断られて止まる（2026-12-15 23:20 に失敗 → 23:23 に切れて「試さない」で止まった）
const refreshGate = createReloginGate();
async function tryRelogin(msg) {
  if (!/ログインが切れ/.test(msg) || !reloginGate.take()) return { ok: false, reason: "（試さない）" };
  log(`ログインが切れています。自分でログインし直します（数十秒だけ Chrome の窓が出ます）`);
  return relogin({ force: false, done: "Yay のログインが切れたので、自動でログインし直しました" });
}
// 24時間で切れる前に、周回と周回のあいだで自分から入り直す（切れてから気づくまでの数分と、その周回の残りの投稿が抜けていた。
// 2026-12-08 はタイムラインが30分空いた）。失敗しても止まらない（切れたら、今までどおり上の tryRelogin が入り直す）
async function refreshLoginIfDue() {
  if (!loginRefreshDue({ loginAt: readLoginAt(LOGIN_AT), now: Date.now(), cycleMs: INTERVAL * 1000 })) return;
  if (!refreshGate.take()) return;
  log("ログインが24時間で切れる前に、ログインし直します（数十秒だけ Chrome の窓が出ます）");
  await relogin({ force: true, done: null });
}
// Google が本人確認（パスキー）を求めたときは、止まらずに窓を出して待つ（2026-12-13 本人「ログイン切れたら、毎回そっちでログインするようにして」）。
// パスキー（Touch ID）は本人にしか通せないので、そこだけを待ち、通ったら自分で続きへ進む。待つ間は画面へ理由を出し、1時間ごとに知らせ直す。
const USER_VERIFY_WAIT_MS = 12 * 60 * 60 * 1000;
const NEED_USER_MSG = "Google の本人確認が要ります。Mac に出ている Yay の窓で、パスキー（Touch ID）を通してください";
async function relogin({ force, done }) {
  let lastReport = 0;
  let lastNotify = 0;
  const r = await reloginYay({
    log,
    force,
    userWaitMs: USER_VERIFY_WAIT_MS,
    stopReason: () => (existsSync(STOP) ? "待っている間に止められました" : null),
    onNeedUser: (reason) => {
      log(`${reason}。Chrome の窓を出したまま、本人が通すのを待ちます（最長${Math.round(USER_VERIFY_WAIT_MS / 3600000)}時間）`);
      problem.fail(NEED_USER_MSG);
      notify(NEED_USER_MSG);
      lastReport = lastNotify = Date.now();
      return reportStatus();
    },
    onWait: () => {
      const now = Date.now();
      if (now - lastReport >= 60_000) {
        lastReport = now;
        reportStatus(); // 待っている間も、画面が「Mac から応答がありません」にならないように
      }
      if (now - lastNotify >= 60 * 60_000) {
        lastNotify = now;
        notify(NEED_USER_MSG);
      }
    },
  });
  if (!r.ok) {
    log(`自分ではログインし直せませんでした: ${r.reason}`);
  } else {
    writeLoginAt(LOGIN_AT, Date.now());
    log(r.byUser ? "本人確認が通り、ログインできました。続けます" : "ログインし直しました。続けます");
    if (r.byUser) {
      notify("Yay にログインできました。投稿を続けます");
      if (problem.clear()) reportStatus(); // 「本人確認が要ります」の表示を、次の投稿を待たずに消す
    } else if (done) notify(done);
  }
  // 失敗しても、reloginYay が Chrome を閉じているので、つなぎ直しておく（つながないと次の操作が全部「閉じられた」で落ちる）
  await browser.close().catch(() => {});
  ({ browser, page } = await connect());
  page.on("dialog", (d) => d.accept());
  return r;
}
// 起動の直後にサイトや Mac が重くて時間切れになっただけで止まらないよう、一時的な不調なら少し待って数回やり直す
// （2026-10-12 16:19 の再起動は、1回目の確認だけで2分かかった）
for (let attempt = 1; ; attempt++) {
  try {
    await withDeadline(openTarget(page, TARGETS[0]), CHORE_LIMIT_MS, "起動時の確認");
    // 自分のユーザー番号を、作りの揃った一覧の画面で先に読んで覚えておく。回数制限で読めないときは、前回覚えた番号を使う
    const knownId = readId(join(LOGS, "account.json"));
    const me = await withDeadline(selfId(page, { fallback: knownId }), CHORE_LIMIT_MS, "自分の番号の読み取り");
    if (usedSelfFallback()) log("自分の番号を画面から読めなかったので、前回覚えた番号を使います（Yay の回数制限の可能性）");
    // アカウントを入れ替えていたら、前のアカウントの「消すための控え」は取り分ける（別のアカウントの投稿を消しに行って止まらないように）
    const swapped = guardAccount({ idFile: join(LOGS, "account.json"), ledgerFile: LEDGER, id: me });
    if (swapped.switched) log(`アカウントが替わっています（${swapped.from} → ${me}）。前の控えは ${swapped.archived} に取り分けました`);
    break;
  } catch (e) {
    const msg = e.message.split("\n")[0];
    if ((await tryRelogin(msg)).ok) continue;
    if (attempt < 4 && !fatalPattern.test(msg) && isTransient(msg)) {
      log(`起動時の確認が遅れています（${attempt}回目）: ${msg}。少し待ってやり直します`);
      await sleep(backoffMs(attempt));
      // 投稿役を入れ替えても、前から動いている Chrome につなぎ直すので、そこで固まったタブがあると何度やっても開けない
      // （2026-12-01 18:31）。2回続けて開けなければ、Chrome ごと開き直す。1回だけならただ遅いことが多いので待つだけ
      if (attempt >= 2) await reopenChrome(msg.slice(0, 60)).catch((e) => log(`Chrome を開き直せませんでした: ${e.message.split("\n")[0]}`));
      continue;
    }
    log(`止まります: 起動時の確認に失敗: ${msg}`);
    notify(`起動できません: ${e.message.slice(0, 60)}`);
    problem.fail(`起動できずに止まりました: ${msg}`, { stopped: true });
    await reportStatus();
    await browser.close().catch(() => {});
    process.exit(1);
  }
}

// 待ち時間。1秒ごとに STOP と「画面で止めた」を見て、止められたらすぐ切り上げる
async function patientSleep(ms) {
  for (let i = 0; i < ms / 1000 && !existsSync(STOP) && !pause.paused; i++) await sleep(1000);
}
log(`開始: ${AUTO ? "タイムライン + 参加中のサークル（周回ごとに読み直し）" : TARGETS.join(", ")} / ${INTERVAL}秒ごと${CYCLES === Infinity ? "" : ` / ${CYCLES}周で終了`}`);

try {
  while (cycles < CYCLES) {
    const started = Date.now();
    await refreshText();
    // 画面で止められているあいだは、ブラウザにも触れずに待つ（周回には数えない）。
    // STOP を見逃さないよう、1秒ずつ区切って待つ。
    if (pause.paused) {
      if (existsSync(STOP)) {
        log("STOP ファイルがあるので止めます");
        break;
      }
      reportStatus();
      await parkPage(page); // 止めている間も画面を開きっぱなしにしない（CPU とメモリが居座る）
      for (let i = 0; i < PAUSE_POLL_MS / 1000 && !existsSync(STOP); i++) await sleep(1000);
      continue;
    }
    await refreshTargets();
    reportStatus();
    // 1周に出すサークルの数（config.json の perCycle）。決めてあれば、サークルを順番に回して通信を減らす
    const turn = pickCycleTargets(TARGETS, config().perCycle, rotationOffset);
    rotationOffset = turn.nextOffset;
    if (turn.picked.length < TARGETS.length) log(`この周回: ${groupsOf(turn.picked).length}サークル（全${groupsOf(TARGETS).length}）+ タイムライン`);
    for (const target of turn.picked) {
      if (existsSync(STOP)) break;
      // 周回の途中で止められたら、そこで打ち切る。いま出ている投稿は消さず、そのまま残す
      if (pause.paused) {
        log("画面で止められたので、この周回を途中で打ち切ります");
        break;
      }
      if ((skipUntil.get(target) ?? 0) > cycles) continue;
      try {
        try {
          await withDeadline(cycleTarget(page, target), TARGET_LIMIT_MS, `(${target}) の投稿`);
        } catch (e) {
          const reason = e.message.split("\n")[0].slice(0, 60);
          if (hungPattern.test(e.message)) await reopenChrome(reason);
          else if (closedPattern.test(e.message)) await reattach(reason);
          else throw e;
          // 1回だけやり直す（前の投稿は、記録にあるものとして消してから投稿する）
          await withDeadline(cycleTarget(page, target), TARGET_LIMIT_MS, `(${target}) の投稿`);
        }
        failures = 0;
        transientStreak = 0;
        transientSince = null;
        badRounds.delete(target);
        if (problem.clear()) reportStatus(); // 直ったことを、次の周回の報告を待たずに画面へ
      } catch (e) {
        let msg = e.message.split("\n")[0];
        // 時間切れに見えても、ログインが切れているだけのことがある（2026-12-08 23:23 は、切れた直後の失敗を一時的な不調と
        // 数えて、気づいてログインし直すまで約6分、投稿先を2つ取りこぼした）。一時的な不調と数える前に、画面で確かめる
        if (!/ログインが切れ/.test(msg) && isTransient(msg)) {
          const out = await withDeadline(loggedOutNow(page), 15_000, "ログイン切れの確認").catch(() => false);
          if (out) msg = `ログインが切れています (${msg.slice(0, 60)})`;
        }
        // 一時的な不調（時間切れ・サーバーの答えが無い 等）は、止まらずに待って続ける。ログイン切れ・403/429 は別（すぐ止まる）。
        // この投稿先だけの問題とは限らないので、「3周続けて失敗した投稿先はお休み」にも数えない
        if (!fatalPattern.test(msg) && isTransient(msg)) {
          transientStreak++;
          transientSince ??= Date.now();
          log(`失敗 (${target}) 一時的な不調${transientStreak}回目: ${msg}`);
          problem.fail(msg);
          reportStatus();
          if (shouldGiveUp(transientSince, Date.now())) {
            throw new Fatal(`${Math.round((Date.now() - transientSince) / 60000)}分間、不調が続いています: ${msg}`);
          }
          const step = nextStep(transientStreak);
          if (step.waitMs) await patientSleep(step.waitMs);
          if (step.action === "skip-rest") {
            log("不調が続いているので、この周回の残りは見送ります。次の周回でまた試します");
            break;
          }
          continue;
        }
        const again = await tryRelogin(msg);
        // 本人確認が済まないまま時間切れ・中止になったら、止まる理由にそれを書く（「ログインが切れています」だけでは何をすればよいか分からない）
        if (!again.ok && again.needsUser) msg = `ログインが切れています。${NEED_USER_MSG}（${again.reason}）`;
        if (again.ok) {
          // ログインし直せたら、この投稿先をすぐ出し直す（前は次の周回へ回していて、その投稿先が1周ぶん＝15分空いた。
          // 2026-12-08 のタイムライン）。前の投稿は記録にあるので、消してから出す。やり直しも失敗したら、次の周回に任せる
          try {
            await withDeadline(cycleTarget(page, target), TARGET_LIMIT_MS, `(${target}) の投稿`);
            failures = 0;
          } catch (e2) {
            log(`ログインし直したあとも失敗 (${target}): ${e2.message.split("\n")[0]}。次の周回で出します`);
          }
          continue;
        }
        failures++;
        log(`失敗 (${target}) ${failures}回目: ${msg}`);
        problem.fail(msg);
        reportStatus();
        if (fatalPattern.test(msg) || failures >= 3) throw new Fatal(msg);
        const bad = (badRounds.get(target) ?? 0) + 1;
        badRounds.set(target, bad);
        if (target !== "timeline" && bad >= SKIP_AFTER) {
          badRounds.delete(target);
          skipUntil.set(target, cycles + SKIP_CYCLES);
          log(`(${target}) は${SKIP_AFTER}周続けて失敗したので、約${Math.round((SKIP_CYCLES * INTERVAL) / 60)}分お休みします`);
        }
      }
      // 宛先ごとに間をあける（config.json の targetGapSeconds）。全サークルを続けざまに出すと、短い間に通信が集中して
      // Yay の回数制限（429）がかかり、同じ Wi-Fi のスマホの Yay が「サーバーが不安定です」になる（2026-11-03）。
      // 1周のうちに、通信を薄く均す。最後の宛先のあとは待たない（次の周回までの待ちに任せる）
      const gapMs = Number(config().targetGapSeconds) * 1000;
      if (gapMs > 0 && target !== turn.picked[turn.picked.length - 1]) await patientSleep(gapMs);
    }
    cycles++;
    reportStatus();
    // 次の周回までの数分は、yay.space を開いたままにしない（CPU とメモリが居座る）。
    // ここで固まっても周回の待ちに入れなくなるので、期限を付けて、過ぎたら Chrome を開き直す
    try {
      await withDeadline(
        (async () => {
          await parkPage(page);
          await snapshotChatsIfDue(page);
        })(),
        CHORE_LIMIT_MS,
        "周回の後始末",
      );
    } catch (e) {
      await reopenChrome(e.message.split("\n")[0].slice(0, 60)).catch((err) => log(`Chrome を開き直せませんでした: ${err.message.split("\n")[0]}`));
    }
    if (!existsSync(STOP)) await refreshLoginIfDue().catch((e) => log(`ログインし直す途中で失敗: ${e.message.split("\n")[0]}`));
    if (existsSync(STOP)) {
      log("STOP ファイルがあるので止めます");
      break;
    }
    // 次の周回まで。1秒ごとに STOP を見る
    // 待っている間も10分ごとに報告する。間隔を30分にすると無報告が20分を超え、
    // 画面が「Mac から応答がありません」と誤って出すため（2026-12-24）
    let reportedAt = Date.now();
    while (cycles < CYCLES && Date.now() - started < intervalNow(join(HERE, "AWAKE"), INTERVAL) * 1000) {
      if (existsSync(STOP) || pause.paused) break; // 待っているあいだに止められたら、すぐ次の周回の頭（止めて待つところ）へ
      await sleep(1000);
      if (Date.now() - reportedAt >= 10 * 60 * 1000) {
        reportedAt = Date.now();
        reportStatus();
      }
    }
  }
  if (CLEANUP) {
    for (const target of TARGETS) await removePrevious(page, target);
    log("動作確認の後始末: 残っていた投稿を消しました");
  }
} catch (e) {
  log(`止まります: ${e.message.split("\n")[0]}`);
  notify(`止まりました: ${e.message.slice(0, 60)}`);
  problem.fail(`止まりました: ${e.message}`, { stopped: true });
  await reportStatus();
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  log("終了");
}
