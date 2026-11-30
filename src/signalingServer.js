const fs = require("fs");
const path = require("path");
const { SlideshowEngine } = require("./slideshowEngine");
const os = require("os");
const http = require("http");
const crypto = require("crypto");
const child_process = require("child_process");
const { URL } = require("url");
const { Server: SocketIOServer } = require("socket.io");
const { getMachineIPAddresses } = require("./network");
const { inspectGlb, resolveModelFilePath } = require("./glbInspector");
const { SmithsonianExploreManager, downloadFileWithProgress } = require("./smithsonianService");

/**
 * Enriches catalog assets with GLB metadata (file size, triangle count, isWebPreviewable)
 */
function enrichAssetCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.assetinformation)) return catalog;
  for (const asset of catalog.assetinformation) {
    const cat = asset.Category !== undefined ? Number(asset.Category) : 0;
    const isGlb = (asset.ModelPath && asset.ModelPath.toLowerCase().includes(".glb")) ||
                  (asset.AssetName && asset.AssetName.toLowerCase().includes(".glb"));
    const isModelCategory = cat === 0 || cat === -1 || cat === 1;

    if ((isGlb || isModelCategory) && (asset.ModelPath || asset.AssetName)) {
      const info = inspectGlb(asset.ModelPath || asset.AssetName);
      asset.fileSizeBytes = info.fileSizeBytes;
      asset.fileSizeMB = info.fileSizeMB;
      asset.triangleCount = info.triangleCount;
      asset.vertexCount = info.vertexCount;
      asset.meshCount = info.meshCount;
      asset.dimensions = info.dimensions;
      asset.isWebPreviewable = info.isLoadable;
      asset.isLoadable = info.isLoadable;
      asset.rejectionReason = info.rejectionReason;
    }
  }
  return catalog;
}

function getFfmpegPath() {
  const custom = "C:\\ffmpeg\\bin\\ffmpeg.exe";
  if (fs.existsSync(custom)) return custom;
  return "ffmpeg";
}

function getFfprobePath() {
  const custom = "C:\\ffmpeg\\bin\\ffprobe.exe";
  if (fs.existsSync(custom)) return custom;
  return "ffprobe";
}

/**
 * Extracts a middle-frame thumbnail for videos or a smaller-resolution thumbnail for images using ffmpeg.
 */
function generateMediaThumbnail(inputPath, category, assetId, targetImagesDir) {
  if (!inputPath || !fs.existsSync(inputPath)) return null;
  const ffmpeg = getFfmpegPath();
  const ffprobe = getFfprobePath();
  const ext = path.extname(inputPath).toLowerCase();
  const isVideo = category === 2 || [".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext);
  const isImage = category === 1 || [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"].includes(ext);

  if (!isVideo && !isImage) return null;

  try {
    if (!fs.existsSync(targetImagesDir)) {
      fs.mkdirSync(targetImagesDir, { recursive: true });
    }
    const outputPath = path.join(targetImagesDir, `${assetId}_thumb.png`);

    if (isVideo) {
      let seekTime = "1";
      try {
        const probeOut = child_process.execFileSync(
          ffprobe,
          ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputPath],
          { timeout: 6000, windowsHide: true }
        ).toString().trim();
        const duration = parseFloat(probeOut);
        if (!isNaN(duration) && duration > 0) {
          seekTime = Math.max(0.1, duration / 2).toFixed(2);
        }
      } catch (e) {
        seekTime = "1";
      }

      child_process.execFileSync(
        ffmpeg,
        ["-y", "-ss", seekTime, "-i", inputPath, "-vframes", "1", "-vf", "scale=min(480\\,iw):-1", "-update", "1", outputPath],
        { timeout: 12000, windowsHide: true }
      );
      if (fs.existsSync(outputPath)) {
        return outputPath;
      }
    } else if (isImage) {
      child_process.execFileSync(
        ffmpeg,
        ["-y", "-i", inputPath, "-vf", "scale=min(480\\,iw):-1", "-update", "1", outputPath],
        { timeout: 8000, windowsHide: true }
      );
      if (fs.existsSync(outputPath)) {
        return outputPath;
      }
    }
  } catch (err) {
    console.warn("[MediaThumbnail] Failed to generate thumbnail for:", inputPath, err.message);
  }
  return null;
}

/**
 * Commands that change what the audience sees. While one controller holds the control lock, these from any other
 * controller are dropped here (B-016). Read-only traffic (catalog refresh, thumbnails, control requests) is not in the
 * set: an observer can still browse. Keep in step with STAGE_MUTATING_EVENTS in the web client's socketService.ts.
 */
const STAGE_MUTATING_EVENTS = new Set([
  "hologram-asset-action",
  "hologram-model-action",
  "hologram-joystick-action",
  "hologram-video-action",
  "hologram-action",
  "hologram-camera-orthographic-action",
  "StereoSettingsActionKey",
  "hologram-display-mode-action",
  "hologram-default-display-mode-action",
  "hologram-environment-action",
  "hologram-quality-tier-action",
  "hologram-model-transform",
  "hologram-metadata-action",
  // Relay-driven slideshow commands (handled in setupSocketIOEvents; they are not relayed to other sockets).
  "slideshow-start",
  "slideshow-stop",
  "slideshow-next",
  "slideshow-prev",
  "slideshow-pause",
  "slideshow-resume"
]);

/**
 * Where the stage secret lives so the local Unity stage can read it (B-009): a per-user folder, never the app folder or
 * Unity's StreamingAssets (those are copied into builds and installers, which would ship one secret to every machine).
 * Windows: %LOCALAPPDATA%\Cuenect\stage.secret; elsewhere ~/.cuenect/stage.secret. CUENECT_STAGE_SECRET_FILE overrides it.
 */
function resolveStageSecretPath() {
  if (process.env.CUENECT_STAGE_SECRET_FILE) return process.env.CUENECT_STAGE_SECRET_FILE;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "Cuenect", "stage.secret");
  }
  return path.join(require("os").homedir(), ".cuenect", "stage.secret");
}

/**
 * The secret a stage must present to be treated as a stage. CUENECT_STAGE_SECRET wins; otherwise a secret saved by an
 * earlier run is reused (so a remote stage configured with it keeps working across restarts); otherwise a new one is
 * generated and, when persisting, written readable by the owner only.
 */
function loadOrCreateStageSecret(file, persist) {
  const fromEnv = (process.env.CUENECT_STAGE_SECRET || "").trim();
  if (fromEnv.length >= 16) return fromEnv;
  if (persist) {
    try {
      const saved = fs.readFileSync(file, "utf8").trim();
      if (/^[0-9a-f]{32,}$/i.test(saved)) return saved;
    } catch (err) {
      // No usable file yet: create one below.
    }
  }
  const created = crypto.randomBytes(24).toString("hex");
  if (persist) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, created + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      console.warn("[SignalingServer] Could not save the stage secret to " + file + ": " + err.message);
    }
  }
  return created;
}

/**
 * Folder for the relay's saved state (stage registry, playlist, template cards).
 *
 * A packaged relay used to write next to its own exe, which lives inside the Unity install folder; the installer wipes
 * that folder on every update, so the state was lost. Packaged builds now use a per-user folder the installer never
 * touches. CUENECT_CONFIG_DIR overrides; running from source keeps the old <repo>/config location.
 */
function resolveConfigDir() {
  if (process.env.CUENECT_CONFIG_DIR) return process.env.CUENECT_CONFIG_DIR;
  const legacy = path.join(process.pkg ? path.dirname(process.execPath) : path.join(__dirname, ".."), "config");
  if (!process.pkg) return legacy;
  const os = require("os");
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "Cuenect", "config");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Cuenect", "config");
  }
  return path.join(os.homedir(), ".cuenect", "config");
}

/** Copies state files left in the old next-to-the-exe folder into the new one, once. Never overwrites, never deletes. */
function migrateLegacyConfig(newDir, legacyDir) {
  if (path.resolve(newDir) === path.resolve(legacyDir)) return;
  for (const name of ["stage-registry.json", "playlist.json", "template-instances.json"]) {
    const from = path.join(legacyDir, name);
    const to = path.join(newDir, name);
    try {
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.mkdirSync(newDir, { recursive: true });
        fs.copyFileSync(from, to);
        console.log("[SignalingServer] Migrated " + name + " to " + newDir);
      }
    } catch (err) {
      console.warn("[SignalingServer] Could not migrate " + name + ": " + err.message);
    }
  }
}

const RELAYABLE_EVENTS = new Set([
  "hologram-asset-action",
  "hologram-model-action",
  "hologram-joystick-action",
  "hologram-video-action",
  "hologram-action",
  "hologram-diya-action",
  "hologram-audioSource-action",
  "hologram-camera-orthographic-action",
  "StereoSettingsActionKey",
  "hologram-display-mode-action",
  "hologram-default-display-mode-action",
  "hologram-environment-action",
  "hologram-quality-tier-action",
  "hologram-model-transform",
  "hologram-metadata-action",
  "stage-diagnostics",
  "stage-ping",
  "stage-pong",
  "explore-download-start",
  "explore-download-progress",
  "explore-download-complete",
  "explore-download-error",
  "control-lock-state",
  "hologram-asset-list",
  "hologram-asset-progress",
  "qr-code",
  "socket-disconnect",
  "message",
  "stage-message",
  "stage-register",
  "stage-registered",
  "stage-state-update",
  "stage-roster-update",
  "dispatch-command",
  "get-stages-roster"
]);

class SignalingServer {
  constructor(port = 9000, host = null, options = {}) {
    this.port = port;
    this.host = host;
    this.httpServer = null;
    this.io = null;
    this.publicTunnelUrl = null;
    this.activeSocketIOUsers = new Map();
    this.roles = new Map();
    // Multi-stage registry:
    // stages: Map<stageId, { stageId, socketId, displayName, group, online, currentModel, displayMode, lastSeen }>
    this.stages = new Map();
    // socketToStageId: Map<socketId, stageId>
    this.socketToStageId = new Map();
    // Socket id of the controller currently allowed to drive the stage. Null
    // means the stage is unclaimed and the next controller command takes it.
    this.controlHolder = null;
    // B-009. Options: persistStageSecret (default true; tests pass false), stageSecretFile, allowLegacyStageLogin
    // (accept the old "name is Unity_Stage" / role "stage" login without a secret; off by default, also
    // CUENECT_ALLOW_LEGACY_STAGE_LOGIN=1), enforceControlLock (B-016, default on; CUENECT_ENFORCE_CONTROL_LOCK=0 turns it off).
    this.stageSecretFile = options.stageSecretFile || resolveStageSecretPath();
    this.stageSecret = loadOrCreateStageSecret(this.stageSecretFile, options.persistStageSecret !== false);
    this.allowLegacyStageLogin = options.allowLegacyStageLogin !== undefined
      ? Boolean(options.allowLegacyStageLogin)
      : process.env.CUENECT_ALLOW_LEGACY_STAGE_LOGIN === "1";
    this.enforceControlLock = options.enforceControlLock !== undefined
      ? Boolean(options.enforceControlLock)
      : process.env.CUENECT_ENFORCE_CONTROL_LOCK !== "0";
    this.dashboard = null;
    this.cachedAssets = null;
    this.deletedAssetIds = new Set();
    this.exploreManager = new SmithsonianExploreManager();
    this.loadLocalAssetDatabase();

    // Hardware/System persistent mapping: systemId -> { stageId, displayName, group }
    this.systemToStage = new Map();
    const configDir = options.configDir || resolveConfigDir();
    migrateLegacyConfig(configDir, path.join(process.pkg ? path.dirname(process.execPath) : path.join(__dirname, ".."), "config"));
    this.stageRegistryFilePath = path.join(configDir, "stage-registry.json");
    this.loadSystemRegistry();

    // Shared slideshow playlist: one list for every controller, persisted so it survives tab closes and restarts.
    this.playlistFilePath = path.join(configDir, "playlist.json");
    this.playlist = { ids: [], slideDuration: 5, updatedAt: 0, initialized: false };
    this.loadPlaylist();

    // Shared template-instance index (cards under each template). Records are small; heavy data stays in the asset store.
    this.templateInstancesFilePath = path.join(configDir, "template-instances.json");
    this.templateInstances = [];
    this.templateInstancesInitialized = false;
    this.loadTemplateInstances();

    // Latest webview / live-player state each stage reported, so a controller that connects later (a reopened tab, a
    // second system) sees what is playing without waiting for the next change. Unity stays the player; this only mirrors.
    this.webviewState = new Map();

    this.slideshow = new SlideshowEngine({
      getPlaylist: () => ({ ids: this.playlist.ids, slideDuration: this.playlist.slideDuration }),
      resolveAsset: (id) => this.resolveSlideshowAsset(id),
      loadOnStage: (asset, targets) => this.loadSlideshowAssetOnStage(asset, targets),
      onState: (state) => this.broadcastToControllers("slideshow-state", state)
    });
  }

