import fs from "fs-extra";
import path from "path";
import zip from "adm-zip";
import HttpService from "../services/HttpService";
import { app, BrowserWindow } from "electron";
import EShopMetaService from "../services/EShopMetaService";
import { Buffer } from "buffer";
import FormData from "form-data";
import { MirrorUploadResponse, EmulatorKind, LocalShaderCacheKeys } from "../../types";
import { exportShadersForSharing } from "./shaderBuilder";
import { extractShaderCacheZip } from "../shaderCacheZip";
import { scanGames } from "../emulatorPaths";
import { normalizeKind, supportsShaderSharing } from "../../emulators";

export type countShadersProps = [string, string, number];

export type installShadersProps = [string, string, string?];

export type shareShaders = [string, string, number, number];

export const writeZipAsync = (archive: zip, destPath: string): Promise<void> => new Promise((resolve, reject) => {
  archive.writeZip(destPath, (error) => error ? reject(error) : resolve());
});

export const countShaders = async (...args: countShadersProps): Promise<number> => {
  const [titleId, dataPath, minVersion] = args;
  const shaderTocFile = path.resolve(dataPath, "games", titleId.toLocaleLowerCase(), "cache", "shader", "shared.toc");

  if (!await fs.pathExists(shaderTocFile)) {
    return 0;
  }

  // First, check cache version to ensure it will be accepted by Ryujinx
  const fd = await fs.open(shaderTocFile, "r+");
  const buffer = Buffer.alloc(8);
  await fs.read(fd, buffer, 0, 8, 4);
  const cacheVersion = buffer.readUInt32LE();
  await fs.close(fd);

  if (cacheVersion < minVersion) {
    return 0;
  }

  // If cache version is accepted by Ryujinx, computer shader count
  const stat = await fs.stat(shaderTocFile);
  return Math.max((stat.size - 32) / 8, 0);
};

// Reads only the start of a file, which is all the cache headers need.
const readFileStart = async (filePath: string, length: number): Promise<Buffer | null> => {
  let handle: number;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await fs.read(handle, buffer, 0, length, 0);
    return bytesRead === length ? buffer : null;
  } catch {
    return null;
  } finally {
    if (handle !== undefined) await fs.close(handle).catch((): void => undefined);
  }
};

export const getShaderCacheKey = async (titleId: string, dataPath: string): Promise<string> => {
  const shaderCacheDir = path.resolve(dataPath, "games", titleId.toLowerCase(), "cache", "shader");
  const guestToc = await readFileStart(path.resolve(shaderCacheDir, "guest.toc"), 8);
  const sharedToc = await readFileStart(path.resolve(shaderCacheDir, "shared.toc"), 12);

  if (!guestToc || !sharedToc) {
    return null;
  }

  const guestMagic = guestToc.readUInt32LE(0);
  const sharedMagic = sharedToc.readUInt32LE(0);

  if (guestMagic !== 0x47434f54 || sharedMagic !== 0x53434f54) {
    return null;
  }

  const guestVersionPacked = guestToc.readUInt32LE(4);
  const sharedFormatVersionPacked = sharedToc.readUInt32LE(4);
  const sharedCodeGenVersion = sharedToc.readUInt32LE(8);

  return `guest-${guestVersionPacked}_shared-${sharedFormatVersionPacked}_codegen-${sharedCodeGenVersion}`;
};

const codeGenVersionOf = (cacheKey: string) => Number(/codegen-(\d+)$/.exec(cacheKey)?.[1] ?? -1);

// The cache version of each game's shader cache in a Ryubing data folder, and the newest of them, which is the version
// that folder's emulator wrote most recently: the one its user is on now.
export const getShaderCacheKeys = async (dataPath: string, emulator?: EmulatorKind): Promise<LocalShaderCacheKeys> => {
  const byTitle: LocalShaderCacheKeys["byTitle"] = {};
  if (!dataPath || !supportsShaderSharing(normalizeKind(emulator))) {
    return { newest: null, byTitle };
  }

  const titleIds = (await scanGames("ryujinx", dataPath).catch((): string[] => []))
    .filter(titleId => /^[0-9a-f]{16}$/i.test(titleId));
  const keys = await Promise.all(titleIds.map(titleId => getShaderCacheKey(titleId, dataPath).catch((): string => null)));
  const gamesPerKey = new Map<string, number>();

  titleIds.forEach((titleId, index) => {
    const key = keys[index];
    if (!key) return;
    byTitle[titleId.toUpperCase()] = key;
    gamesPerKey.set(key, (gamesPerKey.get(key) || 0) + 1);
  });

  const newest = Array.from(gamesPerKey.entries())
    .sort(([leftKey, leftGames], [rightKey, rightGames]) => codeGenVersionOf(rightKey) - codeGenVersionOf(leftKey) || rightGames - leftGames)[0]?.[0] ?? null;

  return { newest, byTitle };
};

