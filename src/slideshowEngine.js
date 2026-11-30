"use strict";

/**
 * Relay-owned slideshow. One instance per relay: the relay decides which slide is up, when it advances, and tells the
 * stage what to load. Controllers only send commands (start / stop / next / prev / pause / resume) and render the
 * state it publishes, so every connected system sees the same slide at the same time and closing a browser tab
 * cannot stop the show.
 *
 * The engine knows nothing about sockets. The server injects:
 *   getPlaylist()      -> { ids: string[], slideDuration: number (seconds) }
 *   resolveAsset(id)   -> asset record or null (null means the asset no longer exists and is skipped)
 *   loadOnStage(asset, targets) -> sends the load commands to the stage(s)
 *   onState(state)     -> publishes the state to controllers
 *   now / setTimer / clearTimer -> replaceable for tests
 */
class SlideshowEngine {
  constructor({ getPlaylist, resolveAsset, loadOnStage, onState, now, setTimer, clearTimer }) {
    this.getPlaylist = getPlaylist;
    this.resolveAsset = resolveAsset;
    this.loadOnStage = loadOnStage;
    this.onState = onState;
    this.now = now || Date.now;
    this.setTimer = setTimer || setTimeout;
    this.clearTimer = clearTimer || clearTimeout;

    this.timer = null;
    this.version = 0;
    this.running = false;
    this.paused = false;
    this.index = 0;
    this.current = null;
    this.targets = "*";
    this.startedBy = "";
    this.slideDurationMs = 0;
    this.slideEndsAt = null;
    this.remainingMs = 0;
  }

  getState() {
    const playlist = this.getPlaylist();
    return {
      running: this.running,
      paused: this.running && this.paused,
      index: this.index,
      total: playlist.ids.length,
      currentAssetId: this.current ? this.current.AssetID : null,
      currentAssetName: this.current ? this.current.AssetName : null,
      slideDurationMs: this.slideDurationMs,
      slideEndsAt: this.running && !this.paused ? this.slideEndsAt : null,
      remainingMs: this.running && this.paused ? this.remainingMs : 0,
      targets: this.targets,
      startedBy: this.startedBy,
      version: this.version,
      serverNow: this.now()
    };
  }

  publish() {
    this.version += 1;
    this.onState(this.getState());
  }

  clear() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  start(startIndex, targets, startedBy) {
    const playlist = this.getPlaylist();
    if (playlist.ids.length === 0) {
      return false;
    }
    this.targets = targets === undefined || targets === null ? "*" : targets;
    this.startedBy = startedBy || "";
    this.running = true;
    this.paused = false;
    const wanted = Number.isInteger(startIndex) ? startIndex : 0;
    return this.showSlide(wanted, 1);
  }

  stop() {
    if (!this.running) {
      return;
    }
    this.clear();
    this.running = false;
    this.paused = false;
    this.slideEndsAt = null;
    this.remainingMs = 0;
    this.publish();
  }

  /** The playlist was edited while a show is running: refresh the published slide count, or end the show if it emptied. */
  playlistChanged() {
    if (!this.running) return;
    if (this.getPlaylist().ids.length === 0) {
      this.stop();
      return;
    }
    this.publish();
  }

  next() {
    if (!this.running) return;
    this.showSlide(this.index + 1, 1);
  }

  prev() {
    if (!this.running) return;
    this.showSlide(this.index - 1, -1);
  }

  pause() {
    if (!this.running || this.paused) return;
    this.clear();
    this.remainingMs = Math.max(0, (this.slideEndsAt || this.now()) - this.now());
    this.paused = true;
    this.slideEndsAt = null;
    this.publish();
  }

  resume() {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.armTimer(this.remainingMs);
    this.remainingMs = 0;
    this.publish();
  }

  /**
   * Shows the slide at `wanted` (wrapping), skipping assets that no longer exist. `step` is the direction to keep
   * walking in when a slide is missing. Stops the show when nothing in the playlist can be shown.
   */
  showSlide(wanted, step) {
    const ids = this.getPlaylist().ids;
    if (ids.length === 0) {
      this.stop();
      return false;
    }
    const length = ids.length;
    let candidate = ((wanted % length) + length) % length;
    for (let tried = 0; tried < length; tried += 1) {
      const asset = this.resolveAsset(ids[candidate]);
      if (asset) {
        this.index = candidate;
        this.current = asset;
        this.paused = false;
        this.remainingMs = 0;
        this.loadOnStage(asset, this.targets);
        const { slideDuration } = this.getPlaylist();
        const videoSeconds = Number(asset.videoDuration) > 0 ? Number(asset.videoDuration) : 0;
        this.slideDurationMs = (slideDuration + videoSeconds) * 1000;
        this.armTimer(this.slideDurationMs);
        this.publish();
        return true;
      }
      candidate = (((candidate + step) % length) + length) % length;
    }
    this.stop();
    return false;
  }

  armTimer(ms) {
    this.clear();
    this.slideEndsAt = this.now() + ms;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.showSlide(this.index + 1, 1);
    }, ms);
    if (this.timer && typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }
}

module.exports = { SlideshowEngine };
