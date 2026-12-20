import { URL } from "url";
import fetch, { RequestInit, HeadersInit, BodyInit } from "node-fetch";
import pRetry from "p-retry";
import { app, BrowserWindow, ipcMain } from "electron";
import https from "https";
import httpsProxyAgent from "https-proxy-agent";
import fs from "fs-extra";
import path from "path";
import { pipeline } from "stream";
import { promisify } from "util";
import { MirrorDirMeta, PostShadersBody, EmusakGameNames, EmusakShaders, EmusakShaderVariants, GameBananaSearchGameResult, GameBananaSearchModResult, GameBananaFile, EdenShaderVariants } from "../../types";
import { getPlatformAssetPattern, pickNewestRelease } from "../updater/releaseFeed";
import { EdenCacheError } from "../eden/edenCache";

const pipelineAsync = promisify(pipeline);

const USER_AGENT = `EmuSAK/${app.getVersion()}`;
const SHADER_REPOSITORY_URL = "https://ryusak-shader-backend.azurewebsites.net/";
// Eden shaders have a server of their own. Eden caches only ever go to it, and Ryubing caches never do.
const EDEN_SHADER_REPOSITORY_URL = "https://emusak-eden-shaders.azurewebsites.net/";

export enum HTTP_PATHS {
  COMMUNITY_SAVES_LIST = "metadata/savegames.json",
  COMMUNITY_SAVES_DOWNLOAD = "savegames/{file_name}",
  SHADERS_LIST_PC   = "metadata/shader_count_spirv.json",
  SHADERS_LIST_MAC  = "metadata/shader_count_macos.json",
  SHADERS_VARIANTS_PC = "metadata/shader_variants_spirv.json",
  SHADERS_VARIANTS_MAC = "metadata/shader_variants_macos.json",
  GAME_NAMES        = "metadata/game-names.json",
  SHADERS_MIN_VER   = "metadata/shader_min_version.txt",
  SHADERS_ZIP_PC    = "shaders/spirv/{title_id}.zip",
  SHADERS_ZIP_MAC   = "shaders/macos/{title_id}.zip",
  THRESHOLD         = "metadata/threshold.txt",
}

export enum EDEN_HTTP_PATHS {
  SHADERS_LIST      = "metadata/shader_count_eden.json",
  SHADERS_VARIANTS  = "metadata/shader_variants_eden.json",
  GAME_NAMES        = "metadata/game-names.json",
  THRESHOLD         = "metadata/threshold.txt",
  SHADERS_ZIP       = "shaders/eden/variants/{cache_key}/{title_id}.zip",
  UPLOAD            = "upload/",
}

export enum OTHER_URLS {
  // The release list, not GitHub's "Latest" release: see pickNewestRelease in updater/releaseFeed.ts.
  RELEASE_INFO            = "https://api.github.com/repos/Casual-Gamer8001/EmuSAK/releases?per_page=10",
  COMPAT_CSV              = "https://git.ryujinx.app/projects/Ryubing/raw/branch/master/docs/compatibility.csv",
  ESHOP_DATA              = "https://ryusak-shader-backend.azurewebsites.net/metadata/titles.US.en.json",
  GAME_BANANA_SEARCH_GAME = "https://api.gamebanana.com/Core/List/Like?itemtype=Game&field=name&match={match}",
  GAME_BANANA_SEARCH_MODS = "https://gamebanana.com/apiv10/Mod/Index?_nPage=1&_nPerpage=50&_sSort=Generic_MostDownloaded&_aFilters[Generic_Game]={id}",
  GAME_BANANA_MOD_FILES   = "https://api.gamebanana.com/Core/Item/Data?itemtype=Mod&itemid={id}&fields=name,Files().aFiles()",
}

// EMUSAK_UPDATE_FEED_URL (or its old name, RYUSAK_UPDATE_FEED_URL) points a packaged build at a local test feed when
// validating the updater. The feed can be a release list or a single release.
export const getReleaseFeedUrl = () => process.env.EMUSAK_UPDATE_FEED_URL || process.env.RYUSAK_UPDATE_FEED_URL || OTHER_URLS.RELEASE_INFO;

class HttpService {
  private httpsAgent: https.Agent;
  private useMacUrl: boolean;
  private shaderRepositoryUrl: string;
  private edenShaderRepositoryUrl: string;

  constructor() {
    this.useMacUrl = process.platform === "darwin";

    const cacheDir = fs.existsSync(path.resolve(app.getPath("exe"), "..", "portable"))
      ? path.resolve(app.getPath("exe"), "..", "electron_cache")
      : path.join(app.getPath("userData"));

    const proxyFile = path.resolve(cacheDir, "proxy");
    const proxy: string = fs.existsSync(proxyFile)
      ? fs.readFileSync(proxyFile, "utf-8")
      : null;
    this.updateHttpAgents(proxy);
    this.shaderRepositoryUrl = SHADER_REPOSITORY_URL;
    this.edenShaderRepositoryUrl = EDEN_SHADER_REPOSITORY_URL;
  }