export const installShaders = async (mainWindow: BrowserWindow, ...args: installShadersProps): Promise<boolean> => {
  const [titleId, dataPath, shaderPath] = args;

  const shaderCacheDir = path.resolve(dataPath, "games", titleId.toLowerCase(), "cache", "shader");
  await fs.ensureDir(shaderCacheDir);
  await fs.emptyDir(shaderCacheDir);

  // The downloaded cache replaces everything, including shaders RyuSAK built, so their record goes too.
  await fs.remove(path.resolve(shaderCacheDir, "..", "ryusak-built.json"));

  const shaderCacheZipPath = path.resolve(shaderCacheDir, `${titleId}.zip`);
  const result = await HttpService.getShadersZipWithProgress(titleId, shaderCacheZipPath, mainWindow, shaderPath);

  if (!result) {
    return null;
  }

  try {
    await extractShaderCacheZip(shaderCacheZipPath, shaderCacheDir);
  } finally {
    await fs.remove(shaderCacheZipPath);
  }

  return true;
};

export const shareShaders = async (mainWindow: BrowserWindow, ...args: shareShaders) => {
  const [titleId, dataPath, localCount] = args;
  const metadata = await EShopMetaService.getEShopMeta(titleId);
  const gameCacheDir = path.resolve(dataPath, "games", titleId.toLowerCase(), "cache");
  let shaderCacheDir = path.resolve(gameCacheDir, "shader");
  let exportDir: string = null;
  const shaderCacheZipPath = path.resolve(app.getPath("temp"), `ryusak-${titleId}-${Date.now()}.zip`);

  // Shaders RyuSAK built from the game files are only for this computer, so they are left out of shared caches.
  if (await fs.pathExists(path.resolve(gameCacheDir, "ryusak-built.json"))) {
    exportDir = await exportShadersForSharing(titleId, dataPath);
    if (!exportDir) {
      return { error: true, code: "SHADER_EXPORT_FAIL", message: null };
    }

    shaderCacheDir = exportDir;
  }

  try {
    const shaderCacheZip = new zip();
    shaderCacheZip.addLocalFile(path.resolve(shaderCacheDir, "guest.data"));
    shaderCacheZip.addLocalFile(path.resolve(shaderCacheDir, "guest.toc"));
    shaderCacheZip.addLocalFile(path.resolve(shaderCacheDir, "shared.data"));
    shaderCacheZip.addLocalFile(path.resolve(shaderCacheDir, "shared.toc"));

    await writeZipAsync(shaderCacheZip, shaderCacheZipPath);
  } finally {
    if (exportDir) {
      await fs.remove(exportDir).catch(() => null);
    }
  }

  mainWindow.webContents.send("download-progress", titleId, "100.00");

  try {
    const formData = new FormData();
    formData.append("file", fs.createReadStream(shaderCacheZipPath));
    const uploadRes = await HttpService.postShaderUpload(formData as any, formData.getHeaders());

    if (!uploadRes.ok) {
      return { error: true, code: "SHADER_UPLOAD_FAIL", message: `${uploadRes.status} - ${uploadRes.statusText}` };
    }

    const uploadJson = await uploadRes.json() as MirrorUploadResponse;
    const postRes = await HttpService.postShaders({
      name: metadata.name,
      titleId: metadata.id,
      fileId: uploadJson.fileId,
      deletionToken: uploadJson.deletionToken,
      shaderCount: localCount
    });

    if (postRes.ok) {
      return { error: false, code: null, message: null };
    }

    if (postRes.status == 409) {
      return { error: true, code: "SHADER_POST_DUPLICATE", message: null };
    }

    return { error: true, code: "SHADER_POST_FAIL", message: `${postRes.status} - ${postRes.statusText}` };
  } finally {
    await fs.remove(shaderCacheZipPath);
  }
};
