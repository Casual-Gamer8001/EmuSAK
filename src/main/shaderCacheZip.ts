import fs from "fs-extra";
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