  public updateHttpAgents(proxy: string) {
    const oldhttpsAgent = this.httpsAgent;

    if (proxy) {
      this.httpsAgent = httpsProxyAgent(proxy) as any;
    } else {
      this.httpsAgent = new https.Agent();
    }

    oldhttpsAgent?.destroy();
  }

  protected fetch(url: string, req: RequestInit = { }) {
    // The HTTPS (proxy) agent only fits https URLs; plain http is only used by local updater test feeds.
    if (/^https:/i.test(url)) {
      req.agent ??= this.httpsAgent;
    }
    req.headers = {
      "User-Agent": USER_AGENT,
      ...req.headers
    };

    return fetch(url, req);
  }

  // Plain request through the configured proxy, for callers that need the raw response (e.g. the updater).
  public request(url: string, req: RequestInit = { }) {
    return this.fetch(url, req);
  }

  // Trigger HTTP request using an exponential backoff strategy
  protected get(path: string, contentType: "JSON" | "TXT" | "BUFFER" = "JSON", retries = 3, baseUrl = SHADER_REPOSITORY_URL) {
    const url = new URL(path, baseUrl);
    return pRetry(
      async () => {
        const response = await this.fetch(url.href);

        if (response.status >= 400) {
          throw new pRetry.AbortError(response.statusText);
        }

        if (contentType === "JSON") {
          return response.json();
        }

        if (contentType === "BUFFER") {
          return response.arrayBuffer();
        }

        return response.text();
      },
      { retries }
    ) as Promise<any>;
  }

  protected getFromShaderRepository(path: string, contentType: "JSON" | "TXT" | "BUFFER" = "JSON", retries = 3) {
    return this.get(path, contentType, retries, this.shaderRepositoryUrl);
  }

  public async post(path: string, body: BodyInit, headers: HeadersInit = null, baseUrl = SHADER_REPOSITORY_URL) {
    const url = new URL(path, baseUrl);
    return this.fetch(url.href, {
      method: "POST",
      body,
      headers
    });
  }

  public async postJSON(path: string, obj: any, baseUrl = SHADER_REPOSITORY_URL) {
    return this.post(
      path,
      JSON.stringify(obj),
      { "Content-Type": "application/json" },
      baseUrl
    );
  }

  public async postShaderUpload(body: BodyInit, headers: HeadersInit = null) {
    return this.post("upload/", body, headers, this.shaderRepositoryUrl);
  }

  public async postShaders(body: PostShadersBody) {
    if (this.useMacUrl) body.shaderType = "mac";
    return this.postJSON("/", body, this.shaderRepositoryUrl);
  }

  // Downloads to destPath with progress events and the cancel button. Resolves destPath once the whole file is written,
  // or null when the server answers with an error, the player cancels, or the download or the disk fails; a partial
  // file is removed. An error page is never saved as the file.
  public async getWithProgress(path: string, destPath: string, mainWindow: BrowserWindow, eventName: string, baseUrl = SHADER_REPOSITORY_URL) {
    const url = new URL(path, baseUrl);
    const controller = new AbortController();
    // Listening before the request goes out, so a cancel also stops a download still waiting for the server.
    const onCancel = (_: unknown, abortKey: string) => {
      if (abortKey === eventName) controller.abort();
    };
    ipcMain.on("cancel-download", onCancel);

    try {
      const response = await this.fetch(url.href, {
        signal: controller.signal
      });

      if (!response.ok) {
        return null;
      }

      let chunkLength = 0;
      let lastEmittedEventTimestamp = 0;
      const contentLength = +(response.headers.get("content-length"));
      const startTime = Date.now();

      response.body.on("data", (chunk: Buffer) => {
        chunkLength += chunk.length;
        const percentage = chunkLength / contentLength * 100;
        const currentTimestamp = +new Date();
        const timeRange = currentTimestamp - startTime;
        const downloadSpeed = chunkLength / timeRange / 1024;

        // Throttle event to 1 time every 200ms
        if (currentTimestamp - lastEmittedEventTimestamp >= 200 && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("download-progress", eventName, percentage.toFixed(2), +downloadSpeed.toFixed(2));
          lastEmittedEventTimestamp = currentTimestamp;
        }
      });

      // pipeline closes both ends when either fails: a cancel, a dropped connection or a full disk.
      await pipelineAsync(response.body, fs.createWriteStream(destPath));
      return destPath;
    } catch {
      await fs.remove(destPath).catch(() => null);
      return null;
    } finally {
      ipcMain.removeListener("cancel-download", onCancel);
    }
  }

