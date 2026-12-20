import { app, BrowserWindow, shell } from "electron";
import child_process from "child_process";
import fs from "fs-extra";
import path from "path";
import semver from "semver";
import type { RequestInit } from "node-fetch";
import HttpService, { getReleaseFeedUrl } from "../services/HttpService";
import { appendUpdateLog } from "./updateLog";
import { getPlatformAssetPattern, pickNewestRelease, RELEASES_PAGE_URL, resolveExpectedSha256, selectReleaseAsset } from "./releaseFeed";
import { downloadVerified, DownloadCancelledError, DownloadResponse, sha256File } from "./verifiedDownload";
import { applyZipPackage, ApplyProgress } from "./packageApply";

// In-app updater, modelled on MDPro4's: every update gets its own staging folder (updates/<version>/) with a
// bootstrap log and an apply log, downloads are verified against the release's SHA-256 before anything runs,
// Windows hands off to a small helper that owns the install while EmuSAK is closed, and the outcome is
// recorded in updates/last-update.json so the next launch can report it.

export type UpdateStage = "checking" | "downloading" | "verified" | "handoff" | "installing" | "restarting";

export interface UpdateProgress {
  stage: UpdateStage;
  version?: string;
  received?: number;
  total?: number;
  // While EmuSAK installs a Linux package itself: unpacking (bytes), putting files in place or restoring (files).
  phase?: ApplyProgress["phase"];
  done?: number;
  count?: number;
}

export interface UpdateResult {
  ok: boolean;
  error?: string;
  logPath?: string;
  openedReleasePage?: boolean;
  // The player cancelled before anything was changed.
  cancelled?: boolean;
}

export interface InstallOptions {
  // The Windows update window's texts in the player's language; the helper has English ones built in.
  helperText?: unknown;
}

export interface UpdateStatus {
  schema?: string;
  result: "success" | "rolled-back" | "aborted" | "failed";
  fromVersion?: string;
  targetVersion?: string;
  message?: string;
  logPath?: string;
  recoveryPath?: string;
  finishedAt?: string;
  acknowledged?: boolean;
}

const HELPER_FILE_NAME = "RyuSAK.UpdateHelper.exe";
const HELPER_RECEIPT_NAME = "build-receipt.json";
const STATUS_FILE_NAME = "last-update.json";
const LOCK_FILE_NAME = "update.lock";
const JOB_SCHEMA = "ryusak-update-job-v1";
const STATUS_SCHEMA = "ryusak-update-status-v1";
const LOCK_MAX_AGE_MS = 30 * 60 * 1000;
const KEPT_UPDATE_FOLDERS = 3;
// EmuSAK's program file is still called RyuSAK, as older versions expect when they update. A later version may
// install it as EmuSAK, so the updater accepts either and starts whichever the new version has.
const PROGRAM_NAMES = ["RyuSAK", "EmuSAK"];
const LINUX_EXECUTABLES = [...PROGRAM_NAMES, "chrome_crashpad_handler", "chrome-sandbox"];

// The running program's name first, then the other names it may be installed under.
const programNamesStartingWith = (current: string) =>
  [current, ...PROGRAM_NAMES.filter((name) => name.toLowerCase() !== current.toLowerCase())];

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Only short texts under plain names reach the helper's job file; anything else is left out and the helper uses its
// own English text for it.
const cleanHelperText = (text: unknown): Record<string, string> | undefined => {
  if (!text || typeof text !== "object" || Array.isArray(text)) {
    return undefined;
  }

  const cleaned: Record<string, string> = {};
  Object.entries(text as Record<string, unknown>).slice(0, 60).forEach(([key, value]) => {
    if (/^[a-zA-Z]{1,40}$/.test(key) && typeof value === "string" && value.trim() && value.length <= 300) {
      cleaned[key] = value;
    }
  });

  return Object.keys(cleaned).length ? cleaned : undefined;
};

const isInside = (child: string, parent: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return !!relative && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
};

// Cleanup must never stop at the first file that is still in use (e.g. a helper that is just exiting).
const removeQuietly = (target: string) => {
  try {
    fs.removeSync(target);
  } catch (error) {
    console.error(`Could not remove ${target}`, error);
  }
};

export default class AppUpdater {
  private busy = false;
  // Set while an update can still be cancelled: until the download is verified, nothing has changed.
  private cancelController: AbortController = null;

  constructor(private readonly isPortable: boolean, private readonly cacheDir: string) {}

  public cancelUpdate() {
    if (!this.cancelController) {
      return false;
    }

    this.cancelController.abort();
    return true;
  }

  public async openReleaseNotes() {
    await shell.openExternal(await this.getNewestReleasePage());
  }

