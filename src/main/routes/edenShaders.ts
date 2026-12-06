import fs from "fs-extra";
import { promises as fsp } from "fs";
import path from "path";
import { execFile } from "child_process";
import { app, BrowserWindow } from "electron";
import FormData from "form-data";
import type { BodyInit } from "node-fetch";
import HttpService from "../services/HttpService";
import EShopMetaService from "../services/EShopMetaService";
import { assertSafeTitleId, getEdenFamilyDefaultShaderRoot, getEdenFamilyShaderRoots } from "../emulatorPaths";
import {
  EDEN_CACHE_FILE_NAME,
  EDEN_CACHE_HEADER_SIZE,
  EdenCacheError,
  EdenCache,
  EdenFullStamp,
  MAX_EDEN_CACHE_BYTES,
  buildEdenShareCache,
  countEdenPoolRecords,
  edenCachePool,
  edenCacheStamp,
  edenPoolKey,
  edenPoolLabel,
  edenReadableLength,
  isEdenCacheError,
  isSupportedEdenCacheVersion,
  maxEdenShaderCount,
  parseEdenCache,
  parseEdenPoolKey,
  planEdenInstall,
  readEdenCache,
  readEdenCacheVersion,
  readEdenCacheZip,
  writeEdenCacheZip
} from "../eden/edenCache";
import {
  EdenFailure,
  EdenGameCacheStatus,
  EdenInstallResult,
  EdenPcStamp,
  EdenShaderIndex,
  EdenShaderPoolMetadata,
  EdenShaderStatus,
  EdenShaderVariants,
  EdenShareResult,
  RyusakGameNames,
  RyusakShaders
} from "../../types";

export type installEdenShadersProps = [string, string, string];
export type shareEdenShadersProps = [string, string, string];

const MAX_RECORDS = maxEdenShaderCount(MAX_EDEN_CACHE_BYTES);
// A ZIP of a cache at the size limit, stored rather than deflated, plus room for its headers.
const MAX_DOWNLOAD_BYTES = MAX_EDEN_CACHE_BYTES + 1024 * 1024;
const BACKUP_SUFFIX = ".emusak-backup-";
const BACKUP_PATTERN = /^vulkan\.bin\.emusak-backup-\d{8}-\d{6}(-\d+)?$/;
const BACKUPS_KEPT = 3;
const TITLE_ID_PATTERN = /^[0-9a-f]{16}$/i;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const failure = (error: unknown): EdenFailure => {
  if (isEdenCacheError(error)) {
    return { ok: false, code: error.code, message: error.message, details: error.details };
  }
  console.error("Eden shaders:", error);
  return { ok: false, code: "EDEN_FAILED", message: errorText(error) };
};

// Title IDs name folders and server paths, so only the 16 hex digits of a real one are accepted.
const normalizeTitleId = (titleId: string) => {
  if (typeof titleId !== "string" || !TITLE_ID_PATTERN.test(titleId)) {
    throw new EdenCacheError("INVALID_TITLE_ID", `Invalid title ID: ${titleId}`);
  }
  return titleId.toUpperCase();
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const execFileText = (file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
});

// Eden and its variants (eden.exe, eden-cli.exe and the like on Windows, eden on Linux and macOS).
const EDEN_PROCESS_PATTERN = /^eden/i;

const listProcessNames = async (): Promise<string[]> => {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.windir;
    const tasklist = systemRoot ? path.join(systemRoot, "System32", "tasklist.exe") : "tasklist.exe";
    const output = await execFileText(tasklist, ["/fo", "csv", "/nh"]);
    return output.split(/\r?\n/)
      .map(line => /^"([^"]+)"/.exec(line))
      .filter(Boolean)
      .map(match => match[1])
      .filter(name => /\.exe$/i.test(name));
  }

  if (process.platform === "linux") {
    const entries = await fs.readdir("/proc");
    return Promise.all(entries
      .filter(entry => /^\d+$/.test(entry))
      .map(entry => fs.readFile(path.posix.join("/proc", entry, "comm"), "utf8").then(name => name.trim()).catch(() => "")));
  }

  const output = await execFileText("ps", ["-A", "-o", "comm="]);
  return output.split(/\r?\n/).map(line => path.basename(line.trim()));
};

