import AdmZip from "adm-zip";
import fs from "fs-extra";
import path from "path";
import { Readable, Transform } from "stream";
import zlib from "zlib";

// Applies a full app package (the Linux/Steam Deck zip) to the running install the way MDPro4 applies its patches:
// validate everything first, journal every change (originals are moved aside, never overwritten), write the
// version marker last, and put every original back if any step fails.

export interface ApplyProgress {
  // unpack: bytes unpacked from the zip; apply: files put in place; restore: files put back after a failure
  phase: "unpack" | "apply" | "restore";
  done: number;
  total: number;
}

export interface ApplyZipPackageOptions {
  zipPath: string;
  installDir: string;
  workDir: string;
  targetVersion: string;
  // The program file the package must contain; the first one found is the one to start afterwards.
  executableNames: string[];
  versionMarker: string;
  manifestName: string;
  preserve: string[];
  executables: string[];
  log: (message: string) => void;
  onProgress?: (progress: ApplyProgress) => void;
  retryDelayMs?: number;
}

export interface ApplyZipPackageResult {
  ok: boolean;
  // false when the update stopped before any install file was touched
  changed: boolean;
  error?: string;
  // set when the rollback couldn't restore everything; the originals are kept here
  recoveryPath?: string;
  written?: number;
  deleted?: number;
  // The program file the installed package has (one of executableNames).
  executable?: string;
}

interface JournalEntry {
  target: string;
  label: string;
  backup: string | null;
  placed: boolean;
}

const MANIFEST_SCHEMA = "ryusak-installed-files-v1";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const lstatOrNull = (target: string) => fs.lstat(target).catch((): null => null);

const isPreserved = (key: string, preserve: string[]) =>
  preserve.some((entry) => key === entry || key.indexOf(`${entry}/`) === 0);

const listFiles = async (root: string, prefix = ""): Promise<string[]> => {
  const files: string[] = [];
  const entries = await fs.readdir(prefix ? path.join(root, prefix) : root, { withFileTypes: true });

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const key = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      const children = await listFiles(root, key);
      for (let child = 0; child < children.length; child++) {
        files.push(children[child]);
      }
    } else {
      files.push(key);
    }
  }

  return files;
};

// Refuses absolute paths, ".." escapes and anything that would be written through a symlinked folder.
const resolveInside = async (root: string, key: string) => {
  const parts = key.split("/");

  if (!key || path.isAbsolute(key) || key.indexOf(":") !== -1 || key.indexOf("\\") !== -1 || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Invalid update path: ${key}`);
  }

  const target = path.join(root, ...parts);
  if (target.indexOf(root + path.sep) !== 0) {
    throw new Error(`Refusing to touch a path outside the install directory: ${key}`);
  }

  let current = root;
  for (let index = 0; index < parts.length - 1; index++) {
    current = path.join(current, parts[index]);
    const stat = await lstatOrNull(current);
    if (!stat) {
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Update path crosses a symbolic link: ${key}`);
    }
  }

  return target;
};

// rename() keeps running binaries valid on Linux. Across file systems it falls back to copy + rename.
const moveFile = async (source: string, destination: string) => {
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }

    const temporary = `${destination}.ryusak-partial`;
    try {
      await fs.copy(source, temporary, { overwrite: true, preserveTimestamps: true });
      await fs.rename(temporary, destination);
    } catch (copyError) {
      await fs.remove(temporary).catch((): void => undefined);
      throw copyError;
    }
    await fs.remove(source);
  }
};

const withRetry = async (action: () => Promise<unknown>, description: string, log: (message: string) => void, delayMs: number, attempts = 5) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await action();
      return;
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
      log(`Retry ${attempt} failed for ${description}: ${errorMessage(error)}`);
      await delay(delayMs);
    }
  }
};

const ensureParentDirs = async (root: string, directory: string, created: string[]) => {
  const missing: string[] = [];
  let current = directory;

  while (current.length > root.length && !(await lstatOrNull(current))) {
    missing.unshift(current);
    current = path.dirname(current);
  }

  for (let index = 0; index < missing.length; index++) {
    await fs.mkdir(missing[index]);
    created.push(missing[index]);
  }
};

