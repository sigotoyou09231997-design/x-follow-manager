import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { forceShutChrome, portAlive } from "./chrome-shut.mjs";

// 何も待ち受けていないポート。ここで固まると、投稿役の起動がそのまま止まる
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test("待ち受けが無いポートは「いない」と答え、終わらせるのもすぐ済む", async () => {
  const port = await freePort();
  assert.equal(await portAlive(port), false);
  const started = Date.now();
  assert.equal(await forceShutChrome(port), true);
  assert.ok(Date.now() - started < 3000);
});

test("待ち受けがあれば「いる」と答える", async () => {
  const server = createServer((_, res) => res.end("{}"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    assert.equal(await portAlive(server.address().port), true);
  } finally {
    server.close();
  }
});
