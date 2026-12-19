import fs from "fs-extra";
import { promises as nativeFs } from "fs";
import path from "path";
import zip from "adm-zip";

// The four files of a Ryubing shader cache. Only these are taken from a downloaded cache, and they are written under
// these names, never under a path from the ZIP, so nothing else a ZIP might carry (another file, or a name pointing
// somewhere else) ever lands on the player's PC.
export const RYUBING_CACHE_FILES = ["guest.data", "guest.toc", "shared.data", "shared.toc"];

export const extractShaderCacheZip = async (zipPath: string, destDir: string): Promise<void> => {
  const found = new Map<string, zip.IZipEntry>();
  for (const entry of new zip(zipPath).getEntries()) {
    if (entry.isDirectory) continue;
    const fileName = entry.entryName.split(/[\\/]/).pop().toLowerCase();
    if (!RYUBING_CACHE_FILES.includes(fileName)) continue;
    if (found.has(fileName)) throw new Error(`The downloaded shader cache holds ${fileName} twice.`);
    found.set(fileName, entry);
  }

  const missing = RYUBING_CACHE_FILES.filter(fileName => !found.has(fileName));
  if (missing.length > 0) throw new Error(`The downloaded shader cache is missing ${missing.join(", ")}.`);

  for (const fileName of RYUBING_CACHE_FILES) {
    await fs.writeFile(path.join(destDir, fileName), found.get(fileName).getData());
  }
};

// Folders beside a game's shader folder while a downloaded cache replaces it. Each name says what is to become of the
// folder, so wherever EmuSAK stops (closed, or the PC switched off), the next look at the game puts things right:
//   shader.emusak-download  the downloaded ZIP and the cache unpacked from it: deleted
//   shader.emusak-new       that cache, moved beside the shader folder to go in next: deleted if it never went in
//   shader.emusak-previous  the player's cache, set aside while the new one goes in. Until the replace has finished,
//                           this is the cache to keep.
//   shader.emusak-replaced  the old cache once the replace has finished, or what a recovery set aside: deleted
const downloadShaderCacheFolder = (shaderCacheDir: string) => `${shaderCacheDir}.emusak-download`;
const incomingShaderCacheFolder = (shaderCacheDir: string) => `${shaderCacheDir}.emusak-new`;
const previousShaderCacheFolder = (shaderCacheDir: string) => `${shaderCacheDir}.emusak-previous`;
const replacedShaderCacheFolder = (shaderCacheDir: string) => `${shaderCacheDir}.emusak-replaced`;

// What EmuSAK does to one game's shader folders happens one thing at a time, so the recovery that runs whenever the game
// list loads never runs into a download half way through.
const shaderFolderQueues = new Map<string, Promise<void>>();

const inShaderFolderQueue = <T>(shaderCacheDir: string, work: () => Promise<T>): Promise<T> => {
  const key = process.platform === "win32" ? path.resolve(shaderCacheDir).toLowerCase() : path.resolve(shaderCacheDir);
  const result = (shaderFolderQueues.get(key) ?? Promise.resolve()).then(work);
  const done = result.then((): void => undefined, (): void => undefined);
  shaderFolderQueues.set(key, done);
  done.then(() => {
    if (shaderFolderQueues.get(key) === done) shaderFolderQueues.delete(key);
  });
  return result;
};

// Puts right what a replace that didn't finish left beside the shader folder. Until a replace has finished, the cache it
// set aside is the player's, so that is the one kept, even over a shader folder Ryubing has started since (it makes one
// whenever a game starts), which holds only what it compiled since. Plain renames, without fs-extra's retries on
// Windows: while Ryubing has the folder open, this fails at once, changes nothing, and is tried again the next time.
const recoverInQueue = async (shaderCacheDir: string): Promise<void> => {
  const previous = previousShaderCacheFolder(shaderCacheDir);
  const replaced = replacedShaderCacheFolder(shaderCacheDir);

  if (await fs.pathExists(previous)) {
    await fs.remove(replaced);
    if (await fs.pathExists(shaderCacheDir)) await nativeFs.rename(shaderCacheDir, replaced);
    await nativeFs.rename(previous, shaderCacheDir);
  }

  await fs.remove(replaced);
  await fs.remove(incomingShaderCacheFolder(shaderCacheDir));
  await fs.remove(downloadShaderCacheFolder(shaderCacheDir));
};

