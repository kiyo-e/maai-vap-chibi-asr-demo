import assert from "node:assert/strict";
import { test } from "node:test";
import { Conversation, TAKEOVER, type Action } from "../src/talk/conversation.ts";
import { phraseEnd, trimStart } from "../src/talk/phrases.ts";

const types = (actions: Action[]) => actions.map((action) => action.type);

/** 1回発話し、無音になった時点の先読みまで進める。 */
function say(c: Conversation, text: string, frames = 10): Action[] {
  c.userStarted();
  const actions: Action[] = [];
  for (let i = 0; i < frames; i++) actions.push(...c.frame(true, 0.9));
  actions.push(...c.frame(false, 0.1));
  return [...actions, ...c.draft(text)];
}

/** 話し終わりまで進め、AIの音声の再生が始まった状態にする。 */
function exchange(c: Conversation, id: number, text: string): number {
  const generate = say(c, text).find((action) => action.type === "generate");
  assert.ok(generate);
  c.userCut(id, "vap");
  assert.deepEqual(c.heard(id, text), [{ type: "play", request: generate.request }]);
  c.aiStarted(generate.request);
  return generate.request;
}

test("無音になった時点で返答の生成を始め、話し終わりと判定されてから再生する", () => {
  const c = new Conversation();
  assert.deepEqual(say(c, "こんにちは"), [{ type: "generate", request: 1, messages: [{ role: "user", content: "こんにちは" }] }]);
  assert.equal(c.userCut(1, "vap"), "turn");
  assert.deepEqual(c.heard(1, "こんにちは"), [{ type: "play", request: 1 }]);
  assert.equal(c.aiSpeaking, false);
  c.aiStarted(1);
  assert.equal(c.aiSpeaking, true);
});

test("話が続いたら先読みを破棄し、発話全体に対して返答を生成し直す", () => {
  const c = new Conversation();
  say(c, "今日は");
  assert.deepEqual(types(c.frame(true, 0.9)), []); // 1フレームだけの揺れでは破棄しない
  assert.deepEqual(types(c.frame(true, 0.9)), ["cancel"]);
  c.frame(false, 0.1);
  assert.deepEqual(c.draft("今日は疲れた"), [{ type: "generate", request: 2, messages: [{ role: "user", content: "今日は疲れた" }] }]);
});

test("文字起こしが同じなら、先読みをやり直さない", () => {
  const c = new Conversation();
  say(c, "そうだね");
  c.frame(true, 0.9);
  c.frame(false, 0.1);
  assert.deepEqual(c.draft("そうだね"), []);
  c.userCut(1, "vap");
  assert.deepEqual(c.heard(1, "そうだね"), [{ type: "play", request: 1 }]);
});

test("話している間は途中経過を事前入力し、句読点だけの違いなら返答を生成し直さない", () => {
  const c = new Conversation();
  c.userStarted();
  assert.deepEqual(c.partial("今日は"), [{ type: "warm", messages: [{ role: "user", content: "今日は" }] }]);
  assert.deepEqual(types(c.draft("今日は疲れた")), ["generate"]);
  assert.deepEqual(c.draft("今日は、疲れた。"), []);
  assert.deepEqual(c.partial("今日は疲れたよ"), []); // 返答を生成している間は事前入力しない
  c.userCut(1, "vap");
  assert.deepEqual(c.heard(1, "今日は、疲れた。"), [{ type: "play", request: 1 }]);
});

test("確定した文字起こしが先読み時と異なれば、返答を生成し直してすぐ再生する", () => {
  const c = new Conversation();
  say(c, "そうだ");
  c.userCut(1, "vap");
  assert.deepEqual(types(c.heard(1, "そうだね")), ["generate", "play"]);
});

test("AIの音声に重なった短い声はあいづちとみなし、再生を止めず返答もしない", () => {
  const c = new Conversation();
  exchange(c, 1, "こんにちは");
  assert.deepEqual(say(c, "うん", TAKEOVER - 1), []);
  assert.equal(c.userCut(2, "vap"), "nod");
  assert.deepEqual(c.heard(2, "うん"), []);
  assert.equal(c.aiSpeaking, true);
});

test("AIの音声に重なった声が続いたら発話を止め、再生された文だけを会話履歴に残して返答する", () => {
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

test("AIの音声が何も再生されないうちに止められても、userとassistantは交互に並ぶ", () => {
  const c = new Conversation();
  exchange(c, 1, "あのね。");
  c.aiFinished("");
  const generate = say(c, "聞いて。").find((action) => action.type === "generate");
  assert.deepEqual(generate?.messages, [{ role: "user", content: "あのね。聞いて。" }]);
});

test("返答が再生される前に話し始めたらキャンセルし、次の発話と合わせて返答する", () => {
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

test("長く話している途中で「まだ続く」と予測される間ができたら、あいづちを1回だけ打つ", () => {
  const c = new Conversation();
  c.userStarted();
  const pause = (pNow: number) => Array.from({ length: 6 }, () => c.frame(false, pNow)).flat();
  for (let i = 0; i < 10; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.9)), []); // まだ話した時間が短い
  for (let i = 0; i < 15; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.9)), ["nod"]);
  for (let i = 0; i < 25; i++) c.frame(true, 0.9);
  assert.deepEqual(types(pause(0.2)), []); // 話し終わりそうなら打たない
});

test("話し終わりの直後は確率が高くても、下がるのを待つためあいづちを打たない", () => {
  const c = new Conversation();
  c.userStarted();
  for (let i = 0; i < 25; i++) c.frame(true, 0.9);
  assert.deepEqual([0.9, 0.8, 0.5, 0.3, 0.2, 0.2].flatMap((pNow) => c.frame(false, pNow)), []);
});

test("返答を文の終わりと最初の読点で区切る", () => {
  assert.equal(phraseEnd("そうだね", 0), null);
  assert.equal(phraseEnd("そうだね。", 0), 5);
  assert.equal(phraseEnd("え、そうなの", 0), null); // 短すぎるため区切らない
  assert.equal(phraseEnd("休みの日なら、朝から", 0), 7);
  assert.equal(phraseEnd("うん。休みの日なら、朝", 3), null); // 2つ目以降は文の終わりだけで区切る
  assert.equal(phraseEnd("本当！？そう", 0), 4);
});

test("先頭の無音を20 msだけ残して取り除く", () => {
  const samples = new Float32Array(24000);
  samples.fill(0.5, 12000);
  assert.equal(trimStart(samples, 24000).length, 12000 + 480);
});