  // Standard Windows installs keep downloads out of the roaming profile; portable builds keep them next to EmuSAK.
  // The folder keeps its RyuSAK name: the update helper of an older version records its result there.
  public getUpdatesRoot() {
    if (process.platform === "win32" && !this.isPortable && process.env.LOCALAPPDATA) {
      return path.join(process.env.LOCALAPPDATA, "RyuSAK", "updates");
    }

    return path.join(this.cacheDir, "updates");
  }

  // One updater per install (MDPro4's fix after two overlapping updates broke an install): while the helper owns
  // the install, a new EmuSAK window would lock the files it is replacing, so EmuSAK waits for it instead.
  public isUpdateInProgress() {
    try {
      const lock = fs.readJsonSync(path.join(this.getUpdatesRoot(), LOCK_FILE_NAME));
      const startedAt = Date.parse(lock?.startedAt);
      if (typeof lock?.pid !== "number" || isNaN(startedAt) || Date.now() - startedAt > LOCK_MAX_AGE_MS) {
        return false;
      }

      process.kill(lock.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
  }

  public readLastStatus(): UpdateStatus | null {
    const status = this.readStatusFile();
    return status && !status.acknowledged ? status : null;
  }

  public acknowledgeLastStatus() {
    const status = this.readStatusFile();
    if (status && !status.acknowledged) {
      this.writeStatusFile({ ...status, acknowledged: true });
    }
  }

  public async openLog(target: string) {
    const resolved = path.resolve(String(target || ""));
    if (!isInside(resolved, this.getUpdatesRoot()) || !(await fs.pathExists(resolved))) {
      return false;
    }

    return (await shell.openPath(resolved)) === "";
  }

  // The page of the newest release, for platforms that install updates by hand. GitHub's "latest" page is the
  // fallback, since a newer release may be published without GitHub's "Latest" mark.
  private async getNewestReleasePage() {
    try {
      const response = await HttpService.request(getReleaseFeedUrl());
      if (response.ok) {
        const pageUrl = pickNewestRelease(await response.json(), null).pageUrl;
        if (/^https:\/\/github\.com\//i.test(pageUrl)) {
          return pageUrl;
        }
      }
    } catch (error) {
      console.error("Could not find the newest release page.", error);
    }

    return RELEASES_PAGE_URL;
  }

  // Keeps the logs of the last few updates and drops leftovers (downloads of versions already installed,
  // half-finished downloads, extracted packages). Recovery files from a failed rollback are never removed.
  public cleanUpOldUpdates() {
    const root = this.getUpdatesRoot();
    if (!fs.existsSync(root)) {
      return;
    }

    try {
      const recoveryPath = this.readStatusFile()?.recoveryPath;
      const currentVersion = app.getVersion();
      const folders = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({ folder: path.join(root, entry.name), modified: fs.statSync(path.join(root, entry.name)).mtimeMs }))
        .sort((left, right) => right.modified - left.modified);

      folders.forEach(({ folder }, index) => {
        if (recoveryPath && (isInside(recoveryPath, folder) || path.resolve(recoveryPath) === path.resolve(folder))) {
          return;
        }

        if (index >= KEPT_UPDATE_FOLDERS) {
          removeQuietly(folder);
          return;
        }

        const version = semver.valid(path.basename(folder));
        const alreadyInstalled = !!version && semver.lte(version, currentVersion);
        fs.readdirSync(folder).forEach((name) => {
          const leftover = /\.partial$/i.test(name)
            || name === "extract"
            || (alreadyInstalled && (/\.(exe|zip)$/i.test(name) || name === "helper"));
          if (leftover) {
            removeQuietly(path.join(folder, name));
          }
        });
      });
    } catch (error) {
      console.error("Could not clean up old EmuSAK updates.", error);
    }
  }

  public async installUpdate(mainWindow: BrowserWindow, options: InstallOptions = {}): Promise<UpdateResult> {
    if (this.busy) {
      return { ok: false, error: "An update is already being prepared." };
    }

    this.busy = true;
    const cancelController = new AbortController();
    const signal = cancelController.signal;
    const fetchSignal = signal as unknown as RequestInit["signal"];
    let logPath: string = null;
    const sendProgress = (progress: UpdateProgress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-progress", progress);
      }
    };

    try {
      const assetPattern = getPlatformAssetPattern(process.platform, process.arch);
      if (!assetPattern) {
        // No self-updating package for this platform (e.g. macOS): open the newest release's page instead.
        await shell.openExternal(await this.getNewestReleasePage());
        return { ok: true, openedReleasePage: true };
      }

      if (!app.isPackaged) {
        throw new Error("Updates can only be installed by a packaged EmuSAK build.");
      }

      this.cancelController = cancelController;
      sendProgress({ stage: "checking" });
      const response = await HttpService.request(getReleaseFeedUrl(), { signal: fetchSignal });
      if (!response.ok) {
        throw new Error(`GitHub release check failed with ${response.status} ${response.statusText}`);
      }

      const release = pickNewestRelease(await response.json(), assetPattern);
      const asset = selectReleaseAsset(release, assetPattern);
      const currentVersion = app.getVersion();
      const stagingDir = path.join(this.getUpdatesRoot(), release.version);
      await fs.ensureDir(stagingDir);

      const bootstrapLogPath = path.join(stagingDir, "update-bootstrap.log");
      logPath = bootstrapLogPath;
      const log = (message: string) => appendUpdateLog(bootstrapLogPath, message);
      log(`Preparing the update from ${currentVersion} to ${release.version} (${asset.name}).`);

      const expected = await resolveExpectedSha256(release, asset, async (url) => {
        const checksumResponse = await HttpService.request(url, { signal: fetchSignal });
        if (!checksumResponse.ok) {
          throw new Error(`Checksum download failed with ${checksumResponse.status} ${checksumResponse.statusText}`);
        }
        return checksumResponse.text();
      });
      log(`Expecting SHA-256 ${expected.sha256} (${expected.source}).`);

      const packagePath = path.join(stagingDir, asset.name);
      let lastProgressAt = 0;
      const download = await downloadVerified({
        url: asset.downloadUrl,
        destination: packagePath,
        sha256: expected.sha256,
        size: asset.size,
        signal,
        fetch: (url, init) => HttpService.request(url, { signal: init.signal as unknown as RequestInit["signal"] }) as unknown as Promise<DownloadResponse>,
        onProgress: (received, total) => {
          const now = Date.now();
          if (now - lastProgressAt >= 150 || received === total) {
            lastProgressAt = now;
            sendProgress({ stage: "downloading", version: release.version, received, total });
          }
        }
      });
      // A cancel that came in as the download finished still counts: nothing has changed yet.
      this.cancelController = null;
      if (signal.aborted) {
        throw new DownloadCancelledError();
      }
      log(download.reused ? `Reusing the verified download ${packagePath}` : `Downloaded and verified ${packagePath}`);
      sendProgress({ stage: "verified", version: release.version });

      if (process.platform === "win32") {
        await this.handOffToWindowsHelper(stagingDir, packagePath, expected.sha256, asset.size, currentVersion, release.version, log, cleanHelperText(options.helperText));
        sendProgress({ stage: "handoff", version: release.version });
        setTimeout(() => app.quit(), 500);
        return { ok: true, logPath };
      }

      sendProgress({ stage: "installing", version: release.version });
      logPath = path.join(stagingDir, "apply-update.log");
      const applied = await this.applyLinuxPackage(stagingDir, packagePath, currentVersion, release.version, logPath, (progress) => {
        sendProgress({ stage: "installing", version: release.version, phase: progress.phase, done: progress.done, count: progress.total });
      });
      if (!applied.ok) {
        return { ok: false, error: applied.error, logPath };
      }

      sendProgress({ stage: "restarting", version: release.version });
      // app.relaunch starts the new build only after this process has exited, so the single-instance lock is free.
      // If the new version installed the program under its other name, that one is started.
      const execPath = fs.existsSync(process.execPath) || !applied.executable
        ? undefined
        : path.join(path.dirname(process.execPath), applied.executable);
      app.relaunch(execPath ? { execPath, args: ["--no-sandbox"] } : { args: ["--no-sandbox"] });
      app.quit();
      return { ok: true, logPath };
    } catch (error) {
      if (signal.aborted || error instanceof DownloadCancelledError) {
        if (logPath) {
          appendUpdateLog(logPath, "The update was cancelled before anything was changed.");
        }
        return { ok: false, cancelled: true, logPath };
      }

      const message = errorMessage(error);
      if (logPath) {
        appendUpdateLog(logPath, `Update failed: ${message}`);
      }
      console.error(error);
      return { ok: false, error: message, logPath };
    } finally {
      this.busy = false;
      this.cancelController = null;
    }
  }