const findPackageRoot = async (extractDir: string, executableNames: string[]) => {
  const found = (dir: string) => executableNames.find((name) => fs.existsSync(path.join(dir, name)));

  const atTop = found(extractDir);
  if (atTop) {
    return { root: extractDir, executable: atTop };
  }

  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const executable = entry.isDirectory() ? found(path.join(extractDir, entry.name)) : undefined;
    if (executable) {
      return { root: path.join(extractDir, entry.name), executable };
    }
  }

  throw new Error(`The update package doesn't contain ${executableNames.join(" or ")}.`);
};

const readPackageVersion = async (markerPath: string) => {
  try {
    return String((await fs.readJson(markerPath)).version || "");
  } catch {
    return "";
  }
};

const readManifest = async (manifestPath: string): Promise<string[]> => {
  try {
    const manifest = await fs.readJson(manifestPath);
    return Array.isArray(manifest?.files) ? manifest.files.filter((file: unknown) => typeof file === "string") : [];
  } catch {
    return [];
  }
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

// Calls report at most every 100 ms (and always for the last step), and gives EmuSAK's window a turn each time.
const progressReporter = (report: (done: number, total: number) => void) => {
  let last = 0;
  return async (done: number, total: number) => {
    const now = Date.now();
    if (done < total && now - last < 100) {
      return;
    }
    last = now;
    report(done, total);
    await nextTurn();
  };
};

// Where an entry of the zip goes inside the unpack folder. Refuses absolute paths, drive letters, ".." and names with
// a colon or a NUL in them. A folder entry may be the unpack folder itself; a file never is.
const resolveArchivePath = (root: string, name: string, isFolder: boolean) => {
  const parts = name.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if ((!isFolder && parts.length === 0) || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name)
    || parts.some((part) => part === ".." || part.indexOf(":") !== -1 || part.indexOf("\0") !== -1)) {
    throw new Error(`Invalid path in the update package: ${name}`);
  }

  return path.join(root, ...parts);
};

// CRC-32, as stored in the zip for each file. Node 16 (Electron 18) has no zlib.crc32, and this runs on chunks of a
// megabyte or so, so EmuSAK's window never waits on it for long.
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c;
});
const updateCrc32 = (crc: number, chunk: Buffer) => {
  let c = ~crc;
  for (let index = 0; index < chunk.length; index++) {
    c = CRC_TABLE[(c ^ chunk[index]) & 0xff] ^ (c >>> 8);
  }
  return ~c >>> 0;
};

// Unpacks one file of the zip: zlib inflates it off the main thread and it is written as it comes, so EmuSAK's window
// keeps showing progress even through the program file, which is most of the package. Like adm-zip, it checks each
// file's size and CRC-32 and keeps the Unix permission bits stored in the zip.
const unpackFile = async (entry: AdmZip.IZipEntry, target: string, onBytes: (written: number) => void) => {
  const header = entry.header;
  if (header.flags & 1) {
    throw new Error(`The update package's ${entry.entryName} is encrypted.`);
  }
  if (header.method !== 0 && header.method !== 8) {
    throw new Error(`The update package's ${entry.entryName} uses an unknown compression method.`);
  }

  // The compressed data is handed over a megabyte at a time, so it is inflated at the pace the file is written.
  const compressed = entry.getCompressedData();
  const slice = 1024 * 1024;
  let offset = 0;
  const source = new Readable({
    read() {
      if (offset >= compressed.length) {
        this.push(null);
        return;
      }
      const end = Math.min(compressed.length, offset + slice);
      this.push(compressed.subarray(offset, end));
      offset = end;
    }
  });
  let written = 0;
  let crc = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      written += chunk.length;
      crc = updateCrc32(crc, chunk);
      onBytes(written);
      done(null, chunk);
    }
  });
  const inflate = header.method === 8 && compressed.length > 0 ? zlib.createInflateRaw({ chunkSize: slice }) : null;
  const output = fs.createWriteStream(target);

  await new Promise<void>((resolve, reject) => {
    let failed = false;
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      source.destroy();
      inflate?.destroy();
      count.destroy();
      output.destroy();
      reject(error);
    };
    source.on("error", fail);
    inflate?.on("error", fail);
    count.on("error", fail);
    output.on("error", fail);
    // "close" rather than "finish": the file's handle is closed by then.
    output.on("close", () => {
      if (!failed) resolve();
    });
    (inflate ? source.pipe(inflate).pipe(count) : source.pipe(count)).pipe(output);
  });

  if (written !== header.size || crc !== header.crc >>> 0) {
    throw new Error(`The update package's ${entry.entryName} didn't unpack correctly.`);
  }

  await fs.chmod(target, ((header.attr >>> 16) & 0xfff) || 0o666);
};