// Best effort: whether Eden seems to be running. Eden rewrites a game's vulkan.bin while it plays, so EmuSAK leaves the
// file alone until Eden is closed. When the process list can't be read, EmuSAK carries on.
export const isEdenRunning = async () => {
  try {
    return (await listProcessNames()).some(name => EDEN_PROCESS_PATTERN.test(name));
  } catch (error) {
    console.error("Unable to list running programs.", error);
    return false;
  }
};

// Reads a cache file whole, or null when there is none. Files past the size limit are refused without being read.
const readCacheFile = async (filePath: string): Promise<Buffer | null> => {
  let stat: fs.Stats;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile()) return null;

  const tooLarge = (size: number) => new EdenCacheError("EDEN_CACHE_TOO_LARGE", `This game's cache is ${size} bytes, more than EmuSAK's limit of ${MAX_EDEN_CACHE_BYTES}.`, { size });
  if (stat.size > MAX_EDEN_CACHE_BYTES) throw tooLarge(stat.size);
  const data = await fs.readFile(filePath);
  if (data.length > MAX_EDEN_CACHE_BYTES) throw tooLarge(data.length);
  return data;
};

type ShaderFolder = "current" | "legacy";

// A game's cache in a shader folder. Eden names a game's folder after its title ID in lowercase hex.
const gameCachePath = (shaderRoot: string, titleId: string) => path.join(shaderRoot, titleId.toLowerCase(), EDEN_CACHE_FILE_NAME);

type CacheFile = { titleId: string, filePath: string, mtimeMs: number, size: number, folder: ShaderFolder };

// Every game cache in an Eden data folder, in both the current and the old shader folder, newest first.
const listEdenCacheFiles = async (dataPath: string): Promise<CacheFile[]> => {
  const roots = getEdenFamilyShaderRoots(dataPath);
  const files: CacheFile[] = [];
  for (const folder of ["current", "legacy"] as ShaderFolder[]) {
    let names: string[];
    try {
      names = await fs.readdir(roots[folder]);
    } catch {
      continue;
    }

    for (const name of names) {
      if (!TITLE_ID_PATTERN.test(name)) continue;
      const filePath = path.join(roots[folder], name, EDEN_CACHE_FILE_NAME);
      try {
        const stat = await fs.stat(filePath);
        if (stat.isFile()) files.push({ titleId: name.toUpperCase(), filePath, mtimeMs: stat.mtimeMs, size: stat.size, folder });
      } catch {
        // No cache for this game.
      }
    }
  }
  return files.sort((left, right) => right.mtimeMs - left.mtimeMs);
};