  /**
   * Remembers the stage's latest WebviewStatus# / WebviewMediaState# message. Keyed by stage identity so a Unity
   * reconnect (new socket, same stage) keeps updating the same entry. An empty media state means the player closed.
   */
  cacheWebviewMessage(socketId, message) {
    const isStatus = message.startsWith("WebviewStatus#");
    const isMedia = message.startsWith("WebviewMediaState#");
    if ((!isStatus && !isMedia) || message.length > 200000) {
      return;
    }
    const key = this.socketToStageId.get(socketId) || socketId;
    const entry = this.webviewState.get(key) || { status: null, media: null, statusAt: 0, mediaAt: 0 };
    const now = Date.now();
    if (isStatus) {
      entry.status = message;
      entry.statusAt = now;
    } else {
      const body = message.substring(message.indexOf("#") + 1).trim();
      entry.media = body === "" || body === "{}" ? null : message;
      entry.mediaAt = now;
    }
    this.webviewState.set(key, entry);
  }

  /**
   * Sends the cached webview state to one controller. While a page is open Unity reports media every second, so a media
   * entry older than 15 s means the player is gone (Unity closed or crashed) and is not replayed.
   */
  replayWebviewState(socket) {
    const maxMediaAgeMs = 15000;
    const now = Date.now();
    const entries = Array.from(this.webviewState.values()).sort((x, y) => x.statusAt - y.statusAt);
    for (const entry of entries) {
      if (entry.status) {
        socket.emit("stage-message", entry.status);
      }
      if (entry.media && now - entry.mediaAt <= maxMediaAgeMs) {
        socket.emit("stage-message", entry.media);
      }
    }
  }

  /** Finds a playlist entry in the asset catalog, falling back to the shared template-instance cards. */
  resolveSlideshowAsset(id) {
    const list = this.cachedAssets && Array.isArray(this.cachedAssets.assetinformation) ? this.cachedAssets.assetinformation : [];
    const found = list.find((a) => a && a.AssetID === id);
    if (found) return found;
    const inst = this.templateInstances.find((i) => i.assetId === id || i.id === id);
    if (inst) {
      return {
        AssetID: inst.assetId || inst.id,
        AssetName: inst.assetName,
        ThumbnailImagePath: inst.thumbUrl,
        ModelPath: inst.thumbUrl,
        Category: 1,
        videoDuration: 0,
        metadata: { title: inst.assetName, templateId: inst.templateId }
      };
    }
    return null;
  }

  broadcastToControllers(eventName, payload) {
    for (const [socketId, role] of this.roles.entries()) {
      if (role === "controller") {
        this.io.to(socketId).emit(eventName, payload);
      }
    }
  }

  /** Emits to stage-role sockets. "*" reaches every stage (registered or not); otherwise only the named stages or groups. */
  emitToStages(eventName, data, targets) {
    const list = (Array.isArray(targets) ? targets : [targets]).filter((t) => typeof t === "string" && t.trim().length > 0);
    const everyone = list.length === 0 || list.includes("*") || list.includes("all");
    if (everyone) {
      for (const [socketId, role] of this.roles.entries()) {
        if (role === "stage") {
          this.io.to(socketId).emit(eventName, data);
        }
      }
      return;
    }
    let broadcaster = this.io;
    for (const target of list) {
      const trimmed = target.trim();
      broadcaster = broadcaster.to(trimmed.startsWith("stage:") || trimmed.startsWith("group:") ? trimmed : `stage:${trimmed}`);
    }
    broadcaster.emit(eventName, data);
  }

  /** Sends the same load commands the web client sends for a manual load, so the stage cannot tell the difference. */
  loadSlideshowAssetOnStage(asset, targets) {
    const category = Number.isFinite(Number(asset.Category)) ? Number(asset.Category) : 1;
    this.emitToStages("hologram-asset-action", {
      uuid: asset.AssetID,
      title: asset.AssetName,
      name: asset.ModelPath || asset.AssetName,
      action: asset.ModelPath || asset.AssetName,
      thumb_image: asset.ThumbnailImagePath || "",
      type: String(category),
      smithsonianId: asset.smithsonianId || "",
      metadata: asset.metadata || null
    }, targets);
    this.emitToStages("hologram-metadata-action", {
      visible: false,
      fullScreen: false,
      assetId: asset.AssetID,
      title: asset.AssetName,
      metadata: category === 0 ? asset.metadata || null : null
    }, targets);
    if (category === 0) {
      this.emitToStages("hologram-action", { action: "rotate" }, targets);
    }
    if (this.dashboard) {
      this.dashboard.incrementMessage("SLIDESHOW", `Showing "${asset.AssetName}"`);
    }
  }