  public async getShadersZipWithProgress(titleId: string, destPath: string, mainWindow: BrowserWindow, shaderPath?: string) {
    const shadersZipUrl = this.useMacUrl ? HTTP_PATHS.SHADERS_ZIP_MAC : HTTP_PATHS.SHADERS_ZIP_PC;
    return this.getWithProgress(shaderPath || shadersZipUrl.replace("{title_id}", titleId), destPath, mainWindow, titleId, this.shaderRepositoryUrl);
  }

  public async downloadRyujinxShaderList() {
    return this.getFromShaderRepository(this.useMacUrl
      ? HTTP_PATHS.SHADERS_LIST_MAC
      : HTTP_PATHS.SHADERS_LIST_PC
    ) as Promise<EmusakShaders>;
  }

  public async downloadRyujinxShaderVariants() {
    return this.getFromShaderRepository(this.useMacUrl
      ? HTTP_PATHS.SHADERS_VARIANTS_MAC
      : HTTP_PATHS.SHADERS_VARIANTS_PC
    ).catch(() => ({})) as Promise<EmusakShaderVariants>;
  }

  // Servers without a names list answer 404, which simply means no extra names.
  public async downloadGameNames() {
    return this.getFromShaderRepository(HTTP_PATHS.GAME_NAMES).catch(() => ({})) as Promise<EmusakGameNames>;
  }

  public async downloadCommunitySaveList() {
    return this.getFromShaderRepository(HTTP_PATHS.COMMUNITY_SAVES_LIST).catch(() => []) as Promise<MirrorDirMeta>;
  }

  public async getThreshold() {
    return this.getFromShaderRepository(HTTP_PATHS.THRESHOLD, "TXT")
      .then(threshold => Number(threshold))
      .catch(() => -1) as Promise<number>;
  }

  public async getShadersMinVersion() {
    return this.getFromShaderRepository(HTTP_PATHS.SHADERS_MIN_VER, "TXT")
      .then(ver => Number(ver)) as Promise<number>;
  }

  protected getFromEdenShaderRepository(path: string, contentType: "JSON" | "TXT" | "BUFFER" = "JSON", retries = 3) {
    return this.get(path, contentType, retries, this.edenShaderRepositoryUrl);
  }

  public async downloadEdenShaderVariants() {
    return this.getFromEdenShaderRepository(EDEN_HTTP_PATHS.SHADERS_VARIANTS) as Promise<EdenShaderVariants>;
  }

  public async downloadEdenShaderList() {
    return this.getFromEdenShaderRepository(EDEN_HTTP_PATHS.SHADERS_LIST) as Promise<EmusakShaders>;
  }

  public async getEdenThreshold() {
    return this.getFromEdenShaderRepository(EDEN_HTTP_PATHS.THRESHOLD, "TXT")
      .then((text: string) => {
        const threshold = Number(String(text).trim());
        return String(text).trim() !== "" && isFinite(threshold) ? threshold : -1;
      })
      .catch(() => -1) as Promise<number>;
  }

  // Servers without a names list answer 404, which simply means no extra names.
  public async downloadEdenGameNames() {
    return this.getFromEdenShaderRepository(EDEN_HTTP_PATHS.GAME_NAMES).catch(() => ({})) as Promise<EmusakGameNames>;
  }