// The cache version in a cache file's header, or null when the file can't be read or isn't an Eden cache.
const readCacheFileVersion = async (filePath: string): Promise<number | null> => {
  const handle = await fsp.open(filePath, "r").catch((): null => null);
  if (!handle) return null;
  try {
    const header = Buffer.alloc(EDEN_CACHE_HEADER_SIZE);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return readEdenCacheVersion(header.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle.close().catch((): void => undefined);
  }
};

// Eden moved its shader caches from <data>/shader to <cache>/shader before cache version 18 came, so a cache of version
// 18 or later in the old folder wasn't written there by Eden, and no Eden reads it there.
const FIRST_CURRENT_FOLDER_ONLY_VERSION = 18;

type ShaderRoot = { files: CacheFile[], shaderRoot: string, newest: { folder: ShaderFolder, version: number } | null };

// The shader folder the Eden in use reads: Eden 0.2 and older read <data>/shader, newer builds <cache>/shader, and nothing
// moves the old folder, so it is the folder of the cache Eden wrote last. The cache version can't tell, as the first
// builds that use <cache>/shader still wrote version 17. Without a cache, the folder the installed Eden created.
const findShaderRoot = async (dataPath: string): Promise<ShaderRoot> => {
  const files = await listEdenCacheFiles(dataPath);
  for (const file of files) {
    const version = await readCacheFileVersion(file.filePath);
    if (version === null || (file.folder === "legacy" && version >= FIRST_CURRENT_FOLDER_ONLY_VERSION)) continue;
    return { files, shaderRoot: getEdenFamilyShaderRoots(dataPath)[file.folder], newest: { folder: file.folder, version } };
  }
  return { files, shaderRoot: getEdenFamilyDefaultShaderRoot(dataPath), newest: null };
};

// A game's shader folder that the Eden in use reads (see findShaderRoot), for the game page's shader folder button.
export const getEdenGameShaderDir = async (dataPath: string, titleId: string) =>
  path.resolve((await findShaderRoot(dataPath)).shaderRoot, assertSafeTitleId(titleId).toLowerCase());

// shaderRoot: the shader folder the Eden in use reads, which holds every game cache EmuSAK reads or writes for it.
type PcStamp = { stamp: EdenFullStamp | null, titleId?: string, unsupportedVersion?: number, shaderRoot: string };

// The stamp Eden on this computer gives the graphics shaders it builds: that of the newest graphics shader in the newest
// cache of the shader folder Eden uses (see findShaderRoot). Any game's cache will do, so a player can get shaders for a
// game before playing it. Only caches of the newest cache's version count, as Eden would delete those of another version.
const findPcStamp = async (dataPath: string): Promise<PcStamp> => {
  const { files, shaderRoot, newest } = await findShaderRoot(dataPath);
  if (!newest) return { stamp: null, shaderRoot };
  if (!isSupportedEdenCacheVersion(newest.version)) return { stamp: null, unsupportedVersion: newest.version, shaderRoot };

  for (const file of files) {
    if (file.folder !== newest.folder || file.size > MAX_EDEN_CACHE_BYTES) continue;
    let data: Buffer;
    try {
      data = await fs.readFile(file.filePath);
    } catch {
      continue;
    }

    const cache = parseEdenCache(data, MAX_RECORDS);
    if (cache.version !== newest.version) continue;
    const stamp = edenCacheStamp(cache);
    if (stamp) return { stamp, titleId: file.titleId, shaderRoot };
  }
  return { stamp: null, shaderRoot };
};

const describePcStamp = ({ stamp, titleId, unsupportedVersion }: PcStamp): EdenPcStamp => {
  if (!stamp) return { found: false, unsupportedVersion: unsupportedVersion ?? null };
  return {
    found: true,
    poolKey: edenPoolKey(stamp),
    label: edenPoolLabel(stamp),
    cacheVersion: stamp.cacheVersion,
    driverId: stamp.driverId,
    driverVersion: stamp.driverVersion,
    features: stamp.features,
    sourceTitleId: titleId
  };
};

export const getEdenPcStamp = async (dataPath: string): Promise<EdenPcStamp> => describePcStamp(await findPcStamp(dataPath));

const readGameCacheStatus = async (cachePath: string, pc: EdenPcStamp): Promise<EdenGameCacheStatus> => {
  const status: EdenGameCacheStatus = {
    exists: false,
    cacheVersion: null,
    records: 0,
    graphics: 0,
    compute: 0,
    damaged: false,
    damageReason: null,
    errorOffset: -1,
    validRecords: 0,
    ownPoolKey: null,
    ownPoolLabel: null,
    pcPoolCount: 0,
    otherPoolGraphics: 0,
    versionMismatch: false,
    unsupportedVersion: null,
    tooLarge: false
  };

  let data: Buffer | null;
  try {
    data = await readCacheFile(cachePath);
  } catch (error) {
    if (isEdenCacheError(error) && error.code === "EDEN_CACHE_TOO_LARGE") {
      return { ...status, exists: true, tooLarge: true };
    }
    throw error;
  }
  if (!data) return status;
  status.exists = true;
  if (data.length === 0) return status;

  const cache = parseEdenCache(data, MAX_RECORDS);
  if (cache.errorCode === "INVALID_EDEN_CACHE") {
    return { ...status, damaged: true, damageReason: cache.error, errorOffset: 0 };
  }
  status.cacheVersion = cache.version;
  if (cache.errorCode === "EDEN_CACHE_VERSION_UNSUPPORTED") {
    return { ...status, unsupportedVersion: cache.version };
  }
  if (cache.errorCode === "EDEN_CACHE_TOO_LARGE") {
    return { ...status, tooLarge: true };
  }

  status.records = cache.records.length;
  status.graphics = cache.graphicsCount;
  status.compute = cache.computeCount;
  if (cache.errorCode === "EDEN_CACHE_DAMAGED") {
    status.damaged = true;
    status.damageReason = cache.error;
    status.errorOffset = cache.errorOffset;
    status.validRecords = cache.records.length;
  } else {
    status.validRecords = cache.records.length;
  }

  const ownPool = edenCachePool(cache);
  status.ownPoolKey = ownPool ? edenPoolKey(ownPool) : null;
  status.ownPoolLabel = ownPool ? edenPoolLabel(ownPool) : null;
  const pcPool = pc.found ? parseEdenPoolKey(pc.poolKey) : null;
  status.versionMismatch = Boolean(pcPool) && pcPool.cacheVersion !== cache.version;
  const count = countEdenPoolRecords(cache, pcPool || ownPool);
  status.pcPoolCount = count.total;
  status.otherPoolGraphics = count.otherPoolGraphics;
  return status;
};

// What the game page shows about a game's Eden shaders: its cache in the shader folder the Eden in use reads, the pool of
// this computer and whether Eden runs.
export const getEdenShaderStatus = async (titleId: string, dataPath: string): Promise<EdenShaderStatus | EdenFailure> => {
  try {
    const id = normalizeTitleId(titleId);
    const [pcStamp, edenRunning] = await Promise.all([findPcStamp(dataPath), isEdenRunning()]);
    const pc = describePcStamp(pcStamp);
    const game = await readGameCacheStatus(gameCachePath(pcStamp.shaderRoot, id), pc);
    return { titleId: id, game, pc, edenRunning };
  } catch (error) {
    return failure(error);
  }
};

const pad = (value: number) => `${value < 10 ? "0" : ""}${value}`;

const backupTimestamp = (now = new Date()) =>
  `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

// Keeps a copy of the game's cache next to it before EmuSAK replaces it, and only the newest few of those copies.
const backupCacheFile = async (shaderDir: string, data: Buffer) => {
  const base = path.join(shaderDir, `${EDEN_CACHE_FILE_NAME}${BACKUP_SUFFIX}${backupTimestamp()}`);
  let backupPath = base;
  for (let attempt = 2; ; attempt += 1) {
    try {
      await fs.writeFile(backupPath, data, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 50) throw error;
      backupPath = `${base}-${attempt}`;
    }
  }

  const backups = (await fs.readdir(shaderDir)).filter(name => BACKUP_PATTERN.test(name));
  const byAge = (name: string) => {
    const match = /-(\d{8}-\d{6})(?:-(\d+))?$/.exec(name);
    return `${match[1]}-${pad(Number(match[2] || 1))}`;
  };
  backups.sort((left, right) => (byAge(left) < byAge(right) ? 1 : byAge(left) > byAge(right) ? -1 : 0));
  for (const name of backups.slice(BACKUPS_KEPT)) {
    await fs.remove(path.join(shaderDir, name)).catch((): void => undefined);
  }
  return backupPath;
};

const writeFileSynced = async (filePath: string, data: Buffer) => {
  const handle = await fsp.open(filePath, "wx");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

// Replacing a file can fail for a moment on Windows while another program (an antivirus, for one) reads it.
const renameWithRetry = async (from: string, to: string) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(150 * attempt);
    }
  }
};

const sameContent = (left: Buffer | null, right: Buffer | null) => (left === null || right === null ? left === right : left.equals(right));

// Swaps the game's cache for the new one in a single step: the new cache is written to a file beside it, read back,
// and only then renamed over it, so Eden never finds a half-written file. Right before the swap EmuSAK checks again that
// Eden is closed and that the cache is still the one the new cache was built from.
const replaceCacheFile = async (shaderDir: string, cachePath: string, previous: Buffer | null, output: Buffer) => {
  await fs.ensureDir(shaderDir);
  if (previous && previous.length > 0) {
    await backupCacheFile(shaderDir, previous);
  }

  const tempPath = path.join(shaderDir, `${EDEN_CACHE_FILE_NAME}.emusak-${process.pid}-${Date.now()}.tmp`);
  try {
    try {
      await writeFileSynced(tempPath, output);
      const written = await fs.readFile(tempPath);
      if (!written.equals(output)) throw new Error("the new cache did not read back as written");
    } catch (error) {
      throw new EdenCacheError("EDEN_WRITE_FAILED", errorText(error));
    }

    if (await isEdenRunning()) {
      throw new EdenCacheError("EDEN_RUNNING", "Eden was started while EmuSAK was preparing the shaders.");
    }
    if (!sameContent(await readCacheFile(cachePath), previous)) {
      throw new EdenCacheError("EDEN_CACHE_CHANGED", "The game's cache changed while EmuSAK was preparing the shaders.");
    }

    try {
      await renameWithRetry(tempPath, cachePath);
    } catch (error) {
      throw new EdenCacheError("EDEN_WRITE_FAILED", errorText(error));
    }
  } finally {
    await fs.remove(tempPath).catch((): void => undefined);
  }
};

const noPcStamp = (pc: PcStamp) => (pc.unsupportedVersion !== undefined
  ? new EdenCacheError("EDEN_CACHE_VERSION_UNSUPPORTED", `Eden on this computer writes cache version ${pc.unsupportedVersion}, which EmuSAK can't read yet.`, { cacheVersion: pc.unsupportedVersion })
  : new EdenCacheError("NO_EDEN_CACHE", "Eden hasn't made a shader cache in this data folder yet. Start any game in Eden once."));