  loadTemplateInstances() {
    try {
      if (fs.existsSync(this.templateInstancesFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.templateInstancesFilePath, "utf8"));
        if (Array.isArray(parsed)) {
          this.templateInstances = parsed.map((r) => this.sanitizeTemplateInstance(r)).filter(Boolean);
          this.templateInstancesInitialized = true;
        }
      }
    } catch (err) {
      console.warn("[SignalingServer] Could not load template-instances.json:", err.message);
    }
  }

  saveTemplateInstancesToDisk() {
    try {
      const dir = path.dirname(this.templateInstancesFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = this.templateInstancesFilePath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.templateInstances), "utf8");
      fs.renameSync(tmp, this.templateInstancesFilePath);
      return true;
    } catch (err) {
      console.warn("[SignalingServer] Could not save template-instances.json:", err.message);
      return false;
    }
  }

  /** Validates one untrusted template-instance record. Returns a clean copy or null when malformed. */
  sanitizeTemplateInstance(record) {
    if (!record || typeof record !== "object") return null;
    const text = (v, max) => (typeof v === "string" && v.length <= max ? v : null);
    const id = text(record.id, 200);
    const templateId = text(record.templateId, 200);
    const assetName = text(record.assetName, 300);
    if (!id || !templateId || assetName === null) return null;

    const clean = {
      id,
      templateId,
      assetName,
      createdAt: Number.isFinite(Number(record.createdAt)) ? Number(record.createdAt) : Date.now(),
      // Oversized thumbnails are dropped rather than rejected so the card still syncs.
      thumbUrl: typeof record.thumbUrl === "string" && record.thumbUrl.length <= 120000 ? record.thumbUrl : ""
    };
    const templateTitle = text(record.templateTitle, 300);
    if (templateTitle) clean.templateTitle = templateTitle;
    const assetId = text(record.assetId, 300);
    if (assetId) clean.assetId = assetId;

    if (record.fieldValues && typeof record.fieldValues === "object" && !Array.isArray(record.fieldValues)) {
      const entries = Object.entries(record.fieldValues).slice(0, 100);
      const fields = {};
      for (const [k, v] of entries) {
        if (typeof v === "string" && k.length <= 100 && v.length <= 2000) fields[k] = v;
      }
      clean.fieldValues = fields;
    }
    if (record.projectData && typeof record.projectData === "object") {
      try {
        if (JSON.stringify(record.projectData).length <= 500000) clean.projectData = record.projectData;
      } catch {
        // unserializable project data is dropped
      }
    }
    return clean;
  }

  upsertTemplateInstance(clean) {
    const idx = this.templateInstances.findIndex(
      (i) => i.id === clean.id || (clean.assetId && i.assetId && i.assetId === clean.assetId)
    );
    if (idx >= 0) {
      this.templateInstances[idx] = { ...this.templateInstances[idx], ...clean };
    } else {
      this.templateInstances.unshift(clean);
    }
    if (this.templateInstances.length > 300) {
      this.templateInstances.sort((x, y) => y.createdAt - x.createdAt);
      this.templateInstances.length = 300;
    }
    this.templateInstancesInitialized = true;
  }

  getTemplateInstancesPayload() {
    return { instances: this.templateInstances, initialized: this.templateInstancesInitialized };
  }

  loadPlaylist() {
    try {
      if (fs.existsSync(this.playlistFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.playlistFilePath, "utf8"));
        const clean = this.sanitizePlaylist(parsed);
        if (clean) {
          this.playlist = { ...clean, updatedAt: Number(parsed.updatedAt) || 0, initialized: true };
        }
      }
    } catch (err) {
      console.warn("[SignalingServer] Could not load playlist.json:", err.message);
    }
  }

  savePlaylistToDisk() {
    try {
      const dir = path.dirname(this.playlistFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = this.playlistFilePath + ".tmp";
      const body = { ids: this.playlist.ids, slideDuration: this.playlist.slideDuration, updatedAt: this.playlist.updatedAt };
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2), "utf8");
      fs.renameSync(tmp, this.playlistFilePath);
      return true;
    } catch (err) {
      console.warn("[SignalingServer] Could not save playlist.json:", err.message);
      return false;
    }
  }

  /** Validates untrusted playlist input from a socket. Returns { ids, slideDuration } or null when malformed. */
  sanitizePlaylist(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.ids)) return null;
    if (payload.ids.length > 500) return null;
    const ids = [];
    for (const id of payload.ids) {
      if (typeof id !== "string" || id.length === 0 || id.length > 300) return null;
      ids.push(id);
    }
    const duration = Number(payload.slideDuration);
    const slideDuration = Number.isFinite(duration) ? Math.min(3600, Math.max(1, Math.round(duration))) : 5;
    return { ids, slideDuration };
  }

  getPlaylistPayload() {
    return {
      ids: this.playlist.ids,
      slideDuration: this.playlist.slideDuration,
      updatedAt: this.playlist.updatedAt,
      initialized: this.playlist.initialized
    };
  }

  loadSystemRegistry() {
    try {
      if (fs.existsSync(this.stageRegistryFilePath)) {
        const raw = fs.readFileSync(this.stageRegistryFilePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const [sysId, info] of Object.entries(parsed)) {
            this.systemToStage.set(sysId, info);
          }
        }
      }
    } catch (err) {
      console.warn("[SignalingServer] Could not load stage-registry.json:", err.message);
    }
  }

  saveSystemRegistry() {
    try {
      const obj = {};
      for (const [sysId, info] of this.systemToStage.entries()) {
        obj[sysId] = info;
      }
      const dir = path.dirname(this.stageRegistryFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.stageRegistryFilePath, JSON.stringify(obj, null, 2), "utf8");
    } catch (err) {
      console.warn("[SignalingServer] Could not save stage-registry.json:", err.message);
    }
  }

  getCandidateDbPaths() {
    const home = (typeof os.homedir === "function" ? os.homedir() : "") || process.env.USERPROFILE || process.env.HOME || "";
    const oneDrive = process.env.OneDrive || "";
    const candidateDbPaths = [];

    // macOS Application Support paths (Unity persistentDataPath)
    if (process.platform === "darwin" && home) {
      const appSupport = path.join(home, "Library", "Application Support");
      candidateDbPaths.push(
        path.join(appSupport, "ViitorCloud", "Kayunet", "Cuenect", "CuenectDatabase.json"),
        path.join(appSupport, "com.ViitorCloud.Kayunet", "Cuenect", "CuenectDatabase.json"),
        path.join(appSupport, "Kayunet", "Cuenect", "CuenectDatabase.json")
      );
    }

    if (oneDrive) {
      candidateDbPaths.push(path.join(oneDrive, "Documents", "Cuenect", "CuenectDatabase.json"));
    }

    if (home && fs.existsSync(home)) {
      try {
        const userEntries = fs.readdirSync(home, { withFileTypes: true });
        for (const entry of userEntries) {
          if (entry.isDirectory() && entry.name.toLowerCase().startsWith("onedrive")) {
            candidateDbPaths.push(path.join(home, entry.name, "Documents", "Cuenect", "CuenectDatabase.json"));
          }
        }
      } catch {}
      candidateDbPaths.push(path.join(home, "Documents", "Cuenect", "CuenectDatabase.json"));
      candidateDbPaths.push(path.join(home, "Cuenect", "CuenectDatabase.json"));
    }

    // Also check folder next to executable (never inside pkg snapshot)
    const execDir = process.pkg ? path.dirname(process.execPath) : path.join(__dirname, "..");
    candidateDbPaths.push(path.join(execDir, "CuenectDatabase.json"));

    return Array.from(new Set(candidateDbPaths));
  }

  getWritableBaseDirectory() {
    const isWritableDir = (dir) => {
      if (!dir || typeof dir !== "string") return false;
      // In pkg, any directory matching virtual snapshot mount or project source cannot be written to
      if (process.pkg && (dir.startsWith("/snapshot") || dir.startsWith("C:\\snapshot") || dir.includes("/**/"))) {
        return false;
      }
      try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const testFile = path.join(dir, `.test_write_${Date.now()}_${Math.random().toString(36).substring(7)}`);
        fs.writeFileSync(testFile, "ok");
        fs.unlinkSync(testFile);
        return true;
      } catch {
        return false;
      }
    };

    // 1. If an existing database file is found in candidates AND its folder is writable, use it
    const dbPaths = this.getCandidateDbPaths();
    for (const dbPath of dbPaths) {
      if (fs.existsSync(dbPath)) {
        const dir = path.dirname(dbPath);
        if (isWritableDir(dir)) {
          return dir;
        }
      }
    }
    // 2. Check candidate directories and see if we can create or write to one
    for (const dbPath of dbPaths) {
      const dir = path.dirname(dbPath);
      if (isWritableDir(dir)) {
        return dir;
      }
    }
    // 3. Fallback to user home Application Support / Documents
    const home = (typeof os.homedir === "function" ? os.homedir() : "") || process.env.USERPROFILE || process.env.HOME || "";
    if (home) {
      const homeDir = process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "ViitorCloud", "Kayunet", "Cuenect")
        : path.join(home, "Documents", "Cuenect");
      if (isWritableDir(homeDir)) return homeDir;
    }
    // 4. Fallback to Documents/Cuenect or temp directory
    const docFallback = home ? path.join(home, "Documents", "Cuenect") : path.join(os.tmpdir(), "Cuenect");
    if (isWritableDir(docFallback)) return docFallback;

    const tmpFallback = path.join(os.tmpdir(), "Cuenect");
    if (isWritableDir(tmpFallback)) return tmpFallback;

    return process.pkg ? path.dirname(process.execPath) : path.join(__dirname, "..");
  }

  getPrimaryModelsDirectory() {
    const base = this.getWritableBaseDirectory();
    const dir = path.join(base, "models");
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return dir;
  }

  getPrimaryImagesDirectory() {
    const base = this.getWritableBaseDirectory();
    const dir = path.join(base, "images");
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return dir;
  }

  getPrimaryVideosDirectory() {
    const base = this.getWritableBaseDirectory();
    const dir = path.join(base, "videos");
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
    return dir;
  }

  removeAssetFromDatabase(assetId) {
    if (assetId) {
      this.deletedAssetIds.add(assetId);
    }
    if (!this.cachedAssets || !Array.isArray(this.cachedAssets.assetinformation)) {
      return false;
    }
    const list = this.cachedAssets.assetinformation;
    const initialLen = list.length;
    this.cachedAssets.assetinformation = list.filter((a) => a && a.AssetID !== assetId);
    if (this.cachedAssets.assetinformation.length === initialLen) return false;

    const dbPaths = this.getCandidateDbPaths();
    const serialized = JSON.stringify({ assetinformation: this.cachedAssets.assetinformation }, null, 2);
    for (const dbPath of dbPaths) {
      if (fs.existsSync(dbPath) || fs.existsSync(path.dirname(dbPath))) {
        try {
          const dir = path.dirname(dbPath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(dbPath, serialized, "utf-8");
        } catch {}
      }
    }
    return true;
  }

  saveAssetToDatabase(newAsset) {
    if (!this.cachedAssets || !Array.isArray(this.cachedAssets.assetinformation)) {
      this.cachedAssets = { assetinformation: [] };
    }

    newAsset.createdAt = newAsset.createdAt || Date.now();

    const list = this.cachedAssets.assetinformation;
    const idx = list.findIndex(
      (a) =>
        a &&
        (a.AssetID === newAsset.AssetID ||
          (newAsset.smithsonianId && a.smithsonianId === newAsset.smithsonianId))
    );
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...newAsset };
    } else {
      // Latest added asset is placed at top
      list.unshift(newAsset);
    }

    const dbPaths = this.getCandidateDbPaths();
    let savedAny = false;
    const serialized = JSON.stringify({ assetinformation: list }, null, 2);

    for (const dbPath of dbPaths) {
      if (fs.existsSync(dbPath) || fs.existsSync(path.dirname(dbPath))) {
        try {
          const dir = path.dirname(dbPath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(dbPath, serialized, "utf-8");
          savedAny = true;
        } catch {}
      }
    }

    if (!savedAny && dbPaths.length > 0) {
      try {
        const dir = path.dirname(dbPaths[0]);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(dbPaths[0], serialized, "utf-8");
      } catch {}
    }
  }

  mergeIncomingStageCatalog(incoming) {
    const enriched = enrichAssetCatalog(incoming);
    if (!enriched || !Array.isArray(enriched.assetinformation)) {
      return this.cachedAssets || enriched;
    }

    // Filter out any assets that have been deleted
    if (this.deletedAssetIds && this.deletedAssetIds.size > 0) {
      enriched.assetinformation = enriched.assetinformation.filter(
        (a) => a && a.AssetID && !this.deletedAssetIds.has(a.AssetID)
      );
    }

    const existingList = this.cachedAssets?.assetinformation || [];
    const byId = new Map();
    for (const oldItem of existingList) {
      if (oldItem && oldItem.AssetID) {
        byId.set(oldItem.AssetID, oldItem);
      }
    }

    // Preserve metadata and smithsonianId on assets that Unity echoes back
    for (const item of enriched.assetinformation) {
      if (!item || !item.AssetID) continue;
      const prev = byId.get(item.AssetID);
      if (prev) {
        if (!item.metadata && prev.metadata) item.metadata = prev.metadata;
        if (!item.smithsonianId && prev.smithsonianId) item.smithsonianId = prev.smithsonianId;
      }
    }

    // Also keep any newly downloaded Smithsonian models that Unity hasn't reloaded from disk yet
    const incomingIds = new Set(enriched.assetinformation.map((a) => a?.AssetID).filter(Boolean));
    for (const oldItem of existingList) {
      if (oldItem && oldItem.smithsonianId && !incomingIds.has(oldItem.AssetID)) {
        enriched.assetinformation.push(oldItem);
      }
    }

    return enriched;
  }

  triggerExploreDownload(model, initiator = "web") {
    const targetDir = this.getPrimaryModelsDirectory();
    return this.exploreManager
      .downloadModel({
        model,
        initiator,
        targetDir,
        onProgress: (state) => {
          if (this.io) {
            this.io.emit("explore-download-progress", state);
          }
        },
        onComplete: (doneState) => {
          if (doneState && doneState.asset) {
            this.saveAssetToDatabase(doneState.asset);
          }
          if (this.dashboard) {
            this.dashboard.incrementMessage(
              "EXPLORE",
              `Downloaded Smithsonian model "${doneState.title}" (${doneState.totalMB} MB)`
            );
          }
          if (this.io) {
            if (this.cachedAssets) {
              this.io.emit("hologram-asset-list", this.cachedAssets);
              this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
            }
            this.io.emit("explore-download-complete", doneState);
          }
        },
        onError: (errState) => {
          if (this.dashboard) {
            this.dashboard.log("ERROR", `Explore download failed for "${errState.title}": ${errState.error}`);
          }
          if (this.io) {
            this.io.emit("explore-download-error", errState);
          }
        }
      })
      .catch(() => {});
  }

  getWebConnectUrl() {
    const webBase = "https://cuenect-offline.netlify.app/";
    if (this.publicTunnelUrl) {
      const socketUrl = this.publicTunnelUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
      return `${webBase}?server=${encodeURIComponent(socketUrl)}`;
    }
    const localIp = this.host || getMachineIPAddresses(this.host)[0] || "127.0.0.1";
    return `${webBase}?host=${localIp}&port=${this.port}&usePort=true`;
  }

  ensureMediaThumbnails(catalog) {
    if (!catalog || !Array.isArray(catalog.assetinformation)) return;
    const imagesDir = this.getPrimaryImagesDirectory();
    let updatedAny = false;
    for (const asset of catalog.assetinformation) {
      if (!asset) continue;
      const cat = asset.Category !== undefined ? Number(asset.Category) : 0;
      const mPath = asset.ModelPath || "";
      const ext = path.extname(mPath).toLowerCase();
      const isVid = cat === 2 || [".mp4", ".mov", ".avi", ".webm"].includes(ext);
      const isImg = cat === 1 || [".png", ".jpg", ".jpeg", ".webp"].includes(ext);

      if ((isVid || isImg) && mPath && fs.existsSync(mPath)) {
        const hasValidCustomThumb = asset.ThumbnailImagePath &&
          asset.ThumbnailImagePath !== "#" &&
          asset.ThumbnailImagePath !== mPath &&
          fs.existsSync(asset.ThumbnailImagePath);

        if (!hasValidCustomThumb) {
          const generated = generateMediaThumbnail(mPath, isVid ? 2 : 1, asset.AssetID, imagesDir);
          if (generated) {
            asset.ThumbnailImagePath = generated;
            updatedAny = true;
          }
        }
      }
    }
    if (updatedAny) {
      const dbPaths = this.getCandidateDbPaths();
      const serialized = JSON.stringify({ assetinformation: catalog.assetinformation }, null, 2);
      for (const p of dbPaths) {
        if (fs.existsSync(p)) {
          try { fs.writeFileSync(p, serialized, "utf-8"); } catch {}
        }
      }
    }
  }

  loadLocalAssetDatabase() {
    try {
      const candidateDbPaths = this.getCandidateDbPaths();

      for (const dbPath of candidateDbPaths) {
        if (fs.existsSync(dbPath)) {
          const raw = fs.readFileSync(dbPath, "utf-8");
          if (raw && raw.trim()) {
            const parsed = JSON.parse(raw);
            this.ensureMediaThumbnails(parsed);
            this.cachedAssets = enrichAssetCatalog(parsed);
            this.refreshExistingSmithsonianMetadata();
            return;
          }
        }
      }

      // Fallback: discover only existing models in StreamingAssets or candidate dirs
      const streamingAssets = "C:\\Unity\\Kayunet\\Assets\\StreamingAssets";
      let existingFiles = [];
      if (fs.existsSync(streamingAssets)) {
        try {
          existingFiles = fs.readdirSync(streamingAssets).filter((f) => f.toLowerCase().endsWith(".glb"));
        } catch {}
      }

      if (existingFiles.length > 0) {
        const generated = {
          assetinformation: existingFiles.map((file) => {
            const id = path.basename(file, ".glb");
            const cleanName = id.replace(/^\d+_/, "").replace(/_/g, " ");
            return {
              AssetID: id,
              AssetName: cleanName,
              PlaylistName: "Clothing & Wearables",
              ThumbnailImagePath: "#",
              ModelPath: path.join(streamingAssets, file),
              Category: 0
            };
          })
        };
        this.cachedAssets = enrichAssetCatalog(generated);
        return;
      }
    } catch (e) {}
  }

  async refreshExistingSmithsonianMetadata() {
    try {
      const list = this.cachedAssets?.assetinformation;
      if (!Array.isArray(list) || list.length === 0) return;

      let updatedAny = false;
      for (const asset of list) {
        if (!asset) continue;
        if (asset.metadata && typeof asset.metadata.description === "string") {
          if (/^3D digitized artifact from the /i.test(asset.metadata.description.trim())) {
            asset.metadata.description = "";
            updatedAny = true;
          }
        }
        if (!asset.smithsonianId) continue;
        const freshMeta = await this.exploreManager.fetchMetadataForPackage(
          asset.smithsonianId,
          asset.AssetName
        );
        if (freshMeta) {
          asset.metadata = freshMeta;
          updatedAny = true;
        }
      }

      if (updatedAny) {
        this.saveAssetToDatabase(list[0]);
        if (this.io) {
          this.io.emit("hologram-asset-list", this.cachedAssets);
          this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
        }
      }
    } catch {}
  }

  setDashboard(dashboard) {
    this.dashboard = dashboard;
  }

  setPublicTunnelUrl(url) {
    this.publicTunnelUrl = url;
    if (this.dashboard) {
      this.dashboard.setPublicUrl(url);
    }
    const connectUrl = this.getWebConnectUrl();
    if (this.io) {
      this.io.emit("qr-code", { action: "show", url: connectUrl });
      this.io.emit("message", `QRCodeURL#${connectUrl}`);
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      // 1. Create HTTP server for health check & stats & model streaming
      this.httpServer = http.createServer((req, res) => {
        const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        const pathname = parsedUrl.pathname;
        const query = parsedUrl.searchParams;

        // Enable CORS
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range, ngrok-skip-browser-warning, Authorization, X-Requested-With, If-None-Match, If-Modified-Since, *");
        res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified, Cache-Control, *");
        res.setHeader("Access-Control-Max-Age", "86400");

        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Range, ngrok-skip-browser-warning, Authorization, X-Requested-With, If-None-Match, If-Modified-Since, *",
            "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified, Cache-Control, *",
            "Access-Control-Max-Age": "86400"
          });
          res.end();
          return;
        }

        if (pathname === "/health" || pathname === "/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "healthy",
              protocol: "socket.io",
              port: this.port,
              activeConnections: this.activeSocketIOUsers.size,
              stagesCount: this.stages.size,
              onlineStages: Array.from(this.stages.values()).filter((s) => s.online).length,
              uptimeSeconds: Math.round(process.uptime()),
              publicUrl: this.publicTunnelUrl || null,
              localIp: this.host || getMachineIPAddresses(this.host)[0] || "127.0.0.1"
            })
          );
          return;
        }

        if (pathname === "/api/stages" || pathname === "/stages") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stages: this.getStageRoster() }));
          return;
        }

        // Static favicon and icon endpoints
        if (
          pathname === "/favicon.ico" ||
          pathname === "/favicon.png" ||
          pathname === "/favicon-32x32.png" ||
          pathname === "/favicon-16x16.png" ||
          pathname === "/favicon.svg" ||
          pathname === "/logo.png" ||
          pathname === "/icon-192.png" ||
          pathname === "/icon-512.png" ||
          pathname === "/apple-touch-icon.png"
        ) {
          const publicDir = path.join(__dirname, "..", "public");
          const fileName = pathname.slice(1);
          const filePath = path.join(publicDir, fileName);
          if (fs.existsSync(filePath)) {
            const ext = path.extname(fileName).toLowerCase();
            const mimeTypes = {
              ".ico": "image/x-icon",
              ".png": "image/png",
              ".svg": "image/svg+xml"
            };
            res.writeHead(200, {
              "Content-Type": mimeTypes[ext] || "image/png",
              "Cache-Control": "public, max-age=86400"
            });
            fs.createReadStream(filePath).pipe(res);
            return;
          }
        }

        if (pathname === "/api/connection-info") {
          const ips = getMachineIPAddresses(this.host);
          const localIp = this.host || ips[0] || "127.0.0.1";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              localIp,
              localIps: ips,
              port: this.port,
              protocol: "http",
              localUrl: `http://${localIp}:${this.port}`,
              publicUrl: this.publicTunnelUrl || null,
              isTunnel: Boolean(this.publicTunnelUrl)
            })
          );
          return;
        }

        if (pathname === "/api/explore/models" && req.method === "GET") {
          const searchQ = query.get("q") || "";
          const count = Math.min(20, Math.max(1, parseInt(query.get("count") || "10", 10) || 10));
          const existingAssets = this.cachedAssets?.assetinformation || [];

          this.exploreManager
            .fetchExploreModels({ query: searchQ, count, existingAssets })
            .then((result) => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  count: Array.isArray(result?.models) ? result.models.length : 0,
                  ...result,
                  offline: false
                })
              );
            })
            .catch((err) => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  models: [],
                  offline: true,
                  message: (err.message || "Unable to reach Smithsonian 3D").replace(/\s*API\b/gi, ""),
                  error: (err.message || "Unable to reach Smithsonian 3D").replace(/\s*API\b/gi, ""),
                  activeDownloads: this.exploreManager.getActiveDownloadsSnapshot()
                })
              );
            });
          return;
        }

        if (pathname === "/api/explore/downloads" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              downloads: this.exploreManager.getActiveDownloadsSnapshot()
            })
          );
          return;
        }

        if (pathname === "/api/explore/download" && req.method === "POST") {
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
              const model = body.model || body;
              const initiator = body.initiator || "web";
              const modelId = model?.smithsonianId || model?.id;
              if (!model || !modelId || !model.modelUrl) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "Missing model.smithsonianId/id or model.modelUrl" }));
                return;
              }
              model.id = modelId;
              model.smithsonianId = modelId;
              this.triggerExploreDownload(model, initiator);
              res.writeHead(202, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: true,
                  status: "started",
                  id: modelId,
                  smithsonianId: modelId,
                  downloads: this.exploreManager.getActiveDownloadsSnapshot()
                })
              );
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message || "Invalid JSON body" }));
            }
          });
          return;
        }

        // Cloudflare Workers AI Flux-1-Schnell Proxy Endpoint
        if (pathname === "/api/ai/generate-flux") {
          const corsHeaders = {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Range, ngrok-skip-browser-warning, Authorization, X-Requested-With, If-None-Match, If-Modified-Since, *",
            "Content-Type": "application/json"
          };

          if (req.method === "OPTIONS") {
            res.writeHead(204, corsHeaders);
            res.end();
            return;
          }

          if (req.method !== "POST") {
            res.writeHead(405, corsHeaders);
            res.end(JSON.stringify({ ok: false, error: "Method Not Allowed" }));
            return;
          }

          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
              const prompt = body.prompt || "A soft pastel background with clean center";
              const steps = body.steps || 4;

              // Helper to resolve env vars from process.env, execution dir, or known locations
              const getLocalEnv = (key) => {
                if (process.env[key]) return process.env[key];
                const envFiles = [
                  path.join(process.cwd(), ".env"),
                  path.join(process.cwd(), "..", "cuenect-webfront-offline", ".env"),
                  "C:\\ReactApp\\cuenect-webfront-offline\\.env",
                  "C:\\ReactApp\\cuenect-nodejs-server\\.env"
                ];
                for (const ef of envFiles) {
                  try {
                    if (fs.existsSync(ef)) {
                      const lines = fs.readFileSync(ef, "utf-8").split("\n");
                      for (const l of lines) {
                        const tr = l.trim();
                        if (tr.startsWith(`${key}=`)) return tr.substring(key.length + 1).trim();
                      }
                    }
                  } catch {}
                }
                return "";
              };

              const accountId = body.accountId || getLocalEnv("CF_ACCOUNT_ID") || getLocalEnv("VITE_CF_ACCOUNT_ID") || process.env.CF_ACCOUNT_ID || "";
              const apiToken = body.apiToken || getLocalEnv("CF_API_TOKEN") || getLocalEnv("VITE_CF_API_TOKEN") || process.env.CF_API_TOKEN || "";

              const targetUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
              const fetchHeaders = {
                "Authorization": `Bearer ${apiToken}`,
                "Content-Type": "application/json"
              };

              const cfRes = await fetch(targetUrl, {
                method: "POST",
                headers: fetchHeaders,
                body: JSON.stringify({ prompt, steps })
              });

              if (!cfRes.ok) {
                const errText = await cfRes.text();
                res.writeHead(cfRes.status, corsHeaders);
                res.end(JSON.stringify({ ok: false, error: `Cloudflare returned status ${cfRes.status}: ${errText}` }));
                return;
              }

              const cType = cfRes.headers.get("content-type") || "";
              let dataURI = "";

              if (cType.includes("application/json")) {
                const json = await cfRes.json();
                if (json.dataURI) {
                  dataURI = json.dataURI;
                } else if (json.result && json.result.image) {
                  dataURI = `data:image/jpeg;base64,${json.result.image}`;
                } else if (json.image) {
                  dataURI = `data:image/jpeg;base64,${json.image}`;
                }
              } else {
                // Binary JPEG stream directly from Cloudflare REST API
                const arrayBuf = await cfRes.arrayBuffer();
                const b64 = Buffer.from(arrayBuf).toString("base64");
                dataURI = `data:image/jpeg;base64,${b64}`;
              }

              res.writeHead(200, corsHeaders);
              res.end(JSON.stringify({ ok: true, dataURI }));
            } catch (err) {
              res.writeHead(500, corsHeaders);
              res.end(JSON.stringify({ ok: false, error: err.message || "Failed to generate image via Cloudflare" }));
            }
          });
          return;
        }

        if (pathname === "/api/assets/upload" && req.method === "POST") {
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
              const rawData = body.fileData || body.imageData;
              if (!rawData) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "Missing fileData or imageData in request body" }));
                return;
              }

              const providedFileName = body.fileName || "";
              let ext = providedFileName ? path.extname(providedFileName).toLowerCase() : "";
              if (!ext) {
                if (rawData.startsWith("data:image/jpeg") || rawData.startsWith("data:image/jpg")) ext = ".jpg";
                else if (rawData.startsWith("data:image/png")) ext = ".png";
                else if (rawData.startsWith("data:model/gltf-binary")) ext = ".glb";
                else if (rawData.startsWith("data:video/mp4")) ext = ".mp4";
                else ext = ".png";
              }

              // Category mapping: 0 = Model, 1 = Image, 2 = Video
              let category = body.category !== undefined ? Number(body.category) : -1;
              if (category === -1) {
                if (ext === ".glb" || ext === ".gltf" || ext === ".fbx" || ext === ".obj") {
                  category = 0;
                } else if (ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".avi") {
                  category = 2;
                } else {
                  category = 1;
                }
              }

              let targetDir = this.getPrimaryImagesDirectory();
              if (category === 0) {
                targetDir = this.getPrimaryModelsDirectory();
              } else if (category === 2) {
                targetDir = this.getPrimaryVideosDirectory();
              }

              const baseName = (body.assetName || (providedFileName ? path.basename(providedFileName, ext) : "Asset"))
                .trim()
                .replace(/[^a-zA-Z0-9_\- ]/g, "")
                .replace(/\s+/g, "_");
              const assetId = `${baseName}_${Date.now()}`;

              let base64Clean = rawData;
              if (base64Clean.includes(",")) {
                base64Clean = base64Clean.split(",")[1];
              }
              const fileBuffer = Buffer.from(base64Clean, "base64");
              const safeWriteFile = (targetPath, bufferOrStr, isUtf8 = false) => {
                try {
                  const d = path.dirname(targetPath);
                  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
                  if (isUtf8) {
                    fs.writeFileSync(targetPath, bufferOrStr, "utf-8");
                  } else {
                    fs.writeFileSync(targetPath, bufferOrStr);
                  }
                  return targetPath;
                } catch (writeErr) {
                  const fileName = path.basename(targetPath);
                  const home = (typeof os.homedir === "function" ? os.homedir() : "") || process.env.USERPROFILE || process.env.HOME || "";
                  const subfolder = path.basename(path.dirname(targetPath));
                  const fbDir = home
                    ? (process.platform === "darwin"
                        ? path.join(home, "Library", "Application Support", "ViitorCloud", "Kayunet", "Cuenect", subfolder)
                        : path.join(home, "Documents", "Cuenect", subfolder))
                    : path.join(os.tmpdir(), "Cuenect", subfolder);
                  if (!fs.existsSync(fbDir)) fs.mkdirSync(fbDir, { recursive: true });
                  const fbPath = path.join(fbDir, fileName);
                  if (isUtf8) {
                    fs.writeFileSync(fbPath, bufferOrStr, "utf-8");
                  } else {
                    fs.writeFileSync(fbPath, bufferOrStr);
                  }
                  return fbPath;
                }
              };

              let filePath = path.join(targetDir, `${assetId}${ext}`);
              filePath = safeWriteFile(filePath, fileBuffer);

              let thumbPath = "";
              if (body.thumbnailData) {
                let rawThumb = body.thumbnailData;
                if (rawThumb.includes(",")) rawThumb = rawThumb.split(",")[1];
                thumbPath = path.join(this.getPrimaryImagesDirectory(), `${assetId}_thumb.png`);
                thumbPath = safeWriteFile(thumbPath, Buffer.from(rawThumb, "base64"));
              } else if (category === 2 || category === 1) {
                const generatedThumb = generateMediaThumbnail(filePath, category, assetId, this.getPrimaryImagesDirectory());
                if (generatedThumb) {
                  thumbPath = generatedThumb;
                } else if (category === 1) {
                  thumbPath = filePath;
                }
              }

              let projectPath = null;
              if (body.projectData) {
                projectPath = path.join(this.getPrimaryImagesDirectory(), `${assetId}_project.json`);
                projectPath = safeWriteFile(projectPath, JSON.stringify(body.projectData, null, 2), true);
              }

              const newAsset = {
                AssetID: assetId,
                AssetName: body.assetName || baseName,
                ThumbnailImagePath: thumbPath,
                ModelPath: filePath,
                PlaylistName: body.playlistName || (category === 0 ? "Models" : category === 2 ? "Videos" : "Images"),
                isloaded: false,
                videoDuration: category === 2 ? (body.videoDuration || 0) : 0,
                Category: category,
                fileSizeBytes: fileBuffer.length,
                fileSizeMB: Number((fileBuffer.length / (1024 * 1024)).toFixed(2)),
                smithsonianId: "",
                templateId: body.templateId || (body.projectData && body.projectData.id) || null,
                metadata: {
                  title: body.assetName || baseName,
                  description: body.description || (category === 0 ? "3D Model Asset" : category === 2 ? "Video Asset" : "Graphic Asset"),
                  templateId: body.templateId || (body.projectData && body.projectData.id) || null,
                  projectFile: projectPath,
                  width: body.width,
                  height: body.height
                },
                isWebPreviewable: true,
                isLoadable: true
              };

              if (ext === ".glb") {
                const info = inspectGlb(filePath);
                newAsset.fileSizeBytes = info.fileSizeBytes;
                newAsset.fileSizeMB = info.fileSizeMB;
                newAsset.triangleCount = info.triangleCount;
                newAsset.vertexCount = info.vertexCount;
                newAsset.meshCount = info.meshCount;
                newAsset.dimensions = info.dimensions;
                newAsset.isWebPreviewable = info.isLoadable;
                newAsset.isLoadable = info.isLoadable;
              }

              this.saveAssetToDatabase(newAsset);

              if (this.io) {
                if (this.cachedAssets) {
                  this.io.emit("hologram-asset-list", this.cachedAssets);
                  this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
                }
                if (body.loadImmediately) {
                  const loadPayload = {
                    uuid: newAsset.AssetID,
                    title: newAsset.AssetName,
                    name: newAsset.ModelPath || newAsset.AssetName,
                    action: newAsset.ModelPath || newAsset.AssetName,
                    thumb_image: newAsset.ThumbnailImagePath || "",
                    type: String(newAsset.Category ?? 1),
                    metadata: newAsset.metadata || null
                  };
                  this.io.emit("hologram-asset-action", loadPayload);
                }
              }

              if (this.dashboard) {
                this.dashboard.incrementMessage(
                  "ASSET",
                  `Uploaded asset "${newAsset.AssetName}" (${newAsset.fileSizeMB} MB)`
                );
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, asset: newAsset }));
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message || "Failed to process upload" }));
            }
          });
          return;
        }

        if (pathname === "/api/assets/download-url" && req.method === "POST") {
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
              if (!body.url) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "Missing url in request body" }));
                return;
              }

              const targetUrl = body.url.trim();
              let parsedUrl;
              try {
                parsedUrl = new URL(targetUrl);
              } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "Invalid URL" }));
                return;
              }

              const urlPathname = parsedUrl.pathname;
              let ext = path.extname(urlPathname).toLowerCase();
              if (!ext || ext.length > 5) {
                ext = body.extension ? `.${body.extension.replace(/^\./, "")}` : ".glb";
              }

              let category = body.category !== undefined ? Number(body.category) : -1;
              if (category === -1) {
                if (ext === ".glb" || ext === ".gltf" || ext === ".fbx" || ext === ".obj") {
                  category = 0;
                } else if (ext === ".mp4" || ext === ".mov" || ext === ".webm") {
                  category = 2;
                } else {
                  category = 1;
                }
              }

              let targetDir = this.getPrimaryImagesDirectory();
              if (category === 0) targetDir = this.getPrimaryModelsDirectory();
              else if (category === 2) targetDir = this.getPrimaryVideosDirectory();

              const baseName = (body.assetName || path.basename(urlPathname, ext) || "RemoteAsset")
                .trim()
                .replace(/[^a-zA-Z0-9_\- ]/g, "")
                .replace(/\s+/g, "_");
              const assetId = `${baseName}_${Date.now()}`;
              const filePath = path.join(targetDir, `${assetId}${ext}`);

              const downloadId = `dl_${assetId}`;
              if (this.io) {
                this.io.emit("explore-download-progress", {
                  id: downloadId,
                  title: body.assetName || baseName,
                  status: "downloading",
                  progress: 0,
                  downloadedMB: "0.0",
                  totalMB: "0.0"
                });
              }

              await downloadFileWithProgress(targetUrl, filePath, 0, (progressState) => {
                if (this.io) {
                  this.io.emit("explore-download-progress", {
                    id: downloadId,
                    title: body.assetName || baseName,
                    status: "downloading",
                    progress: progressState.progress,
                    downloadedMB: progressState.downloadedMB,
                    totalMB: progressState.totalMB
                  });
                }
              });

              const stat = fs.statSync(filePath);
              let thumbPath = "";

              if (body.thumbnailUrl) {
                try {
                  thumbPath = path.join(this.getPrimaryImagesDirectory(), `${assetId}_thumb.png`);
                  await downloadFileWithProgress(body.thumbnailUrl, thumbPath, 0);
                } catch {
                  thumbPath = "";
                }
              }
              if (!thumbPath && (category === 2 || category === 1)) {
                const generatedThumb = generateMediaThumbnail(filePath, category, assetId, this.getPrimaryImagesDirectory());
                if (generatedThumb) {
                  thumbPath = generatedThumb;
                } else if (category === 1) {
                  thumbPath = filePath;
                }
              }

              const newAsset = {
                AssetID: assetId,
                AssetName: body.assetName || baseName,
                ThumbnailImagePath: thumbPath,
                ModelPath: filePath,
                PlaylistName: body.playlistName || (category === 0 ? "Models" : category === 2 ? "Videos" : "Images"),
                isloaded: false,
                videoDuration: 0,
                Category: category,
                fileSizeBytes: stat.size,
                fileSizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
                smithsonianId: "",
                metadata: {
                  title: body.assetName || baseName,
                  description: `Imported via URL: ${targetUrl}`,
                  sourceUrl: targetUrl
                },
                isWebPreviewable: true,
                isLoadable: true
              };

              if (ext === ".glb") {
                const info = inspectGlb(filePath);
                newAsset.fileSizeBytes = info.fileSizeBytes;
                newAsset.fileSizeMB = info.fileSizeMB;
                newAsset.triangleCount = info.triangleCount;
                newAsset.vertexCount = info.vertexCount;
                newAsset.meshCount = info.meshCount;
                newAsset.dimensions = info.dimensions;
                newAsset.isWebPreviewable = info.isLoadable;
                newAsset.isLoadable = info.isLoadable;
              }

              this.saveAssetToDatabase(newAsset);

              if (this.io) {
                this.io.emit("explore-download-complete", {
                  id: downloadId,
                  title: newAsset.AssetName,
                  status: "complete",
                  progress: 100,
                  asset: newAsset
                });
                if (this.cachedAssets) {
                  this.io.emit("hologram-asset-list", this.cachedAssets);
                  this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
                }
                if (body.loadImmediately) {
                  const loadPayload = {
                    uuid: newAsset.AssetID,
                    title: newAsset.AssetName,
                    name: newAsset.ModelPath || newAsset.AssetName,
                    action: newAsset.ModelPath || newAsset.AssetName,
                    thumb_image: newAsset.ThumbnailImagePath || "",
                    type: String(newAsset.Category ?? 1),
                    metadata: newAsset.metadata || null
                  };
                  this.io.emit("hologram-asset-action", loadPayload);
                }
              }

              if (this.dashboard) {
                this.dashboard.incrementMessage(
                  "DOWNLOAD",
                  `Downloaded asset "${newAsset.AssetName}" (${newAsset.fileSizeMB} MB)`
                );
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, asset: newAsset }));
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message || "Failed to download asset from URL" }));
            }
          });
          return;
        }

        if (pathname === "/api/assets/delete" && req.method === "POST") {
          const chunks = [];
          req.on("data", (chunk) => chunks.push(chunk));
          req.on("end", () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
              if (!body.assetId) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "Missing assetId" }));
                return;
              }

              // Optional: delete disk file if requested
              if (body.deleteFile && this.cachedAssets && Array.isArray(this.cachedAssets.assetinformation)) {
                const target = this.cachedAssets.assetinformation.find((a) => a && a.AssetID === body.assetId);
                if (target && target.ModelPath && fs.existsSync(target.ModelPath)) {
                  try { fs.unlinkSync(target.ModelPath); } catch {}
                }
                if (target && target.ThumbnailImagePath && target.ThumbnailImagePath !== target.ModelPath && fs.existsSync(target.ThumbnailImagePath)) {
                  try { fs.unlinkSync(target.ThumbnailImagePath); } catch {}
                }
              }

              const removed = this.removeAssetFromDatabase(body.assetId);
              if (this.io && this.cachedAssets) {
                this.io.emit("hologram-asset-list", this.cachedAssets);
                this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, removed }));
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: err.message || "Failed to delete asset" }));
            }
          });
          return;
        }

        if (pathname === "/api/asset-file") {
          const filePathParam = query.get("path") || "";
          if (!filePathParam || !fs.existsSync(filePathParam)) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "File not found" }));
            return;
          }
          const ext = path.extname(filePathParam).toLowerCase();
          const mimeTypes = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".json": "application/json",
            ".glb": "model/gltf-binary"
          };
          const contentType = mimeTypes[ext] || "application/octet-stream";
          res.writeHead(200, { "Content-Type": contentType });
          fs.createReadStream(filePathParam).pipe(res);
          return;
        }

        if (pathname === "/api/model-info") {
          const modelParam = query.get("path") || query.get("file") || "";
          if (!modelParam) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing 'path' or 'file' query parameter" }));
            return;
          }
          const info = inspectGlb(modelParam);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(info));
          return;
        }

        if (pathname === "/api/model") {
          const modelParam = query.get("path") || query.get("file") || "";
          if (!modelParam) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing 'path' or 'file' query parameter" }));
            return;
          }

          const info = inspectGlb(modelParam);
          if (!info.exists || !info.resolvedPath) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Model file not found on server", info }));
            return;
          }

          const force = query.get("force") === "true";
          if (!info.isLoadable && !force) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Model exceeds web preview size or polycount threshold",
                rejectionReason: info.rejectionReason,
                fileSizeMB: info.fileSizeMB,
                triangleCount: info.triangleCount
              })
            );
            return;
          }

          const resolvedFile = info.resolvedPath;
          let stat;
          try {
            stat = fs.statSync(resolvedFile);
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Failed to stat file: ${err.message}` }));
            return;
          }

          const fileSize = stat.size;
          const etag = `W/"${fileSize}-${Math.floor(stat.mtimeMs)}"`;
          const lastModified = stat.mtime.toUTCString();
          const cacheControl = "public, max-age=604800, stale-while-revalidate=86400";

          // Conditional GET check for 304 Not Modified
          const ifNoneMatch = req.headers["if-none-match"];
          const ifModifiedSince = req.headers["if-modified-since"];
          if (
            ifNoneMatch === etag ||
            (ifModifiedSince && new Date(ifModifiedSince) >= stat.mtime)
          ) {
            res.writeHead(304, {
              "ETag": etag,
              "Last-Modified": lastModified,
              "Cache-Control": cacheControl
            });
            res.end();
            return;
          }

          const range = req.headers.range;

          if (range) {
            const parts = range.replace(/bytes=/, "").split("-");
            const start = parseInt(parts[0], 10);
            const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

            if (start >= fileSize || end >= fileSize) {
              res.writeHead(416, {
                "Content-Range": `bytes */${fileSize}`,
                "Cache-Control": cacheControl,
                "ETag": etag
              });
              res.end();
              return;
            }

            const chunksize = end - start + 1;
            const fileStream = fs.createReadStream(resolvedFile, { start, end });
            res.writeHead(206, {
              "Content-Range": `bytes ${start}-${end}/${fileSize}`,
              "Accept-Ranges": "bytes",
              "Content-Length": chunksize,
              "Content-Type": "model/gltf-binary",
              "Cache-Control": cacheControl,
              "ETag": etag,
              "Last-Modified": lastModified
            });
            fileStream.pipe(res);
          } else {
            res.writeHead(200, {
              "Content-Length": fileSize,
              "Accept-Ranges": "bytes",
              "Content-Type": "model/gltf-binary",
              "Cache-Control": cacheControl,
              "ETag": etag,
              "Last-Modified": lastModified
            });
            if (req.method === "HEAD") {
              res.end();
            } else {
              fs.createReadStream(resolvedFile).pipe(res);
            }
          }
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`
          <!DOCTYPE html>
          <html>
          <head>
            <title>Cuenect Hologram Stage Bridge</title>
            <link rel="icon" type="image/x-icon" href="/favicon.ico">
            <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
            <link rel="apple-touch-icon" href="/apple-touch-icon.png">
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #070a13; color: #fff; text-align: center; padding: 40px 20px; }
              .card { background: #0d1222; border: 1px solid #1f2d4d; border-radius: 16px; max-width: 480px; margin: 0 auto; padding: 32px 24px; box-shadow: 0 12px 40px rgba(0,0,0,0.6); }
              .logo { width: 84px; height: 84px; margin-bottom: 8px; filter: drop-shadow(0 0 16px rgba(0, 229, 255, 0.5)); }
              h1 { color: #00e5ff; font-size: 1.4rem; margin: 8px 0 12px 0; letter-spacing: 0.05em; }
              .badge { display: inline-block; padding: 4px 14px; border-radius: 20px; background: rgba(34, 197, 94, 0.15); color: #22c55e; font-weight: 600; font-size: 0.85rem; }
              .info { text-align: left; background: #05070e; padding: 14px; border-radius: 10px; margin-top: 20px; font-family: monospace; font-size: 0.85rem; color: #94a3b8; border: 1px solid #162035; }
            </style>
          </head>
          <body>
            <div class="card">
              <img src="/favicon.png" alt="Cuenect Hologram Stage" class="logo" />
              <h1>CUENECT STAGE BRIDGE</h1>
              <div class="badge">● Online (Port ${this.port})</div>
              <div class="info">
                Active Connections: ${this.activeSocketIOUsers.size}<br>
                Uptime: ${Math.round(process.uptime())}s<br>
                Local URL: http://${this.host || getMachineIPAddresses(this.host)[0]}:${this.port}
                ${this.publicTunnelUrl ? `<br>Public URL: ${this.publicTunnelUrl}` : ""}
              </div>
            </div>
          </body>
          </html>
        `);
      });

      // 2. Attach Socket.IO Server (sole transport — Unity and the web/mobile
      // controllers all speak Socket.IO exclusively; there is no raw-WebSocket fallback)
      this.io = new SocketIOServer(this.httpServer, {
        cors: {
          origin: "*",
          methods: ["GET", "POST"]
        },
        pingTimeout: 30000,
        pingInterval: 20000,
        allowEIO3: true
      });

      this.setupSocketIOEvents();

      this.httpServer.on("error", (err) => {
        if (err.code === "EADDRINUSE") {
          const friendlyError = `Port ${this.port} is already in use by another application or server instance.`;
          if (this.dashboard) {
            this.dashboard.setAlert("error", "PORT IN USE", `${friendlyError} Run 'taskkill /F /IM cuenect-server.exe' or start with --port <other_port>.`);
          }
          reject(new Error(friendlyError));
        } else {
          if (this.dashboard) {
            this.dashboard.setAlert("error", "SERVER ERROR", err.message);
          }
          reject(err);
        }
      });

      this.httpServer.listen(this.port, () => {
        resolve();
      });
    });
  }

  /** True when the candidate equals the stage secret. Constant-time compare. */
  isValidStageSecret(candidate) {
    if (typeof candidate !== "string" || candidate.length === 0) return false;
    const given = Buffer.from(candidate);
    const expected = Buffer.from(this.stageSecret);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  /** A socket may act as a stage when it logged in with the secret, presents it now, or legacy logins are allowed. */
  isStageAuthorised(socket, payload) {
    return (
      this.roles.get(socket.id) === "stage" ||
      this.isValidStageSecret(payload && payload.secret) ||
      this.allowLegacyStageLogin
    );
  }

  warn(message) {
    if (this.dashboard) {
      this.dashboard.log("WARN", message);
    } else {
      console.warn("[SignalingServer] " + message);
    }
  }

  /**
   * B-016. True when this stage-mutating command must be dropped: another controller holds the lock. Stages are never
   * blocked, and an unclaimed stage (no holder) stays open to everyone, so a reload or a crashed operator cannot lock the
   * stage for good.
   */
  isBlockedByControlLock(socket, eventName) {
    if (!this.enforceControlLock) return false;
    if (!STAGE_MUTATING_EVENTS.has(eventName)) return false;
    if (this.roles.get(socket.id) === "stage") return false;
    if (this.controlHolder === null || this.controlHolder === socket.id) return false;
    return true;
  }

  rejectBlockedCommand(socket, eventName) {
    this.warn(`Dropped "${eventName}" from ${this.activeSocketIOUsers.get(socket.id) || socket.id}: control is held by another operator`);
    this.sendControlState(socket.id);
  }

  /**
   * A single operator should never have to ask themselves for permission.
   * If exactly one controller is connected, it owns the stage - this also
   * recovers the common case of reloading the page while a stale socket from
   * the previous session still holds the lock.
   */
  claimIfSoleController() {
    const controllers = [];
    for (const [id, role] of this.roles.entries()) {
      if (role === "controller") controllers.push(id);
    }
    if (controllers.length === 1) {
      this.controlHolder = controllers[0];
    }
  }

  /**
   * Hand control to any remaining controller so the stage is never left
   * unowned while an operator is connected.
   */
  promoteNextController() {
    for (const [id, role] of this.roles.entries()) {
      if (role === "controller") {
        this.controlHolder = id;
        return;
      }
    }
  }

  /**
   * Tell every client who holds control. Each socket receives its own view so
   * the client does not have to know its own socket id.
   */
  broadcastControlState() {
    const holderName = this.controlHolder
      ? this.activeSocketIOUsers.get(this.controlHolder) || null
      : null;

    const operators = [];
    for (const [id, role] of this.roles.entries()) {
      if (role !== "controller") continue;
      operators.push({
        name: this.activeSocketIOUsers.get(id) || "operator",
        hasControl: id === this.controlHolder
      });
    }

    for (const [id] of this.roles.entries()) {
      this.sendControlState(id, holderName, operators);
    }
  }

  /** One socket's view of the lock. */
  sendControlState(id, holderName, operators) {
    const target = this.io.sockets.sockets.get(id);
    if (!target) return;
    if (holderName === undefined) {
      holderName = this.controlHolder ? this.activeSocketIOUsers.get(this.controlHolder) || null : null;
    }
    if (operators === undefined) {
      operators = [];
      for (const [opId, role] of this.roles.entries()) {
        if (role !== "controller") continue;
        operators.push({ name: this.activeSocketIOUsers.get(opId) || "operator", hasControl: opId === this.controlHolder });
      }
    }
    target.emit("control-lock-state", {
      holderName,
      youHaveControl: id === this.controlHolder,
      locked: this.controlHolder !== null,
      operators
    });
  }

  /**
   * Get serialized array of all registered stages and their state.
   */
  getStageRoster() {
    return Array.from(this.stages.values()).map((s) => ({
      stageId: s.stageId,
      displayName: s.displayName,
      group: s.group || "Default",
      online: Boolean(s.online),
      currentModel: s.currentModel || null,
      displayMode: s.displayMode || "2D",
      lastSeen: s.lastSeen || Date.now()
    }));
  }

  /**
   * Broadcast current stage roster to all connected sockets.
   */
  broadcastStageRoster() {
    if (!this.io) return;
    const roster = this.getStageRoster();
    this.io.emit("stage-roster-update", { stages: roster });
  }

  /**
   * Register or update a Unity stage node with unique stageId, name, and group.
   */
  registerStage(socket, payload = {}) {
    // B-009: only a socket that proved it is a stage may register as one.
    if (!this.isStageAuthorised(socket, payload)) {
      this.warn(`Refused stage-register from ${socket.handshake && socket.handshake.address || "unknown"}: no valid stage secret`);
      return null;
    }
    const systemId = payload.systemId ? String(payload.systemId).trim() : null;
    let stageId = (payload.stageId && payload.stageId.trim().length > 0) ? String(payload.stageId).trim() : null;
    let displayName = (payload.displayName && payload.displayName.trim().length > 0) ? String(payload.displayName).trim() : null;
    let group = payload.group ? String(payload.group).trim() : "Default";

    // 1. If this physical machine (systemId) is already registered, reuse its persistent identity
    if (systemId && this.systemToStage.has(systemId)) {
      const stored = this.systemToStage.get(systemId);
      stageId = stageId || stored.stageId;
      displayName = displayName || stored.displayName;
      group = (group && group !== "Default") ? group : (stored.group || "Default");
    }

    // 2. If payload has explicit stageId (e.g. from stage_config.json or CLI flags), use it
    if (!stageId && payload.stageId && payload.stageId.trim().length > 0) {
      stageId = payload.stageId.trim();
    }

    // 3. If still unassigned, generate the next sequential stage ID and display name
    if (!stageId) {
      let counter = 1;
      while (true) {
        const candidate = `stage_${String(counter).padStart(2, "0")}`;
        const inUseByOther = Array.from(this.systemToStage.entries()).some(
          ([sys, data]) => data.stageId === candidate && sys !== systemId
        );
        if (!inUseByOther) {
          stageId = candidate;
          if (!displayName) {
            displayName = `Stage ${String(counter).padStart(2, "0")}`;
          }
          break;
        }
        counter++;
      }
    }

    if (!displayName) {
      displayName = `Stage ${stageId}`;
    }

    // 4. Save persistent mapping for this hardware systemId
    if (systemId) {
      this.systemToStage.set(systemId, { stageId, displayName, group });
      this.saveSystemRegistry();
    }

    // Clean up previous mapping if this socket had a different stageId
    const prevStageId = this.socketToStageId.get(socket.id);
    if (prevStageId && prevStageId !== stageId && this.stages.has(prevStageId)) {
      const prevInfo = this.stages.get(prevStageId);
      prevInfo.online = false;
      prevInfo.socketId = null;
    }

    this.roles.set(socket.id, "stage");
    this.socketToStageId.set(socket.id, stageId);
    this.activeSocketIOUsers.set(socket.id, displayName);

    // Join Socket.IO rooms for targeted multicast & broadcast
    socket.join(`stage:${stageId}`);
    socket.join("stages:all");
    if (group) {
      socket.join(`group:${group}`);
    }

    const existing = this.stages.get(stageId) || {};
    const stageInfo = {
      ...existing,
      stageId,
      socketId: socket.id,
      displayName,
      group,
      systemId: systemId || existing.systemId || null,
      online: true,
      currentModel: payload.currentModel !== undefined ? payload.currentModel : (existing.currentModel || null),
      displayMode: payload.displayMode !== undefined ? payload.displayMode : (existing.displayMode || "2D"),
      lastSeen: Date.now()
    };

    this.stages.set(stageId, stageInfo);

    if (this.dashboard) {
      this.dashboard.incrementMessage("STAGE", `Stage "${stageInfo.displayName}" (${stageId}) online in [${stageInfo.group}]`);
    }

    // Acknowledge registration to the stage with assigned identity
    socket.emit("stage-registered", {
      success: true,
      stageId,
      displayName: stageInfo.displayName,
      group: stageInfo.group,
      systemId
    });

    // Deliver QR code / connection info to stage
    const connectUrl = this.getWebConnectUrl();
    socket.emit("qr-code", { action: "show", url: connectUrl });
    socket.emit("message", `QRCodeURL#${connectUrl}`);

    // Broadcast updated roster to all controllers & stages
    this.broadcastStageRoster();
    return stageInfo;
  }

  /**
   * Update active model, display mode, or metadata for a registered stage.
   */
  updateStageState(socket, payload = {}) {
    const stageId = this.socketToStageId.get(socket.id) || payload.stageId;
    if (!stageId || !this.stages.has(stageId)) return;

    const info = this.stages.get(stageId);
    if (payload.currentModel !== undefined) info.currentModel = payload.currentModel;
    if (payload.displayMode !== undefined) info.displayMode = payload.displayMode;
    if (payload.displayName !== undefined) info.displayName = payload.displayName;
    if (payload.group !== undefined) info.group = payload.group;
    info.lastSeen = Date.now();

    if (this.dashboard && payload.currentModel !== undefined) {
      this.dashboard.incrementMessage("STAGE", `Stage "${info.displayName}" model: ${payload.currentModel || "none"}`);
    }

    this.broadcastStageRoster();
  }

  /**
   * Dispatch a targeted command to one, many, or all stages.
   */
  dispatchTargetedCommand(socket, envelope = {}) {
    if (!envelope || typeof envelope !== "object") return;
    const { targets, targetEvent, event, data } = envelope;
    const eventName = targetEvent || event;
    if (!eventName || typeof eventName !== "string") return;

    if (!RELAYABLE_EVENTS.has(eventName)) {
      if (this.dashboard) {
        this.dashboard.log("WARN", `Dropped non-allowlisted dispatched event: "${eventName}"`);
      }
      return;
    }

    if (this.isBlockedByControlLock(socket, eventName)) {
      this.rejectBlockedCommand(socket, eventName);
      return;
    }

    // Merge incoming catalog if asset list is being forwarded
    if (eventName === "hologram-asset-list" && data) {
      this.cachedAssets = this.mergeIncomingStageCatalog(data);
    }

    // Broadcast to ALL stages if targets is "*", "all", or unspecified
    const isBroadcast =
      !targets ||
      targets === "*" ||
      targets === "all" ||
      (Array.isArray(targets) && (targets.includes("*") || targets.includes("all")));

    if (isBroadcast) {
      this.io.to("stages:all").emit(eventName, data);
      if (this.dashboard) {
        this.dashboard.incrementMessage("DISPATCH", `Broadcast "${eventName}" to all stages`);
      }
      return;
    }

    // Multicast to targeted stage IDs or group names
    const targetList = (Array.isArray(targets) ? targets : [targets]).filter(
      (t) => typeof t === "string" && t.trim().length > 0
    );
    if (targetList.length === 0) {
      if (this.dashboard) {
        this.dashboard.incrementMessage("DISPATCH", `Dropped "${eventName}" (empty target list)`);
      }
      return;
    }

    let broadcaster = this.io;
    for (const t of targetList) {
      const trimmed = t.trim();
      if (trimmed.startsWith("stage:") || trimmed.startsWith("group:")) {
        broadcaster = broadcaster.to(trimmed);
      } else {
        broadcaster = broadcaster.to(`stage:${trimmed}`);
      }
    }
    broadcaster.emit(eventName, data);

    if (this.dashboard) {
      this.dashboard.incrementMessage("DISPATCH", `Routed "${eventName}" to [${targetList.join(", ")}]`);
    }
  }

  setupSocketIOEvents() {
    this.io.on("connection", (socket) => {
      const clientIp = socket.handshake.address || "127.0.0.1";
      const shortId = socket.id.substring(0, 5);
      const defaultName = `Client_${shortId}`;
      this.activeSocketIOUsers.set(socket.id, defaultName);
      this.roles.set(socket.id, "controller");
      if (this.dashboard) {
        this.dashboard.addUser(defaultName);
      }

      // ── Multi-Stage Orchestration Listeners ─────────────────────────────
      socket.on("stage-register", (payload) => {
        this.registerStage(socket, payload);
      });

      socket.on("stage-state-update", (payload) => {
        this.updateStageState(socket, payload);
      });

      socket.on("dispatch-command", (envelope) => {
        this.dispatchTargetedCommand(socket, envelope);
      });

      socket.on("get-stages-roster", (callback) => {
        const roster = this.getStageRoster();
        if (typeof callback === "function") {
          callback({ stages: roster });
        } else {
          socket.emit("stage-roster-update", { stages: roster });
        }
      });

      // ── Shared playlist ────────────────────────────────────────────────
      socket.on("playlist-get", (callback) => {
        const payload = this.getPlaylistPayload();
        if (typeof callback === "function") {
          callback(payload);
        } else {
          socket.emit("playlist-update", payload);
        }
      });

      socket.on("playlist-save", (payload) => {
        if (this.roles.get(socket.id) !== "controller") {
          return;
        }
        const clean = this.sanitizePlaylist(payload);
        if (!clean) {
          if (this.dashboard) this.dashboard.log("WARN", "Rejected malformed playlist-save payload");
          return;
        }
        this.playlist = { ...clean, updatedAt: Date.now(), initialized: true };
        this.savePlaylistToDisk();
        socket.broadcast.emit("playlist-update", this.getPlaylistPayload());
        this.slideshow.playlistChanged();
        if (this.dashboard) {
          this.dashboard.incrementMessage("PLAYLIST", `Saved shared playlist (${clean.ids.length} items)`);
        }
      });

      // ── Relay-driven slideshow ─────────────────────────────────────────
      socket.on("slideshow-get", (callback) => {
        const state = this.slideshow.getState();
        if (typeof callback === "function") {
          callback(state);
        } else {
          socket.emit("slideshow-state", state);
        }
      });

      const slideshowCommands = {
        "slideshow-start": (payload) => {
          const index = payload && Number.isInteger(payload.index) ? payload.index : 0;
          const targets = payload && (typeof payload.targets === "string" || Array.isArray(payload.targets)) ? payload.targets : "*";
          const started = this.slideshow.start(index, targets, this.activeSocketIOUsers.get(socket.id) || "");
          if (!started) {
            socket.emit("slideshow-error", { message: "Playlist is empty or none of its assets exist" });
          }
        },
        "slideshow-stop": () => this.slideshow.stop(),
        "slideshow-next": () => this.slideshow.next(),
        "slideshow-prev": () => this.slideshow.prev(),
        "slideshow-pause": () => this.slideshow.pause(),
        "slideshow-resume": () => this.slideshow.resume()
      };
      for (const [commandName, run] of Object.entries(slideshowCommands)) {
        socket.on(commandName, (payload) => {
          if (this.roles.get(socket.id) !== "controller") {
            return;
          }
          if (this.isBlockedByControlLock(socket, commandName)) {
            this.rejectBlockedCommand(socket, commandName);
            return;
          }
          run(payload);
        });
      }

      // ── Shared template instances ──────────────────────────────────────
      socket.on("template-instances-get", (callback) => {
        const payload = this.getTemplateInstancesPayload();
        if (typeof callback === "function") {
          callback(payload);
        } else {
          socket.emit("template-instances-update", payload);
        }
      });

      socket.on("template-instance-save", (record) => {
        if (this.roles.get(socket.id) !== "controller") {
          return;
        }
        const clean = this.sanitizeTemplateInstance(record);
        if (!clean) {
          if (this.dashboard) this.dashboard.log("WARN", "Rejected malformed template-instance-save payload");
          return;
        }
        this.upsertTemplateInstance(clean);
        this.saveTemplateInstancesToDisk();
        socket.broadcast.emit("template-instances-update", this.getTemplateInstancesPayload());
      });

      socket.on("template-instance-delete", (payload) => {
        if (this.roles.get(socket.id) !== "controller") {
          return;
        }
        const id = payload && typeof payload.id === "string" && payload.id.length <= 300 ? payload.id : null;
        if (!id) {
          return;
        }
        const before = this.templateInstances.length;
        this.templateInstances = this.templateInstances.filter((i) => i.id !== id && i.assetId !== id);
        if (this.templateInstances.length !== before) {
          this.saveTemplateInstancesToDisk();
          socket.broadcast.emit("template-instances-update", this.getTemplateInstancesPayload());
        }
      });

      socket.on("stage-purge-offline", () => {
        let changed = false;
        for (const [sId, s] of this.stages.entries()) {
          if (!s.online) {
            this.stages.delete(sId);
            changed = true;
          }
        }
        if (changed) {
          this.broadcastStageRoster();
        }
      });
      // ────────────────────────────────────────────────────────────────────

      socket.on("login", (data) => {
        const username = (typeof data === "string" ? data : (data && data.name)) || defaultName;
        const secret = (typeof data === "object" && data) ? data.secret : undefined;
        const claimsStage = username === "Unity_Stage" || Boolean(data && typeof data === "object" && data.role === "stage");
        const secretOk = this.isValidStageSecret(secret);
        const role = (secretOk || (claimsStage && this.allowLegacyStageLogin)) ? "stage" : "controller";
        if (claimsStage && role !== "stage") {
          this.warn(`Login as "${username}" claimed the stage role without a valid secret; treated as a controller`);
        }
        this.roles.set(socket.id, role);

        if (this.dashboard && this.activeSocketIOUsers.has(socket.id)) {
          this.dashboard.removeUser(this.activeSocketIOUsers.get(socket.id));
        }
        this.activeSocketIOUsers.set(socket.id, username);

        if (this.dashboard) {
          this.dashboard.addUser(username);
        }

        const localIps = getMachineIPAddresses(this.host);
        const primaryLocalIp = this.host || localIps[0] || "127.0.0.1";
        const stageRoster = this.getStageRoster();

        socket.emit("login_response", {
          success: true,
          users: Array.from(this.activeSocketIOUsers.values()),
          stages: stageRoster,
          serverInfo: {
            localIp: primaryLocalIp,
            localIps: localIps,
            port: this.port,
            localUrl: `http://${primaryLocalIp}:${this.port}`,
            publicUrl: this.publicTunnelUrl || null,
            isTunnel: Boolean(this.publicTunnelUrl)
          }
        });

        socket.broadcast.emit("user_joined", {
          user: username,
          users: Array.from(this.activeSocketIOUsers.values())
        });

        // First controller in owns the stage; later ones join as observers until
        // they explicitly request control.
        if (role === "controller" && this.controlHolder === null) {
          this.controlHolder = socket.id;
        }
        this.claimIfSoleController();
        this.broadcastControlState();

        // Deliver catalog and stage roster to controller sockets
        if (role === "controller") {
          socket.emit("stage-roster-update", { stages: stageRoster });
          socket.emit("playlist-update", this.getPlaylistPayload());
          socket.emit("template-instances-update", this.getTemplateInstancesPayload());
          socket.emit("slideshow-state", this.slideshow.getState());
          this.replayWebviewState(socket);
          if (this.cachedAssets) {
            socket.emit("hologram-asset-list", this.cachedAssets);
            const assetStr = typeof this.cachedAssets === "string" ? this.cachedAssets : JSON.stringify(this.cachedAssets);
            socket.emit("message", `SendingAssets#${assetStr}`);
          }
        }

        // Auto-register legacy or new stage logins
        if (role === "stage") {
          const stageId = (data && data.stageId) ? String(data.stageId).trim() : (username === "Unity_Stage" ? `stage_${shortId}` : username);
          const displayName = (data && data.displayName) ? String(data.displayName).trim() : (username === "Unity_Stage" ? `Stage ${shortId}` : username);
          const group = (data && data.group) ? String(data.group).trim() : "Default";
          this.registerStage(socket, {
            stageId,
            displayName,
            group,
            currentModel: data?.currentModel,
            displayMode: data?.displayMode
          });
        }
      });

      // Control ownership: a single operator drives the stage at a time so two
      // controllers cannot fight over the same model during a live show.
      socket.on("control-request", () => {
        if (this.roles.get(socket.id) !== "controller") return;
        const previous = this.controlHolder;
        this.controlHolder = socket.id;
        if (this.dashboard) {
          this.dashboard.incrementMessage(
            "CONTROL",
            `${this.activeSocketIOUsers.get(socket.id) || "operator"} took control` +
              (previous && previous !== socket.id ? " (was " + (this.activeSocketIOUsers.get(previous) || "another operator") + ")" : "")
          );
        }
        this.broadcastControlState();
      });

      socket.on("control-release", () => {
        if (this.controlHolder !== socket.id) return;
        this.controlHolder = null;
        if (this.dashboard) {
          this.dashboard.incrementMessage("CONTROL", `${this.activeSocketIOUsers.get(socket.id) || "operator"} released control`);
        }
        this.broadcastControlState();
      });

      socket.on("explore-download-start", (payload) => {
        const model = payload?.model || payload;
        const initiator = payload?.initiator || (this.roles.get(socket.id) === "stage" ? "unity" : "web");
        const modelId = model?.smithsonianId || model?.id;
        if (model && modelId && model.modelUrl) {
          model.id = modelId;
          model.smithsonianId = modelId;
          this.triggerExploreDownload(model, initiator);
        }
      });

      // Relay only allowed stage events
      socket.onAny((eventName, ...args) => {
        if (
          eventName === "explore-download-start" ||
          eventName === "stage-register" ||
          eventName === "stage-state-update" ||
          eventName === "dispatch-command" ||
          eventName === "get-stages-roster" ||
          eventName === "playlist-get" ||
          eventName === "playlist-save" ||
          eventName === "slideshow-get" ||
          eventName === "slideshow-start" ||
          eventName === "slideshow-stop" ||
          eventName === "slideshow-next" ||
          eventName === "slideshow-prev" ||
          eventName === "slideshow-pause" ||
          eventName === "slideshow-resume" ||
          eventName === "template-instances-get" ||
          eventName === "template-instance-save" ||
          eventName === "template-instance-delete" ||
          eventName === "stage-registered" ||
          eventName === "stage-roster-update"
        ) {
          return;
        }
        if (!RELAYABLE_EVENTS.has(eventName)) {
          if (eventName !== "login" && eventName !== "disconnect") {
            if (this.dashboard) this.dashboard.log("WARN", `Dropped non-allowlisted event: "${eventName}"`);
          }
          return;
        }

        const isStage = this.roles.get(socket.id) === "stage";

        // B-015: health reports and ping answers come from the stage only; a controller must not be able to put numbers
        // on another controller's diagnostics screen.
        if ((eventName === "stage-diagnostics" || eventName === "stage-pong") && !isStage) {
          return;
        }

        if (this.isBlockedByControlLock(socket, eventName)) {
          this.rejectBlockedCommand(socket, eventName);
          return;
        }

        if (isStage && eventName === "hologram-asset-list") {
          this.cachedAssets = this.mergeIncomingStageCatalog(args[0]);
          args[0] = this.cachedAssets;
        } else if (isStage && eventName === "message" && typeof args[0] === "string" && args[0].startsWith("SendingAssets#")) {
          try {
            const jsonPart = args[0].substring(args[0].indexOf("#") + 1);
            this.cachedAssets = this.mergeIncomingStageCatalog(JSON.parse(jsonPart));
            args[0] = `SendingAssets#${JSON.stringify(this.cachedAssets)}`;
          } catch {}
        } else if (!isStage && eventName === "message" && typeof args[0] === "string") {
          if (args[0].startsWith("ReqAsset")) {
            this.loadLocalAssetDatabase();
            if (this.cachedAssets) {
              socket.emit("hologram-asset-list", this.cachedAssets);
              socket.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
            }
            return; // Serve authoritative database directly and do NOT broadcast ReqAsset to stage!
          } else if (args[0].startsWith("ModelImageRequest#")) {
            const assetId = args[0].substring(args[0].indexOf("#") + 1).trim();
            const list = this.cachedAssets?.assetinformation || [];
            const found = list.find((a) => a && a.AssetID === assetId);
            if (found) {
              let tPath = found.ThumbnailImagePath;
              if ((!tPath || tPath === "#" || !fs.existsSync(tPath)) && found.ModelPath && fs.existsSync(found.ModelPath)) {
                const cat = found.Category !== undefined ? Number(found.Category) : 0;
                const ext = path.extname(found.ModelPath).toLowerCase();
                const isVid = cat === 2 || [".mp4", ".mov", ".avi", ".webm"].includes(ext);
                const isImg = cat === 1 || [".png", ".jpg", ".jpeg", ".webp"].includes(ext);
                if (isVid || isImg) {
                  const gen = generateMediaThumbnail(found.ModelPath, isVid ? 2 : 1, found.AssetID, this.getPrimaryImagesDirectory());
                  if (gen) {
                    found.ThumbnailImagePath = gen;
                    tPath = gen;
                  }
                }
              }
              if (tPath && tPath !== "#" && fs.existsSync(tPath)) {
                try {
                  const ext = path.extname(tPath).toLowerCase();
                  const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png";
                  const b64 = fs.readFileSync(tPath).toString("base64");
                  socket.emit("message", `ModelImageReceving#${assetId}#data:${mime};base64,${b64}`);
                } catch {}
              }
            }
          }
        } else if (eventName === "delete-asset") {
          const payload = args[0] || {};
          const assetId = payload.assetId || payload.id;
          if (assetId) {
            if (payload.deleteFile !== false && this.cachedAssets && Array.isArray(this.cachedAssets.assetinformation)) {
              const target = this.cachedAssets.assetinformation.find((a) => a && a.AssetID === assetId);
              if (target && target.ModelPath && fs.existsSync(target.ModelPath)) {
                try { fs.unlinkSync(target.ModelPath); } catch {}
              }
              if (target && target.ThumbnailImagePath && target.ThumbnailImagePath !== target.ModelPath && fs.existsSync(target.ThumbnailImagePath)) {
                try { fs.unlinkSync(target.ThumbnailImagePath); } catch {}
              }
            }
            this.removeAssetFromDatabase(assetId);
            if (this.io && this.cachedAssets) {
              this.io.emit("hologram-asset-list", this.cachedAssets);
              this.io.emit("message", `SendingAssets#${JSON.stringify(this.cachedAssets)}`);
              // Inform Unity Stage to immediately drop the asset from in-memory list & scene
              this.io.emit("message", `DeleteAsset#${assetId}`);
              this.io.emit("stage-message", `DeleteAsset#${assetId}`);
              this.io.emit("delete-asset", { assetId });
            }
          }
        }

        // Categorize event for friendly dashboard display
        if (this.dashboard) {
          const payload = args[0] || {};
          switch (eventName) {
            case "hologram-asset-action": {
              const name = payload.title || payload.name || payload.AssetName || "3D Asset";
              this.dashboard.incrementMessage("ASSET", `Displaying asset "${name}"`);
              break;
            }
            case "hologram-model-action": {
              this.dashboard.incrementMessage("MODEL", `Control: ${payload.action || "snap"}`);
              break;
            }
            case "hologram-joystick-action": {
              const now = Date.now();
              if (!this.lastJoystickLog || now - this.lastJoystickLog > 1000) {
                this.lastJoystickLog = now;
                this.dashboard.incrementMessage("JOYSTICK", "D-Pad motion active");
              } else {
                this.dashboard.incrementMessage();
              }
              break;
            }
            case "hologram-video-action": {
              this.dashboard.incrementMessage("VIDEO", "Video playback control packet");
              break;
            }
            case "hologram-action": {
              this.dashboard.incrementMessage("MODE", `Movable mode: ${payload.action || "rotate"}`);
              break;
            }
            case "StereoSettingsActionKey": {
              this.dashboard.incrementMessage("STEREO", `SBS optical calibration (IPD: ${payload.ipd || 0.065})`);
              break;
            }
            case "hologram-camera-orthographic-action": {
              this.dashboard.incrementMessage("CAMERA", `Orthographic toggle: ${payload.isOrthographic}`);
              break;
            }
            case "hologram-display-mode-action": {
              const modeLabels = ["2D", "Stereoscopic (SBS)", "HOLO Stereoscopic", "KMAX Stereoscopic"];
              const label = payload.modeName || modeLabels[payload.mode] || "unknown";
              this.dashboard.incrementMessage("DISPLAY", `Display mode: ${label}`);
              break;
            }
            case "hologram-default-display-mode-action": {
              const modeLabels = ["2D", "Stereoscopic (SBS)", "HOLO Stereoscopic", "KMAX Stereoscopic"];
              const label = payload.modeName || modeLabels[payload.mode] || "unknown";
              this.dashboard.incrementMessage("DEFAULT_DISPLAY", `Default display mode: ${label}`);
              break;
            }
            case "hologram-environment-action": {
              const presetLabels = ["Void (black)", "Space"];
              const label = payload.presetName || presetLabels[payload.preset] || "unknown";
              this.dashboard.incrementMessage("ENV", `Stage environment: ${label}`);
              break;
            }
            case "hologram-quality-tier-action": {
              const tierLabels = ["Very Low", "Low", "Medium", "High", "Ultra", "Custom"];
              const label = payload.tierName || tierLabels[payload.tier] || "unknown";
              this.dashboard.incrementMessage("QUALITY", `Graphics quality: ${label}`);
              break;
            }
            case "hologram-model-transform": {
              const now = Date.now();
              if (!this.lastTransformLog || now - this.lastTransformLog > 1000) {
                this.lastTransformLog = now;
                this.dashboard.incrementMessage("TRANSFORM", `Pose: yaw=${Math.round(payload.yaw || 0)}° pitch=${Math.round(payload.pitch || 0)}° scale=${(payload.scale || 1).toFixed(2)}`);
              } else {
                this.dashboard.incrementMessage();
              }
              break;
            }
            case "message":
            case "ping":
            case "pong": {
              this.dashboard.incrementMessage();
              break;
            }
            default:
              this.dashboard.incrementMessage("RELAY", `Event: "${eventName}"`);
              break;
          }
        }

        // Suppress broadcasting catalog queries to avoid flooding Unity Stage
        if ((eventName === "message" || eventName === "stage-message") && typeof args[0] === "string") {
          if (args[0].startsWith("ReqAsset")) {
            return;
          }
        }

        if (isStage && eventName === "stage-message" && typeof args[0] === "string") {
          this.cacheWebviewMessage(socket.id, args[0]);
        }

        // Broadcast to all other Socket.IO clients
        socket.broadcast.emit(eventName, ...args);
      });

      socket.on("error", (err) => {
        if (this.dashboard) {
          this.dashboard.log("ERROR", `Socket error (${shortId}): ${err.message || err}`);
        }
      });

      socket.on("disconnect", (reason) => {
        const username = this.activeSocketIOUsers.get(socket.id);
        this.activeSocketIOUsers.delete(socket.id);
        this.roles.delete(socket.id);

        // Stage disconnection handling
        const stageId = this.socketToStageId.get(socket.id);
        if (stageId) {
          this.socketToStageId.delete(socket.id);
          if (this.stages.has(stageId)) {
            const info = this.stages.get(stageId);
            info.online = false;
            info.socketId = null;
            info.lastSeen = Date.now();
            this.broadcastStageRoster();
            if (this.dashboard) {
              this.dashboard.incrementMessage("STAGE", `Stage "${info.displayName}" (${stageId}) disconnected`);
            }
          }
        }

        // Never leave the stage locked to a socket that is gone.
        if (this.controlHolder === socket.id) {
          this.controlHolder = null;
          this.promoteNextController();
        }
        this.claimIfSoleController();
        this.broadcastControlState();

        if (this.dashboard && username) {
          this.dashboard.removeUser(username);
        }

        if (username) {
          socket.broadcast.emit("user_left", {
            user: username,
            users: Array.from(this.activeSocketIOUsers.values())
          });
        }
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      let pending = 0;
      const checkDone = () => {
        pending--;
        if (pending <= 0) resolve();
      };

      if (this.io) {
        pending++;
        this.io.close(() => checkDone());
        this.io = null;
      }

      if (this.httpServer) {
        pending++;
        this.httpServer.close(() => checkDone());
        this.httpServer = null;
      }

      if (pending === 0) {
        resolve();
      }
    });
  }
}

module.exports = {
  SignalingServer
};
