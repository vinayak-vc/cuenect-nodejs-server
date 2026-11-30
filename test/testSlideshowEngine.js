const assert = require("assert");
const { SlideshowEngine } = require("../src/slideshowEngine");

// Fake clock: timers only fire when the test advances time, so nothing here waits in real time.
function createHarness(assetIds, slideDuration) {
  let clock = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const loads = [];
  const states = [];
  const playlist = { ids: assetIds.slice(), slideDuration };
  const catalog = new Map(assetIds.map((id) => [id, { AssetID: id, AssetName: `Name ${id}`, videoDuration: id === "vid" ? 4 : 0 }]));

  const engine = new SlideshowEngine({
    getPlaylist: () => playlist,
    resolveAsset: (id) => catalog.get(id) || null,
    loadOnStage: (asset, targets) => loads.push({ id: asset.AssetID, targets }),
    onState: (state) => states.push(state),
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id)
  });

  function advance(ms) {
    const target = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      clock = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
    }
    clock = target;
  }

  return { engine, advance, loads, states, playlist, catalog, timers };
}

// 1. Advances on its own and wraps.
{
  const h = createHarness(["a", "b", "c"], 5);
  assert.strictEqual(h.engine.start(0, "*", "Alice"), true);
  assert.deepStrictEqual(h.loads.map((l) => l.id), ["a"]);
  h.advance(5000);
  h.advance(5000);
  h.advance(5000);
  assert.deepStrictEqual(h.loads.map((l) => l.id), ["a", "b", "c", "a"], "advances every slide duration and wraps");
  assert.strictEqual(h.engine.getState().startedBy, "Alice");
}

// 2. Video length is added to the slide time; state carries the end time controllers render.
{
  const h = createHarness(["vid", "b"], 5);
  h.engine.start(0, "*", "");
  assert.strictEqual(h.engine.getState().slideDurationMs, 9000);
  h.advance(8999);
  assert.strictEqual(h.loads.length, 1, "still on the video");
  h.advance(1);
  assert.strictEqual(h.loads.at(-1).id, "b");
}

// 3. Pause freezes the remaining time and resume continues from it.
{
  const h = createHarness(["a", "b"], 10);
  h.engine.start(0, "*", "");
  h.advance(4000);
  h.engine.pause();
  const paused = h.engine.getState();
  assert.strictEqual(paused.paused, true);
  assert.strictEqual(paused.remainingMs, 6000);
  assert.strictEqual(paused.slideEndsAt, null);
  h.advance(60000);
  assert.strictEqual(h.loads.length, 1, "no advance while paused");
  h.engine.resume();
  h.advance(5999);
  assert.strictEqual(h.loads.length, 1);
  h.advance(1);
  assert.strictEqual(h.loads.at(-1).id, "b", "resumes with the remaining time");
}

// 4. Next / prev wrap and reset the timer.
{
  const h = createHarness(["a", "b", "c"], 5);
  h.engine.start(0, "*", "");
  h.engine.prev();
  assert.strictEqual(h.loads.at(-1).id, "c", "prev wraps to the end");
  h.engine.next();
  assert.strictEqual(h.loads.at(-1).id, "a", "next wraps to the start");
  h.advance(4999);
  assert.strictEqual(h.loads.at(-1).id, "a", "a manual move restarts the full slide time");
}

// 5. Missing assets are skipped in the direction of travel; an all-missing playlist stops the show.
{
  const h = createHarness(["a", "gone", "c"], 5);
  h.catalog.delete("gone");
  h.engine.start(0, "*", "");
  h.engine.next();
  assert.strictEqual(h.loads.at(-1).id, "c", "deleted asset is skipped");
  h.engine.prev();
  assert.strictEqual(h.loads.at(-1).id, "a", "prev also skips it");

  const empty = createHarness(["x"], 5);
  empty.catalog.delete("x");
  assert.strictEqual(empty.engine.start(0, "*", ""), false);
  assert.strictEqual(empty.engine.getState().running, false);
}

// 6. Stop clears the timer; an emptied playlist ends a running show; targets are passed through.
{
  const h = createHarness(["a", "b"], 5);
  h.engine.start(0, ["stage_1"], "");
  assert.deepStrictEqual(h.loads[0].targets, ["stage_1"]);
  h.engine.stop();
  assert.strictEqual(h.timers.size, 0, "no timer left after stop");
  h.advance(30000);
  assert.strictEqual(h.loads.length, 1);

  const live = createHarness(["a", "b"], 5);
  live.engine.start(0, "*", "");
  live.playlist.ids.length = 0;
  live.engine.playlistChanged();
  assert.strictEqual(live.engine.getState().running, false, "emptying the playlist ends the show");
}

// 7. Every change publishes a new version so controllers can drop stale state.
{
  const h = createHarness(["a", "b"], 5);
  h.engine.start(0, "*", "");
  h.engine.pause();
  h.engine.resume();
  h.engine.stop();
  const versions = h.states.map((s) => s.version);
  assert.deepStrictEqual(versions, [...versions].sort((x, y) => x - y));
  assert.strictEqual(new Set(versions).size, versions.length, "versions strictly increase");
}

require("fs").writeSync(2, "PASS slideshow engine\n");