// Refuses a game cache of another Eden cache version before anything is downloaded for it.
const checkGameCacheVersion = (existing: Buffer | null, stamp: EdenFullStamp) => {
  if (!existing || existing.length === 0) return;
  const cache = parseEdenCache(existing, 0);
  if (cache.version !== null && cache.version !== stamp.cacheVersion) {
    throw new EdenCacheError(
      "EDEN_CACHE_VERSION_MISMATCH",
      `This game's cache is version ${cache.version}, but Eden on this computer writes version ${stamp.cacheVersion}.`,
      { gameVersion: cache.version, pcVersion: stamp.cacheVersion }
    );
  }
};

// Downloads the cache of this computer's pool for a game and adds the shaders the game's cache doesn't have yet, each
// stamped with this computer's driver, so Eden loads them. The game's cache is the one in the shader folder the Eden in
// use reads. Never while Eden runs. Eden's driver cache (vulkan_pipelines.bin) is left alone.
export const installEdenShaders = async (mainWindow: BrowserWindow, ...args: installEdenShadersProps): Promise<EdenInstallResult> => {
  const [titleId, dataPath, eventName] = args;
  try {
    const id = normalizeTitleId(titleId);
    if (await isEdenRunning()) {
      throw new EdenCacheError("EDEN_RUNNING", "Close Eden before adding shaders.");
    }

    const pc = await findPcStamp(dataPath);
    if (!pc.stamp) throw noPcStamp(pc);
    const { stamp } = pc;
    const cachePath = gameCachePath(pc.shaderRoot, id);
    const shaderDir = path.dirname(cachePath);
    checkGameCacheVersion(await readCacheFile(cachePath), stamp);

    const zip = await HttpService.downloadEdenShaderZip(edenPoolKey(stamp), id, mainWindow, eventName, MAX_DOWNLOAD_BYTES);
    let server: EdenCache;
    try {
      server = readEdenCache(await readEdenCacheZip(zip, MAX_EDEN_CACHE_BYTES), MAX_RECORDS);
    } catch (error) {
      throw new EdenCacheError("EDEN_DOWNLOAD_INVALID", `The downloaded shaders can't be used: ${errorText(error)}`);
    }
    if (server.version !== stamp.cacheVersion) {
      throw new EdenCacheError("EDEN_DOWNLOAD_INVALID", `The downloaded shaders are cache version ${server.version}, not ${stamp.cacheVersion}.`);
    }

    // The game's cache as it is now, after the download, is what the new cache starts from.
    const existing = await readCacheFile(cachePath);
    checkGameCacheVersion(existing, stamp);
    const plan = planEdenInstall(existing, server, stamp, MAX_EDEN_CACHE_BYTES);
    if (plan.output) {
      await replaceCacheFile(shaderDir, cachePath, existing, plan.output);
    }

    return {
      ok: true,
      added: plan.added,
      alreadyPresent: plan.alreadyPresent,
      notFit: plan.notFit,
      restamped: plan.restamped,
      keptRecords: plan.keptRecords,
      trimmedBytes: plan.trimmedBytes,
      total: plan.totalRecords,
      written: Boolean(plan.output)
    };
  } catch (error) {
    return failure(error);
  }
};