// Unpacks the zip file by file, reporting the bytes written, without blocking EmuSAK's window: the zip is read
// asynchronously, adm-zip only parses its index, and each file is inflated and written by unpackFile.
const extractArchive = async (zipPath: string, targetDir: string, report: (done: number, total: number) => Promise<void>) => {
  const archive = new AdmZip(await fs.readFile(zipPath));
  const entries = archive.getEntries();
  const total = entries.reduce((sum, entry) => sum + (entry.isDirectory ? 0 : entry.header.size), 0);
  let done = 0;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const target = resolveArchivePath(targetDir, entry.entryName, entry.isDirectory);
    if (entry.isDirectory) {
      await fs.ensureDir(target);
      continue;
    }

    await fs.ensureDir(path.dirname(target));
    const before = done;
    await unpackFile(entry, target, (written) => {
      // Progress inside a file is best effort; the report after each file is awaited.
      report(before + written, total).catch((): void => undefined);
    });
    done += entry.header.size;
    await report(done, total);
  }

  await report(total, total);
};

export const applyZipPackage = async (options: ApplyZipPackageOptions): Promise<ApplyZipPackageResult> => {
  const log = options.log;
  const retryDelayMs = options.retryDelayMs ?? 300;
  const installRoot = path.resolve(options.installDir);
  const extractDir = path.join(options.workDir, "extract");
  const backupDir = path.join(options.workDir, "backup");
  const markerKey = options.versionMarker;
  const journal: JournalEntry[] = [];
  const createdDirs: string[] = [];
  let changesStarted = false;
  const reportPhase = (phase: ApplyProgress["phase"]) => progressReporter((done, total) => options.onProgress?.({ phase, done, total }));

  try {
    await fs.remove(extractDir);
    await fs.ensureDir(extractDir);
    if (await fs.pathExists(backupDir)) {
      // Keep an earlier attempt's recovery files instead of overwriting them.
      await fs.move(backupDir, `${backupDir}-${Date.now()}`);
    }

    await extractArchive(options.zipPath, extractDir, reportPhase("unpack"));

    const { root: packageRoot, executable } = await findPackageRoot(extractDir, options.executableNames);
    const packagedVersion = await readPackageVersion(path.join(packageRoot, ...markerKey.split("/")));
    if (packagedVersion !== options.targetVersion) {
      throw new Error(`The update package contains version ${packagedVersion || "unknown"} instead of ${options.targetVersion}.`);
    }

    const packageKeys = (await listFiles(packageRoot)).filter((key) => !isPreserved(key, options.preserve));
    // The version marker goes last, so an interrupted update still reports the old version (MDPro4 does the same).
    packageKeys.sort((left, right) => {
      const markerOrder = (left === markerKey ? 1 : 0) - (right === markerKey ? 1 : 0);
      return markerOrder || (left < right ? -1 : left > right ? 1 : 0);
    });

    const packageKeySet = new Set(packageKeys);
    const previousKeys = await readManifest(path.join(installRoot, options.manifestName));
    const deletions: Array<{ key: string; target: string }> = [];
    for (let index = 0; index < previousKeys.length; index++) {
      const key = previousKeys[index];
      if (packageKeySet.has(key) || isPreserved(key, options.preserve)) {
        continue;
      }
      const target = await resolveInside(installRoot, key);
      const stat = await lstatOrNull(target);
      if (stat && !stat.isDirectory()) {
        deletions.push({ key, target });
      }
    }

    const writes: Array<{ key: string; source: string; target: string }> = [];
    for (let index = 0; index < packageKeys.length; index++) {
      const key = packageKeys[index];
      const target = await resolveInside(installRoot, key);
      const stat = await lstatOrNull(target);
      if (stat && stat.isDirectory()) {
        throw new Error(`A folder is in the way of ${key}.`);
      }
      writes.push({ key, source: path.join(packageRoot, ...key.split("/")), target });
    }

    // The file list of this update decides what the next update may delete. It is journaled like any other file.
    const manifestSource = path.join(options.workDir, `${options.manifestName}.new`);
    await fs.writeJson(manifestSource, { schema: MANIFEST_SCHEMA, version: options.targetVersion, files: packageKeys }, { spaces: 2 });
    writes.push({ key: options.manifestName, source: manifestSource, target: await resolveInside(installRoot, options.manifestName) });

    log(`Validated the v${options.targetVersion} package: ${packageKeys.length} files to install, ${deletions.length} old files to remove.`);

    await fs.ensureDir(backupDir);
    changesStarted = true;
    let backupIndex = 0;
    const nextBackupPath = () => path.join(backupDir, String(backupIndex++));
    const reportApply = reportPhase("apply");
    const changes = deletions.length + writes.length;

    for (let index = 0; index < deletions.length; index++) {
      const deletion = deletions[index];
      const entry: JournalEntry = { target: deletion.target, label: deletion.key, backup: null, placed: false };
      const backup = nextBackupPath();
      journal.push(entry);
      await withRetry(() => moveFile(deletion.target, backup), `delete ${deletion.key}`, log, retryDelayMs);
      entry.backup = backup;
      await reportApply(index + 1, changes);
    }

    for (let index = 0; index < writes.length; index++) {
      const write = writes[index];
      await ensureParentDirs(installRoot, path.dirname(write.target), createdDirs);

      const entry: JournalEntry = { target: write.target, label: write.key, backup: null, placed: false };
      journal.push(entry);
      if (await lstatOrNull(write.target)) {
        const backup = nextBackupPath();
        await withRetry(() => moveFile(write.target, backup), `back up ${write.key}`, log, retryDelayMs);
        entry.backup = backup;
      }

      await withRetry(() => moveFile(write.source, write.target), `install ${write.key}`, log, retryDelayMs);
      entry.placed = true;
      await reportApply(deletions.length + index + 1, changes);
    }

    if (process.platform !== "win32") {
      for (let index = 0; index < options.executables.length; index++) {
        const target = path.join(installRoot, options.executables[index]);
        if (await fs.pathExists(target)) {
          await fs.chmod(target, 0o755);
        }
      }
    }

    await fs.remove(backupDir).catch((error) => log(`Could not remove ${backupDir}: ${errorMessage(error)}`));
    await fs.remove(extractDir).catch((error) => log(`Could not remove ${extractDir}: ${errorMessage(error)}`));
    log(`Installed ${packageKeys.length} files and removed ${deletions.length} old files.`);
    return { ok: true, changed: true, written: packageKeys.length, deleted: deletions.length, executable };
  } catch (error) {
    const message = errorMessage(error);
    log(`Update failed: ${message}`);

    if (!changesStarted) {
      await fs.remove(extractDir).catch((): void => undefined);
      return { ok: false, changed: false, error: `${message} No files were changed.` };
    }

    log("Restoring the previous version...");
    let recoveryFailed = false;
    const reportRestore = reportPhase("restore");
    for (let index = journal.length - 1; index >= 0; index--) {
      const entry = journal[index];
      try {
        if (entry.placed) {
          await withRetry(() => fs.remove(entry.target), `remove ${entry.label}`, log, retryDelayMs);
        }
        if (entry.backup) {
          await withRetry(() => moveFile(entry.backup, entry.target), `restore ${entry.label}`, log, retryDelayMs);
        }
      } catch (rollbackError) {
        recoveryFailed = true;
        log(`Rollback failed for ${entry.target}: ${errorMessage(rollbackError)}`);
      }
      await reportRestore(journal.length - index, journal.length);
    }

    for (let index = createdDirs.length - 1; index >= 0; index--) {
      await fs.rmdir(createdDirs[index]).catch((rmdirError) => log(`Rollback could not remove folder ${createdDirs[index]}: ${errorMessage(rmdirError)}`));
    }

    if (recoveryFailed) {
      log(`Recovery files retained at ${backupDir}`);
      return { ok: false, changed: true, error: message, recoveryPath: backupDir };
    }

    log("Rolled back the unsuccessful update.");
    await fs.remove(backupDir).catch((): void => undefined);
    await fs.remove(extractDir).catch((): void => undefined);
    return { ok: false, changed: true, error: message };
  }
};
