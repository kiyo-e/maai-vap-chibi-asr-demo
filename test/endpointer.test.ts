import assert from "node:assert/strict";
import { test } from "node:test";
import { Endpointer, type EndpointEvent } from "../src/vap/endpointer.ts";

/** [フレーム数, vad, pNow] の並びを入力し、発生したイベントを順に返す。 */
function run(...parts: [number, number, number][]): EndpointEvent[] {
  const endpointer = new Endpointer();
  return parts.flatMap(([count, vad, pNow]) =>
    Array.from({ length: count }, () => endpointer.push({ vad, pNow, pFuture: 0 })).flat());
}
const cuts = (events: EndpointEvent[]) => events.filter((e) => e.type === "cut");

test("話し終わりと予測されたら、短い無音で発話を区切る", () => {
  const [cut] = cuts(run([10, 1, 0.9], [20, 0, 0.05]));
  assert.equal(cut.reason, "vap");
  assert.ok(cut.waited < 0.3, `${cut.waited}秒`);
  assert.deepEqual([cut.firstSpeech, cut.lastSpeech], [0, 9]);
});

test("まだ続くと予測されているときは、0.6秒を超える無音があっても区切らない", () => {
  const events = run([10, 1, 0.9], [12, 0, 0.95], [10, 1, 0.9], [20, 0, 0.05]);
  assert.equal(cuts(events).length, 1);
  assert.equal(cuts(events)[0].heldPauses, 1);
  assert.equal(events.filter((e) => e.type === "held").length, 1);
});

test("まだ続くと予測されたままでも、最長の待機時間で区切る", () => {
  const [cut] = cuts(run([10, 1, 0.9], [40, 0, 1]));
  assert.ok(cut.waited >= 1.5 && cut.waited < 1.6, `${cut.waited}秒`);
});

test("息継ぎのない長い発話は、chibi-asrの上限(20秒)より前に区切り、続きは次の発話にする", () => {
  const events = run([300, 1, 0.9]);
  const [cut] = cuts(events);
  assert.equal(cut.reason, "length");
  assert.ok((cut.lastSpeech - cut.firstSpeech + 1 + 8) * 0.08 < 20);
  assert.equal(events.filter((e) => e.type === "start").length, 2);
});

test("一瞬の物音は発話にしない", () => {
  const events = run([2, 1, 0.5], [40, 0, 0.5]);
  assert.deepEqual(events.map((e) => e.type), ["start", "discard"]);
});

test("話している途中で録音が終わったら、そこまでを発話にする", () => {
  const endpointer = new Endpointer();
  for (let i = 0; i < 10; i++) endpointer.push({ vad: 1, pNow: 0.9, pFuture: 0 });
  const [cut] = cuts(endpointer.finish());
  assert.equal(cut.reason, "stop");
  assert.deepEqual(endpointer.finish(), []);
});
