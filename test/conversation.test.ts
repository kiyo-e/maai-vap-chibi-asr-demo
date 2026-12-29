import assert from "node:assert/strict";
import { test } from "node:test";
import { Conversation, TAKEOVER, type Action } from "../src/talk/conversation.ts";
import { phraseEnd, trimStart } from "../src/talk/phrases.ts";

const types = (actions: Action[]) => actions.map((action) => action.type);

/** 1つ発話し、途切れた時点の先読みまで進める。 */
function say(c: Conversation, text: string, frames = 10): Action[] {
  c.userStarted();
  const actions: Action[] = [];
  for (let i = 0; i < frames; i++) actions.push(...c.frame(true, 0.9));
  actions.push(...c.frame(false, 0.1));
  return [...actions, ...c.draft(text)];
}

/** 話し終わりまで進め、AIの声が流れ始めた状態にする。 */
function exchange(c: Conversation, id: number, text: string): number {
  const generate = say(c, text).find((action) => action.type === "generate");
  assert.ok(generate);
  c.userCut(id, "vap");
  assert.deepEqual(c.heard(id, text), [{ type: "play", request: generate.request }]);
  c.aiStarted(generate.request);
  return generate.request;
}

test("途切れた時点で返答を作り始め、話し終わりと決まってから読み上げる", () => {
  const c = new Conversation();
  assert.deepEqual(say(c, "こんにちは"), [{ type: "generate", request: 1, messages: [{ role: "user", content: "こんにちは" }] }]);
  assert.equal(c.userCut(1, "vap"), "turn");
  assert.deepEqual(c.heard(1, "こんにちは"), [{ type: "play", request: 1 }]);
  assert.equal(c.aiSpeaking, false);
  c.aiStarted(1);
  assert.equal(c.aiSpeaking, true);
});

test("話が続いたら先読みを捨て、全体をもとに作り直す", () => {
  const c = new Conversation();
  say(c, "今日は");
  assert.deepEqual(types(c.frame(true, 0.9)), []); // 1フレームだけなら揺れとみなす
  assert.deepEqual(types(c.frame(true, 0.9)), ["cancel"]);
  c.frame(false, 0.1);
  assert.deepEqual(c.draft("今日は疲れた"), [{ type: "generate", request: 2, messages: [{ role: "user", content: "今日は疲れた" }] }]);
});

test("文字起こしが同じなら、先読みを作り直さない", () => {
  const c = new Conversation();
  say(c, "そうだね");
  c.frame(true, 0.9);
  c.frame(false, 0.1);
  assert.deepEqual(c.draft("そうだね"), []);
  c.userCut(1, "vap");
  assert.deepEqual(c.heard(1, "そうだね"), [{ type: "play", request: 1 }]);
});

test("話している間は途中の文を先に読み込ませ、句読点だけの違いなら作り直さない", () => {
  const c = new Conversation();
  c.userStarted();
  assert.deepEqual(c.partial("今日は"), [{ type: "warm", messages: [{ role: "user", content: "今日は" }] }]);
  assert.deepEqual(types(c.draft("今日は疲れた")), ["generate"]);
  assert.deepEqual(c.draft("今日は、疲れた。"), []);
  assert.deepEqual(c.partial("今日は疲れたよ"), []); // 返答を作っている間は読み込ませない
  c.userCut(1, "vap");
  assert.deepEqual(c.heard(1, "今日は、疲れた。"), [{ type: "play", request: 1 }]);
});

test("確定した文字起こしが先読みと違えば、作り直してすぐ読み上げる", () => {
  const c = new Conversation();
  say(c, "そうだ");
  c.userCut(1, "vap");
  assert.deepEqual(types(c.heard(1, "そうだね")), ["generate", "play"]);
});

test("AIの話に重なった短い声はあいづちとみなし、止まらず返事もしない", () => {
  const c = new Conversation();
  exchange(c, 1, "こんにちは");
  assert.deepEqual(say(c, "うん", TAKEOVER - 1), []);
  assert.equal(c.userCut(2, "vap"), "nod");
  assert.deepEqual(c.heard(2, "うん"), []);
  assert.equal(c.aiSpeaking, true);
});

test("重なった声が続いたら止まり、読み上げた文だけを会話に残して答える", () => {
  const c = new Conversation();
  exchange(c, 1, "こんにちは");
  c.userStarted();
  const actions = Array.from({ length: TAKEOVER }, () => c.frame(true, 0.9)).flat();
  assert.deepEqual(types(actions), ["hush"]);
  c.aiFinished("こんにちは。");
  c.frame(false, 0.1);
  assert.deepEqual(c.draft("ところで"), [{
    type: "generate",
    request: 2,
    messages: [{ role: "user", content: "こんにちは" }, { role: "assistant", content: "こんにちは。" }, { role: "user", content: "ところで" }],
  }]);
});

test("何も読み上げないうちに止められても、userとassistantは交互に並ぶ", () => {
  const c = new Conversation();
  exchange(c, 1, "あのね。");
  c.aiFinished("");
  const generate = say(c, "聞いて。").find((action) => action.type === "generate");
  assert.deepEqual(generate?.messages, [{ role: "user", content: "あのね。聞いて。" }]);
});

test("返事が再生される前に話し始めたら取り消し、次の発話と合わせて答える", () => {
  const c = new Conversation();
  say(c, "明日ね。");
  c.userCut(1, "vap");
  c.heard(1, "明日ね。");
  c.userStarted();
  c.frame(true, 0.9);
  assert.deepEqual(types(c.frame(true, 0.9)), ["cancel"]);
  c.frame(false, 0.1);
  const [generate] = c.draft("京都に行く。");
  assert.deepEqual(generate.type === "generate" && generate.messages, [{ role: "user", content: "明日ね。京都に行く。" }]);
});

test("長く話している途中の「まだ続く」間で1回だけあいづちを打つ", () => {
  const c = new Conversation();
  c.userStarted();
  const pause = (pNow: number) => Array.from({ length: 6 }, () => c.frame(false, pNow)).flat();
  for (let i = 0; i < 10; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.9)), []); // まだ短い
  for (let i = 0; i < 15; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.9)), ["nod"]);
  for (let i = 0; i < 25; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.2)), []); // 話し終わりそうなら打たない
});

test("話し終わりの直後は確率がまだ高くても、下がるのを待ち、あいづちを打たない", () => {
  const c = new Conversation();
  c.userStarted();
  for (let i = 0; i < 25; i++) c.frame(true, 0.9);
  assert.deepEqual([0.9, 0.8, 0.5, 0.3, 0.2, 0.2].flatMap((pNow) => c.frame(false, pNow)), []);
});

test("返答を文の終わりと最初の読点で区切る", () => {
  assert.equal(phraseEnd("そうだね", 0), null);
  assert.equal(phraseEnd("そうだね。", 0), 5);
  assert.equal(phraseEnd("え、そうなの", 0), null); // 短すぎる
  assert.equal(phraseEnd("休みの日なら、朝から", 0), 7);
  assert.equal(phraseEnd("うん。休みの日なら、朝", 3), null); // 2つ目以降は文の終わりだけ
  assert.equal(phraseEnd("本当！？そう", 0), 4);
});

test("先頭の無音を20 msだけ残して削る", () => {
  const samples = new Float32Array(24000);
  samples.fill(0.5, 12000);
  assert.equal(trimStart(samples, 24000).length, 12000 + 480);
});