export const recoverShaderCacheReplace = (shaderCacheDir: string): Promise<void> =>
  inShaderFolderQueue(shaderCacheDir, () => recoverInQueue(shaderCacheDir));

// Recovers, in the background, every game in a Ryubing data folder whose shader folder a download left half replaced.
// Runs whenever the game list is read, so the player's cache is back as soon as EmuSAK is open again, not only at that
// game's next download.
export const recoverShaderCacheReplaces = (dataPath: string, titleIds: string[]): Promise<void[]> => Promise.all(titleIds
  .filter(titleId => /^[0-9a-f]{16}$/i.test(titleId))
  .map(titleId => recoverShaderCacheReplace(path.resolve(dataPath, "games", titleId.toLowerCase(), "cache", "shader"))
    .catch((error: Error) => console.warn(`The shader cache of ${titleId} can't be put back yet: ${error.message}`))));

// Puts the cache unpacked in unpackedDir in place of the game's shader folder. The player's cache is set aside only once
// the new one waits beside it, and comes back if the new one can't go in. A rename fails while Ryubing has a file of the
// folder open on Windows, which leaves the player's cache as it was.
const replaceInQueue = async (shaderCacheDir: string, unpackedDir: string): Promise<void> => {
  const incoming = incomingShaderCacheFolder(shaderCacheDir);
  const previous = previousShaderCacheFolder(shaderCacheDir);
  const replaced = replacedShaderCacheFolder(shaderCacheDir);

  // If something still holds the new files (a virus scan, say), fs-extra retries this rename for up to a minute on
  // Windows, and that wait happens while the player's cache is still in place.
  await fs.rename(unpackedDir, incoming);

  const hadCache = await fs.pathExists(shaderCacheDir);
  if (hadCache) await fs.rename(shaderCacheDir, previous);

  try {
    await fs.rename(incoming, shaderCacheDir);
  } catch (error) {
    // If Ryubing has started a new shader folder meanwhile, the recovery sets that aside first. If even that can't be
    // done yet, the player's cache stays set aside for the next recovery to put back.
    if (hadCache) {
      await fs.rename(previous, shaderCacheDir).catch(() => recoverInQueue(shaderCacheDir)).catch((): void => undefined);
    }
    throw error;
  }

  // The new cache is in, so the replace has finished, and from here the old one is only something to delete.
  if (hadCache) {
    await fs.rename(previous, replaced);
    await fs.remove(replaced).catch((): void => undefined);
  }
};

// Replaces a game's shader folder with a downloaded cache. download() saves the ZIP to the path it is given and returns
// something falsy if it couldn't. The player's cache stays as it is until the whole cache is downloaded and unpacked,
// so a failed or cancelled download, an error from the server or a broken ZIP never costs them the cache they had.
export const installDownloadedShaderCache = (shaderCacheDir: string, download: (zipPath: string) => Promise<unknown>): Promise<boolean> =>
  inShaderFolderQueue(shaderCacheDir, async () => {
    await recoverInQueue(shaderCacheDir);
    const downloadDir = downloadShaderCacheFolder(shaderCacheDir);
    const unpackedDir = path.join(downloadDir, "shader");
    await fs.ensureDir(unpackedDir);

    try {
      const zipPath = path.join(downloadDir, "shader.zip");
      if (!await download(zipPath)) return false;
      await extractShaderCacheZip(zipPath, unpackedDir);
      await replaceInQueue(shaderCacheDir, unpackedDir);
      return true;
    } finally {
      await fs.remove(downloadDir).catch((): void => undefined);
      await fs.remove(incomingShaderCacheFolder(shaderCacheDir)).catch((): void => undefined);
    }
  });