  private async handOffToWindowsHelper(stagingDir: string, installerPath: string, installerSha256: string, installerSize: number, currentVersion: string, targetVersion: string, log: (message: string) => void, text?: Record<string, string>) {
    const bundledDir = path.join(process.resourcesPath, "updater");
    const bundledHelper = path.join(bundledDir, HELPER_FILE_NAME);
    if (!(await fs.pathExists(bundledHelper))) {
      throw new Error("This EmuSAK build doesn't include its update helper. Please download the update from GitHub instead.");
    }

    // Like MDPro4's build receipt: only run the helper that the build recorded.
    const receipt = await fs.readJson(path.join(bundledDir, HELPER_RECEIPT_NAME)).catch((): null => null);
    const helperSha256 = await sha256File(bundledHelper);
    if (!receipt || String(receipt.sha256).toLowerCase() !== helperSha256) {
      throw new Error("EmuSAK's update helper doesn't match its build receipt. Please reinstall EmuSAK from GitHub.");
    }

    // The helper runs from the staging folder so setup is free to replace the copy inside the install.
    const helperDir = path.join(stagingDir, "helper");
    await fs.emptyDir(helperDir);
    const helperPath = path.join(helperDir, HELPER_FILE_NAME);
    await fs.copy(bundledHelper, helperPath);
    if (await sha256File(helperPath) !== helperSha256) {
      throw new Error("EmuSAK couldn't copy its update helper.");
    }

    const job = {
      schema: JOB_SCHEMA,
      installerPath,
      installerSha256,
      installerSize,
      installDir: path.dirname(app.getPath("exe")),
      launchExe: app.getPath("exe"),
      launchExeCandidates: programNamesStartingWith(path.basename(app.getPath("exe"), ".exe")).slice(1).map((name) => `${name}.exe`),
      waitPid: process.pid,
      currentVersion,
      targetVersion,
      portable: this.isPortable,
      logPath: path.join(stagingDir, "apply-update.log"),
      installerLogPath: path.join(stagingDir, "installer.log"),
      statusPath: path.join(this.getUpdatesRoot(), STATUS_FILE_NAME),
      lockPath: path.join(this.getUpdatesRoot(), LOCK_FILE_NAME),
      backupDir: path.join(stagingDir, "backup"),
      // Portable settings live in electron_cache inside the install; setup never touches them and neither does the helper.
      preserve: ["electron_cache"],
      handoffTimeoutSeconds: 120,
      installTimeoutSeconds: 900,
      text
    };
    const jobPath = path.join(helperDir, "update-job.json");
    await fs.writeJson(jobPath, job, { spaces: 2 });

    log(`Launching helper from ${helperPath} with job ${jobPath}`);
    const child = child_process.spawn(helperPath, ["--job", jobPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: false
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    child.unref();
    log("Helper launch request accepted by Windows.");
  }

  private async applyLinuxPackage(stagingDir: string, packagePath: string, currentVersion: string, targetVersion: string, logPath: string, onProgress?: (progress: ApplyProgress) => void) {
    const log = (message: string) => appendUpdateLog(logPath, message);
    log(`Starting the update from ${currentVersion} to ${targetVersion} using ${packagePath}`);

    const result = await applyZipPackage({
      zipPath: packagePath,
      installDir: path.dirname(app.getPath("exe")),
      workDir: stagingDir,
      targetVersion,
      executableNames: programNamesStartingWith(path.basename(app.getPath("exe"))),
      versionMarker: "resources/app/package.json",
      manifestName: ".ryusak-files.json",
      // Settings live in electron_cache, and the portable marker stays exactly as the user has it.
      preserve: ["electron_cache", "portable"],
      executables: LINUX_EXECUTABLES,
      log,
      onProgress
    });

    if (result.ok) {
      log("Update applied successfully.");
      await fs.remove(packagePath).then(
        () => log(`Removed downloaded package ${packagePath}`),
        (error) => log(`Could not remove ${packagePath}: ${errorMessage(error)}`)
      );
      this.writeStatus({ result: "success", fromVersion: currentVersion, targetVersion, message: `EmuSAK ${targetVersion} was installed.`, logPath });
      return result;
    }

    if (result.recoveryPath) {
      // EmuSAK keeps running, but record it so the problem is still reported after a restart.
      this.writeStatus({ result: "failed", fromVersion: currentVersion, targetVersion, message: result.error, logPath, recoveryPath: result.recoveryPath });
      return { ...result, error: `${result.error} Some files couldn't be restored; the originals were kept in ${result.recoveryPath}.` };
    }

    return result.changed
      ? { ...result, error: `${result.error} EmuSAK restored the previous version.` }
      : result;
  }

  private readStatusFile(): UpdateStatus | null {
    try {
      const status = fs.readJsonSync(path.join(this.getUpdatesRoot(), STATUS_FILE_NAME));
      return status && typeof status.result === "string" ? status : null;
    } catch {
      return null;
    }
  }

  private writeStatusFile(status: UpdateStatus) {
    try {
      fs.ensureDirSync(this.getUpdatesRoot());
      fs.writeJsonSync(path.join(this.getUpdatesRoot(), STATUS_FILE_NAME), status, { spaces: 2 });
    } catch (error) {
      console.error("Could not record the update result.", error);
    }
  }

  private writeStatus(status: UpdateStatus) {
    this.writeStatusFile({ schema: STATUS_SCHEMA, ...status, finishedAt: new Date().toISOString(), acknowledged: false });
  }
}