type ServerReply = { error?: string, message?: string, [key: string]: unknown };

const readReply = async (response: { json: () => Promise<unknown> }): Promise<ServerReply> => {
  try {
    const body = await response.json();
    return body && typeof body === "object" ? body as ServerReply : {};
  } catch {
    return {};
  }
};

const replyDetails = (status: number, statusText: string, reply: ServerReply) =>
  `${status} - ${reply.error || statusText}${reply.message ? `: ${reply.message}` : ""}`;

// Shares a game's Eden shaders with the Eden shader server: the readable records of the game's cache in the shader
// folder the Eden in use reads (a damaged end is left out) that belong to its pool, plus its compute shaders, each once,
// as a clean vulkan.bin alone in a ZIP.
export const shareEdenShaders = async (...args: shareEdenShadersProps): Promise<EdenShareResult> => {
  const [titleId, dataPath, expectedPoolKey] = args;
  let zipPath: string | null = null;
  try {
    const id = normalizeTitleId(titleId);
    const { shaderRoot } = await findShaderRoot(dataPath);
    const data = await readCacheFile(gameCachePath(shaderRoot, id));
    if (!data || data.length === 0) {
      throw new EdenCacheError("EDEN_NO_GAME_CACHE", "This game has no Eden shader cache yet.");
    }

    const parsed = parseEdenCache(data, MAX_RECORDS);
    // A damaged end is left out. Anything else (not an Eden cache, a version EmuSAK can't read, too many shaders) stops
    // the share with readEdenCache's error.
    const cache = parsed.errorCode === "EDEN_CACHE_DAMAGED"
      ? readEdenCache(data.subarray(0, edenReadableLength(parsed)), MAX_RECORDS)
      : readEdenCache(data, MAX_RECORDS);
    const share = buildEdenShareCache(cache);
    if (expectedPoolKey && share.poolKey !== expectedPoolKey) {
      const label = edenPoolLabel(share.pool);
      throw new EdenCacheError("EDEN_SHARE_POOL_CHANGED", `This game's shaders are for ${label}.`, { poolKey: share.poolKey, label });
    }

    const zip = await writeEdenCacheZip(share.output);
    if (!(await readEdenCacheZip(zip, MAX_EDEN_CACHE_BYTES)).equals(share.output)) {
      throw new EdenCacheError("EDEN_CACHE_CHECK_FAILED", "The ZIP EmuSAK made for sharing did not read back as expected.");
    }
    zipPath = path.join(app.getPath("temp"), `emusak-eden-${id}-${Date.now()}.zip`);
    await fs.writeFile(zipPath, zip);

    const metadata = await EShopMetaService.getEShopMeta(id, dataPath, "eden");
    const formData = new FormData();
    formData.append("file", fs.createReadStream(zipPath));
    const uploadRes = await HttpService.postEdenShaderUpload(formData as unknown as BodyInit, formData.getHeaders());
    const upload = await readReply(uploadRes);
    if (!uploadRes.ok) {
      if (uploadRes.status === 400 && upload.error) {
        throw new EdenCacheError("EDEN_SHARE_REFUSED", upload.message || upload.error, { error: upload.error });
      }
      throw new EdenCacheError("SHADER_UPLOAD_FAIL", `${uploadRes.status} - ${uploadRes.statusText}`);
    }
    if (typeof upload.fileId !== "string" || typeof upload.deletionToken !== "string" || typeof upload.shaderCount !== "number") {
      throw new EdenCacheError("SHADER_UPLOAD_FAIL", `${uploadRes.status} - unexpected reply`);
    }

    const postRes = await HttpService.postEdenShaders({
      name: metadata.name || id,
      titleId: id,
      fileId: upload.fileId,
      deletionToken: upload.deletionToken,
      shaderCount: upload.shaderCount
    });
    const post = await readReply(postRes);
    if (postRes.ok) {
      const mergeStats = post.mergeStats as { addedRecords?: number } | undefined;
      return {
        ok: true,
        cacheKey: typeof post.cacheKey === "string" ? post.cacheKey : share.poolKey,
        shaderCount: typeof post.shaderCount === "number" ? post.shaderCount : null,
        sharedRecords: share.records,
        added: mergeStats && typeof mergeStats.addedRecords === "number" ? mergeStats.addedRecords : null
      };
    }

    if (postRes.status === 409 && (post.error === "DUPLICATE_SHADER_CACHE" || post.error === "DUPLICATE_SHADER_ZIP")) {
      throw new EdenCacheError("EDEN_SHARE_DUPLICATE", "The server already has all of these shaders.", { error: post.error });
    }
    if (postRes.status === 409 && post.error === "EDEN_CACHE_TOO_LARGE") {
      throw new EdenCacheError("EDEN_CACHE_TOO_LARGE", post.message || "The server's cache for this game would get too large.", { error: post.error });
    }
    throw new EdenCacheError("SHADER_POST_FAIL", replyDetails(postRes.status, postRes.statusText, post), { error: post.error });
  } catch (error) {
    return failure(error);
  } finally {
    if (zipPath) await fs.remove(zipPath).catch((): void => undefined);
  }
};