  // Downloads the cache of one Eden pool for a game into memory, at most maxBytes, with the same progress events and
  // cancel button as Ryubing downloads. Fails with EDEN_NO_SHARED_SHADERS when the pool has no cache for the game yet,
  // and with CANCELLED when the player cancels.
  public async downloadEdenShaderZip(cacheKey: string, titleId: string, mainWindow: BrowserWindow, eventName: string, maxBytes: number): Promise<Buffer> {
    const zipPath = EDEN_HTTP_PATHS.SHADERS_ZIP
      .replace("{cache_key}", encodeURIComponent(cacheKey))
      .replace("{title_id}", encodeURIComponent(titleId));
    const url = new URL(zipPath, this.edenShaderRepositoryUrl);
    const controller = new AbortController();
    let cancelled = false;
    const onCancel = (_: unknown, abortKey: string) => {
      if (abortKey !== eventName) return;
      cancelled = true;
      controller.abort();
    };
    const sendProgress = (percentage: string, downloadSpeed: number) => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send("download-progress", eventName, percentage, downloadSpeed);
      }
    };
    const tooLarge = () => new EdenCacheError("EDEN_CACHE_TOO_LARGE", `The download is larger than EmuSAK's limit of ${maxBytes} bytes.`, { maxBytes });

    ipcMain.on("cancel-download", onCancel);
    try {
      const response = await this.fetch(url.href, { signal: controller.signal });
      if (response.status === 404) {
        throw new EdenCacheError("EDEN_NO_SHARED_SHADERS", "Nobody has shared Eden shaders of this game for this graphics card and Eden version yet.");
      }
      if (!response.ok) {
        throw new EdenCacheError("FETCH_FAILED", `The Eden shader server answered ${response.status} ${response.statusText}.`, { status: response.status });
      }

      const declaredLength = Number(response.headers.get("content-length")) || 0;
      if (declaredLength > maxBytes) {
        controller.abort();
        throw tooLarge();
      }

      const chunks: Buffer[] = [];
      let received = 0;
      let lastEmittedEventTimestamp = 0;
      const startTime = Date.now();
      await new Promise<void>((resolve, reject) => {
        response.body.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            controller.abort();
            reject(tooLarge());
            return;
          }

          chunks.push(chunk);
          const now = Date.now();
          if (now - lastEmittedEventTimestamp >= 200) {
            lastEmittedEventTimestamp = now;
            const percentage = declaredLength > 0 ? Math.min(received / declaredLength * 100, 100) : 0;
            sendProgress(percentage.toFixed(2), +(received / Math.max(now - startTime, 1) / 1024).toFixed(2));
          }
        });
        response.body.on("error", reject);
        response.body.on("end", () => resolve());
      });

      sendProgress("100.00", 0);
      return Buffer.concat(chunks, received);
    } catch (error) {
      if (cancelled) {
        throw new EdenCacheError("CANCELLED", "The download was cancelled.");
      }
      throw error;
    } finally {
      ipcMain.removeListener("cancel-download", onCancel);
    }
  }

  public async postEdenShaderUpload(body: BodyInit, headers: HeadersInit = null) {
    return this.post(EDEN_HTTP_PATHS.UPLOAD, body, headers, this.edenShaderRepositoryUrl);
  }

  public async postEdenShaders(body: PostShadersBody) {
    return this.postJSON("/", { ...body, shaderType: "eden" }, this.edenShaderRepositoryUrl);
  }

  public async getLatestApplicationVersion() {
    // Do not use this.get because we do not want exponential backoff strategy since GitHub api is limited to 10 requests per minute for unauthenticated requests
    try {
      const response = await this.fetch(getReleaseFeedUrl());

      if (response.status == 200) {
        // The newest release this platform can install, so the app never offers an update it can't apply.
        return pickNewestRelease(await response.json(), getPlatformAssetPattern(process.platform, process.arch)).version;
      }
    }
    catch (e) {
      console.error(e);
    }

    return app.getVersion();
  }

  public async downloadEshopData() {
    return this.get(OTHER_URLS.ESHOP_DATA, "TXT") as Promise<string>;
  }

  public async getRyubingCompatibilityCsv() {
    const compatibilityCachePath = path.resolve(app.getPath("userData"), "compatibility.csv");

    try {
      const response = await this.fetch(OTHER_URLS.COMPAT_CSV);
      if (!response.ok) {
        throw new Error(`Ryubing compatibility CSV request failed with status ${response.status}`);
      }

      const csv = await response.text();
      await fs.ensureDir(path.dirname(compatibilityCachePath));
      await fs.writeFile(compatibilityCachePath, csv);

      return csv;
    } catch (error) {
      if (await fs.pathExists(compatibilityCachePath)) {
        return fs.readFile(compatibilityCachePath, "utf-8");
      }

      throw error;
    }
  }

  public async downloadCommunitySave(fileName: string) {
    return this.getFromShaderRepository(HTTP_PATHS.COMMUNITY_SAVES_DOWNLOAD.replace("{file_name}", encodeURIComponent(fileName)), "BUFFER") as Promise<ArrayBuffer>;
  }

  public async gameBananaSearchGame(match: string) {
    return this.get(OTHER_URLS.GAME_BANANA_SEARCH_GAME.replace("{match}", match)) as Promise<Array<GameBananaSearchGameResult>>;
  }

  public async gameBananaSearchMods(gameId: number) {
    return this.get(OTHER_URLS.GAME_BANANA_SEARCH_MODS.replace("{id}", gameId.toString())) as Promise<GameBananaSearchModResult>;
  }

  public async gameBananaModFiles(modId: number) {
    return this.get(OTHER_URLS.GAME_BANANA_MOD_FILES.replace("{id}", modId.toString())) as Promise<[string, { [id: string]: {
      _idRow: number,
      _sFile: string,
      _nFilesize: number,
      _sDownloadUrl: string,
      _sDescription?: string,
      _bIsArchived?: boolean,
    } }]>;
  }

  public async downloadGameBananaFile(file: GameBananaFile, destPath: string, mainWindow: BrowserWindow, eventName: string) {
    return this.getWithProgress(file.downloadUrl, destPath, mainWindow, eventName);
  }
}

export default new HttpService();
