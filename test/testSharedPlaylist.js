const os = require("os");
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { io } = require(process.env.SOCKET_IO_CLIENT_PATH || "socket.io-client");
const { SignalingServer } = require("../src/signalingServer");

const PORT = 9234;
const URL = `http://127.0.0.1:${PORT}`;

function connectController(name) {
  return new Promise((resolve, reject) => {
    const socket = io(URL, { transports: ["websocket"], reconnection: false });
    const updates = [];
    socket.on("playlist-update", (payload) => updates.push(payload));
    const instanceUpdates = [];
    socket.on("template-instances-update", (payload) => instanceUpdates.push(payload));
    updates.instanceUpdates = instanceUpdates;
    socket.on("connect_error", reject);
    socket.on("connect", () => {
      socket.emit("login", { name });
      resolve({ socket, updates });
    });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "playlist-")), "playlist.json");
  const server = new SignalingServer(PORT, "127.0.0.1", { persistStageSecret: false });
  server.playlistFilePath = tmpFile;
  await server.start();
  const sockets = [];
  try {
    const a = await connectController("A");
    sockets.push(a.socket);
    await wait(200);
    assert.strictEqual(a.updates.at(-1).initialized, false, "fresh relay reports no playlist");

    a.socket.emit("playlist-save", { ids: ["x1", "x2", "x3"], slideDuration: 7 });
    await wait(200);

    const b = await connectController("B");
    sockets.push(b.socket);
    await wait(200);
    assert.deepStrictEqual(b.updates.at(-1).ids, ["x1", "x2", "x3"], "second system gets the saved playlist on login");
    assert.strictEqual(b.updates.at(-1).slideDuration, 7);

    b.socket.emit("playlist-save", { ids: ["x3", "x1"], slideDuration: 9 });
    await wait(200);
    assert.deepStrictEqual(a.updates.at(-1).ids, ["x3", "x1"], "live broadcast reaches the other controller");

    const before = b.updates.length;
    a.socket.emit("playlist-save", { ids: "not-an-array" });
    a.socket.emit("playlist-save", { ids: [1, 2] });
    a.socket.emit("playlist-save", { ids: new Array(501).fill("a") });
    await wait(200);
    assert.deepStrictEqual(a.updates.at(-1).ids, ["x3", "x1"], "malformed saves leave the stored playlist untouched");
    assert.strictEqual(b.updates.length, before, "rejected saves are not broadcast");

    const onDisk = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
    assert.deepStrictEqual(onDisk.ids, ["x3", "x1"], "playlist persisted to disk");

    server.templateInstancesFilePath = path.join(path.dirname(tmpFile), "template-instances.json");
    const card = { id: "inst_1", templateId: "birthday", assetId: "A1", assetName: "Card", thumbUrl: "data:x", createdAt: 5 };
    a.socket.emit("template-instance-save", card);
    a.socket.emit("template-instance-save", { id: "bad" });
    await wait(200);
    assert.deepStrictEqual(b.updates.instanceUpdates.at(-1).instances.map((i) => i.id), ["inst_1"], "card reaches the other system");
    a.socket.emit("template-instance-save", { ...card, assetName: "Renamed" });
    await wait(200);
    assert.strictEqual(b.updates.instanceUpdates.at(-1).instances.length, 1, "same id upserts, no duplicate");
    b.socket.emit("template-instance-delete", { id: "A1" });
    await wait(200);
    assert.strictEqual(a.updates.instanceUpdates.at(-1).instances.length, 0, "delete by assetId reaches the other system");

    // Relay-driven slideshow: playlist is currently ["x3", "x1"].
    server.cachedAssets = {
      assetinformation: [
        { AssetID: "x1", AssetName: "One", Category: 1, ModelPath: "p1", ThumbnailImagePath: "t1" },
        { AssetID: "x3", AssetName: "Three", Category: 1, ModelPath: "p3", ThumbnailImagePath: "t3" }
      ]
    };
    const stage = io(URL, { transports: ["websocket"], reconnection: false });
    sockets.push(stage);
    const stageLoads = [];
    stage.on("hologram-asset-action", (payload) => stageLoads.push(payload.uuid));
    await new Promise((resolve) => stage.on("connect", resolve));
    stage.emit("login", { name: "Unity_Stage", role: "stage", secret: server.stageSecret });
    await wait(200);

    const slideStates = (client) => client.updates.slideshowStates;
    for (const client of [a, b]) {
      client.updates.slideshowStates = [];
      client.socket.on("slideshow-state", (state) => client.updates.slideshowStates.push(state));
    }

    // A joined first, so A holds the control lock.
    a.socket.emit("slideshow-start", { index: 0 });
    await wait(200);
    assert.deepStrictEqual(stageLoads, ["x3"], "stage is told to load the first slide");
    assert.strictEqual(slideStates(b).at(-1).running, true, "system B sees the show start");
    assert.strictEqual(slideStates(b).at(-1).currentAssetId, "x3");
    assert.strictEqual(slideStates(a).at(-1).currentAssetId, "x3", "and so does the system that started it");
    assert.strictEqual(slideStates(b).at(-1).startedBy, "A");

    b.socket.emit("slideshow-next");
    await wait(200);
    assert.deepStrictEqual(stageLoads, ["x3"], "the control lock still applies to slideshow commands");

    b.socket.emit("control-request");
    await wait(200);
    b.socket.emit("slideshow-next");
    await wait(200);
    assert.deepStrictEqual(stageLoads, ["x3", "x1"], "once B has control its next moves the stage");
    assert.strictEqual(slideStates(a).at(-1).index, 1);

    const late = await connectController("C");
    sockets.push(late.socket);
    late.updates.slideshowStates = [];
    late.socket.on("slideshow-state", (state) => late.updates.slideshowStates.push(state));
    late.socket.emit("slideshow-get");
    await wait(200);
    assert.strictEqual(late.updates.slideshowStates.at(-1).currentAssetId, "x1", "a late joiner gets the live state");

    b.socket.emit("slideshow-stop");
    await wait(200);
    assert.strictEqual(slideStates(a).at(-1).running, false, "stop reaches every system");
    const loadsAfterStop = stageLoads.length;
    await wait(300);
    assert.strictEqual(stageLoads.length, loadsAfterStop, "nothing loads after stop");

    // Webview / live-player state is mirrored so a controller that connects later sees what the stage is playing.
    const statusMsg = 'WebviewStatus#{"isOpen":true,"currentUrl":"https://radio","isBackground":false,"isVisible":true}';
    const mediaMsg = 'WebviewMediaState#{"title":"Good Life Radio","isPaused":false}';
    stage.emit("stage-message", statusMsg);
    stage.emit("stage-message", mediaMsg);
    await wait(200);

    // The listener must exist before login, so each "late" viewer is a raw socket.
    const fresh = io(URL, { transports: ["websocket"], reconnection: false });
    sockets.push(fresh);
    const freshMessages = [];
    fresh.on("stage-message", (m) => freshMessages.push(m));
    await new Promise((resolve) => fresh.on("connect", resolve));
    fresh.emit("login", { name: "E" });
    await wait(200);
    assert.deepStrictEqual(freshMessages, [statusMsg, mediaMsg], "a controller joining later receives the player state");

    stage.emit("stage-message", "WebviewMediaState#{}");
    await wait(200);
    const afterClose = io(URL, { transports: ["websocket"], reconnection: false });
    sockets.push(afterClose);
    const afterCloseMessages = [];
    afterClose.on("stage-message", (m) => afterCloseMessages.push(m));
    await new Promise((resolve) => afterClose.on("connect", resolve));
    afterClose.emit("login", { name: "F" });
    await wait(200);
    assert.deepStrictEqual(afterCloseMessages, [statusMsg], "closed player: media is cleared, status is kept");

    for (const entry of server.webviewState.values()) {
      entry.mediaAt = Date.now() - 60000;
      entry.media = mediaMsg;
    }
    const stale = io(URL, { transports: ["websocket"], reconnection: false });
    sockets.push(stale);
    const staleMessages = [];
    stale.on("stage-message", (m) => staleMessages.push(m));
    await new Promise((resolve) => stale.on("connect", resolve));
    stale.emit("login", { name: "G" });
    await wait(200);
    assert.deepStrictEqual(staleMessages, [statusMsg], "media not reported for 15 s is treated as gone");

    // Controllers cannot plant fake player state.
    a.socket.emit("stage-message", 'WebviewStatus#{"isOpen":true,"currentUrl":"https://evil"}');
    await wait(200);
    const afterFake = [];
    const probe = io(URL, { transports: ["websocket"], reconnection: false });
    sockets.push(probe);
    probe.on("stage-message", (m) => afterFake.push(m));
    await new Promise((resolve) => probe.on("connect", resolve));
    probe.emit("login", { name: "H" });
    await wait(200);
    assert.ok(!afterFake.some((m) => m.includes("evil")), "only the stage can set the cached player state");

    const reloaded = new SignalingServer(PORT + 1, "127.0.0.1", { persistStageSecret: false });
    reloaded.playlistFilePath = tmpFile;
    reloaded.loadPlaylist();
    assert.deepStrictEqual(reloaded.playlist.ids, ["x3", "x1"], "playlist survives a relay restart");
    fs.writeSync(2, "PASS shared playlist\n");
  } finally {
    sockets.forEach((s) => s.close());
    await server.stop?.();
  }
}

run().then(
  () => process.exit(0),
  (err) => { fs.writeSync(2, "FAIL " + (err && err.stack) + "\n"); process.exit(1); }
);