const isRecord = (value: unknown): value is { [key: string]: unknown } => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const optionalNumber = (value: unknown) => (typeof value === "number" && isFinite(value) ? value : undefined);

// What the server says about a pool, checked field by field. The label falls back to EmuSAK's own name for the pool.
const sanitizePoolMetadata = (value: unknown, cacheKey: string): EdenShaderPoolMetadata => {
  const pool = parseEdenPoolKey(cacheKey);
  const metadata = isRecord(value) ? value : {};
  return {
    format: "eden",
    cacheVersion: pool.cacheVersion,
    driverId: pool.driverId,
    vendor: typeof metadata.vendor === "string" ? metadata.vendor : null,
    features: pool.features,
    featuresHex: `0x${pool.features.toString(16)}`,
    featureNames: Array.isArray(metadata.featureNames) ? metadata.featureNames.filter((name): name is string => typeof name === "string") : [],
    label: typeof metadata.label === "string" && metadata.label.trim() ? metadata.label : edenPoolLabel(pool),
    graphicsCount: optionalNumber(metadata.graphicsCount),
    computeCount: optionalNumber(metadata.computeCount)
  };
};

// Keeps the index entries the app can use: games by title ID, pools by valid pool key, with a whole shader count.
const sanitizeEdenVariants = (variants: unknown): EdenShaderVariants => {
  const result: EdenShaderVariants = {};
  if (!isRecord(variants)) return result;
  Object.keys(variants).forEach(titleId => {
    const pools = variants[titleId];
    if (!TITLE_ID_PATTERN.test(titleId) || !isRecord(pools)) return;
    Object.keys(pools).forEach(cacheKey => {
      const variant = pools[cacheKey];
      if (!isRecord(variant) || !parseEdenPoolKey(cacheKey)) return;
      const shaderCount = Number(variant.shaderCount);
      if (!isFinite(shaderCount) || shaderCount < 0) return;
      const id = titleId.toUpperCase();
      result[id] = result[id] || {};
      result[id][cacheKey] = {
        shaderCount: Math.floor(shaderCount),
        cacheKey,
        isDefault: false,
        path: typeof variant.path === "string" ? variant.path : "",
        updatedAt: typeof variant.updatedAt === "string" ? variant.updatedAt : null,
        cacheMetadata: sanitizePoolMetadata(variant.cacheMetadata, cacheKey)
      };
    });
  });
  return result;
};

// The Eden shader server's index for the shader list and game pages. available is false when the server can't be
// reached, so the app can say so instead of showing an empty list.
export const loadEdenShaderIndex = async (): Promise<EdenShaderIndex> => {
  const [variants, counts, threshold] = await Promise.all([
    HttpService.downloadEdenShaderVariants().then(sanitizeEdenVariants).catch((error): null => {
      console.error("Unable to load the Eden shader index.", error);
      return null;
    }),
    HttpService.downloadEdenShaderList().catch((): RyusakShaders => ({})),
    HttpService.getEdenThreshold()
  ]);

  return {
    available: variants !== null,
    variants: variants || {},
    counts: isRecord(counts) ? counts : {},
    threshold
  };
};

export const loadEdenGameNames = async (): Promise<RyusakGameNames> => HttpService.downloadEdenGameNames().catch(() => ({}));
