import React, { useEffect, useRef, useState } from "react";
import { Alert, Box } from "@mui/material";
import useTranslation, { appLocale } from "../../i18n/I18nService";
import Swal from "sweetalert2";
import { ipcRenderer } from "electron";
import useStore from "../../actions/state";
import semver from "semver";
import UpdateDialog, { UpdateDialogView } from "./UpdateDialog";

type UpdateProgress = {
  stage: "checking" | "downloading" | "verified" | "handoff" | "installing" | "restarting";
  version?: string;
  received?: number;
  total?: number;
  // While EmuSAK installs a Linux package itself: unpacking (bytes), putting files in place or restoring (files).
  phase?: "unpack" | "apply" | "restore";
  done?: number;
  count?: number;
};

type UpdateResult = { ok: boolean; error?: string; logPath?: string; openedReleasePage?: boolean; cancelled?: boolean };

type UpdateStatus = {
  result: "success" | "rolled-back" | "aborted" | "failed";
  fromVersion?: string;
  targetVersion?: string;
  message?: string;
  logPath?: string;
  recoveryPath?: string;
};

type SpeedMeter = { at: number; bytes: number; speed: number };

const MB = 1024 * 1024;

// The whole update on one bar that only moves forward: each step (download, check, install, restart) owns a slice.
// On Windows the update window installs and restarts EmuSAK, with a bar of its own.
const SLICES: Record<"handOver" | "installsItself", Array<[number, number]>> = {
  handOver: [[0, 96], [96, 100], [100, 100], [100, 100]],
  installsItself: [[0, 46], [46, 50], [50, 96], [96, 100]]
};

// The download speed, smoothed over the progress messages that come every 150 ms or so.
const measureSpeed = (meter: SpeedMeter | null, received: number, now: number): SpeedMeter => {
  if (!meter || received < meter.bytes) {
    return { at: now, bytes: received, speed: 0 };
  }

  const seconds = (now - meter.at) / 1000;
  if (seconds < 0.4) {
    return meter;
  }

  const speed = (received - meter.bytes) / seconds;
  return { at: now, bytes: received, speed: meter.speed ? meter.speed * 0.7 + speed * 0.3 : speed };
};

// The update window formats its texts the .NET way: {0}, {1} instead of the app's named placeholders, other braces
// doubled.
const toDotNetFormat = (text: string, names: string[]) => names.reduce(
  (result, name, index) => result.split(`{{${name}}}`).join(`{${index}}`),
  text.replace(/{/g, "{{").replace(/}/g, "}}")
);

const UpdateComponent = ({ state }: { state: "downloading" | "downloaded" }) => {
  const [latestVersion, currentVersion] = useStore(state => [state.latestVersion, state.currentVersion]);
  const [manualUpdateOnly, setManualUpdateOnly] = useState(false);
  const [manualUpdatePromptShown, setManualUpdatePromptShown] = useState(false);
  const [forceManualUpdatePrompt, setForceManualUpdatePrompt] = useState(false);
  const [lastUpdateReported, setLastUpdateReported] = useState(false);
  // The version an in-app update just installed, if EmuSAK opened right after one.
  const [justUpdatedTo, setJustUpdatedTo] = useState<string>(null);
  const [dialog, setDialog] = useState<UpdateDialogView>(null);
  const speedMeter = useRef<SpeedMeter>(null);
  const { t } = useTranslation();
  const hasManualUpdate = manualUpdateOnly
    && currentVersion
    && latestVersion
    && (forceManualUpdatePrompt || semver.lt(currentVersion, latestVersion));
  const installsUpdatesItself = process.platform === "win32" || (process.platform === "linux" && process.arch === "x64");
  const slices = process.platform === "win32" ? SLICES.handOver : SLICES.installsItself;
  const steps = [t("updateStepDownload"), t("updateStepCheck"), t("updateStepInstall"), t("updateStepRestart")];

  const formatNumber = (value: number, digits = 0) => value.toLocaleString(appLocale(), { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const megabytes = (done = 0, total = 0) => t("updateMegabytes")
    .replace("{done}", formatNumber(done / MB, 1))
    .replace("{total}", formatNumber(total / MB, 1));
  const timeLeft = (seconds: number) => {
    if (seconds < 1) {
      return t("updateTimeLeftUnderSecond");
    }
    if (seconds < 1.5) {
      return t("updateTimeLeftOneSecond");
    }
    if (seconds < 60) {
      return t("updateTimeLeftSeconds").replace("{count}", formatNumber(Math.round(seconds)));
    }
    return t("updateTimeLeftMinutes").replace("{count}", formatNumber(Math.ceil(seconds / 60)));
  };
  const share = (step: number, fraction: number) => {
    const [from, to] = slices[step];
    return from + (to - from) * Math.max(0, Math.min(1, fraction));
  };
  const toast = (title: string, icon: "success" | "info") => Swal.fire({
    toast: true,
    position: "bottom-end",
    icon,
    title,
    showConfirmButton: false,
    timer: 6000,
    timerProgressBar: true,
    // Above the update dialog and its backdrop (MUI dialogs sit at z-index 1300).
    didOpen: () => {
      const container = Swal.getContainer();
      if (container) container.style.zIndex = "1400";
    }
  });

  // The question that offers the update.
  const promptView = (): UpdateDialogView => ({
    mode: "prompt",
    fromVersion: currentVersion,
    toVersion: latestVersion,
    subtitle: t("updateDialogReady"),
    title: t("updateDialogAvailable").replace("{version}", latestVersion),
    text: installsUpdatesItself ? t("updateDialogExplain") : t("updateDialogExplainDownload").replace("{version}", latestVersion),
    primaryLabel: installsUpdatesItself ? t("updateNow") : t("updateDownload")
  });

  // What the dialog shows for each progress message of the update.
  const describeProgress = (progress: UpdateProgress, previous: UpdateDialogView): UpdateDialogView => {
    const version = progress.version || previous.toVersion;
    const view: UpdateDialogView = {
      ...previous,
      mode: "working",
      toVersion: version,
      subtitle: t("updateDialogUpdatingTo").replace("{version}", version),
      tone: "normal",
      detailRight: "",
      cancellable: false
    };

    switch (progress.stage) {
      case "checking":
        return { ...view, step: 0, barTitle: t("updateInProgressTitle"), percent: null, detailLeft: t("updatePreparing"), cancellable: true };
      case "downloading": {
        const received = progress.received || 0;
        const total = progress.total || 0;
        const meter = measureSpeed(speedMeter.current, received, Date.now());
        speedMeter.current = meter;
        const speed = meter.speed > 0
          ? `${t("updateSpeed").replace("{speed}", formatNumber(meter.speed / MB, 1))} \u00b7 ${timeLeft((total - received) / meter.speed)}`
          : "";
        return {
          ...view,
          step: 0,
          barTitle: t("updateDownloadingTitle").replace("{version}", version),
          percent: share(0, total ? received / total : 0),
          detailLeft: megabytes(received, total),
          detailRight: speed,
          note: t("updateNothingChangesYet"),
          cancellable: true
        };
      }
      case "verified":
        return { ...view, step: 1, barTitle: t("updateCheckingTitle"), percent: share(1, 1), detailLeft: t("updateVerified"), note: "" };
      case "handoff":
        return { ...view, step: 2, barTitle: t("updateHandoffTitle"), percent: share(2, 1), detailLeft: "", note: t("updateHandoff") };
      case "installing": {
        const done = progress.done || 0;
        const count = progress.count || 0;
        if (progress.phase === "restore") {
          return {
            ...view,
            step: 2,
            tone: "error",
            barTitle: t("updateRestoringTitle"),
            percent: count ? done / count * 100 : 0,
            detailLeft: t("updateRestoringFiles").replace("{done}", formatNumber(done)).replace("{total}", formatNumber(count)),
            note: ""
          };
        }

        // Unpacking takes most of the time; putting each file in place is a quick rename.
        const fraction = !count ? 0 : progress.phase === "apply" ? 0.85 + 0.15 * done / count : 0.85 * done / count;
        const detail = progress.phase === "apply"
          ? t("updatePlacingFiles").replace("{done}", formatNumber(done)).replace("{total}", formatNumber(count))
          : progress.phase === "unpack"
            ? t("updateUnpacking").replace("{done}", formatNumber(done / MB, 1)).replace("{total}", formatNumber(count / MB, 1))
            : "";
        return { ...view, step: 2, barTitle: t("updateInstalling"), percent: share(2, fraction), detailLeft: detail, note: t("updateKeepOpen") };
      }
      case "restarting":
        return { ...view, step: 3, barTitle: t("updateRestartingTitle"), percent: share(3, 1), detailLeft: "", note: "" };
      default:
        return view;
    }
  };

  // The Windows update window's texts in the player's language; the window has English ones built in.
  const helperText = () => ({
    windowTitle: t("updateWindowTitle"),
    subtitle: toDotNetFormat(t("updateDialogUpdatingTo"), ["version"]),
    failedSubtitle: t("updateWindowFailedSubtitle"),
    waiting: t("updateWindowWaiting"),
    closed: t("updateWindowClosed"),
    checking: t("updateWindowChecking"),
    checked: t("updateWindowChecked"),
    checkedDetail: toDotNetFormat(t("updateWindowCheckedDetail"), ["size"]),
    backingUp: t("updateWindowBackingUp"),
    backedUp: t("updateWindowBackedUp"),
    backedUpDetail: toDotNetFormat(t("updateWindowBackedUpDetail"), ["size"]),
    installing: toDotNetFormat(t("updateWindowInstalling"), ["version"]),
    installed: toDotNetFormat(t("updateWindowInstalled"), ["version"]),
    installingFiles: t("updateWindowInstallingFiles"),
    startingInstaller: t("updateWindowStartingInstaller"),
    opening: t("updateWindowOpening"),
    opened: t("updateWindowOpened"),
    megabytes: toDotNetFormat(t("updateMegabytes"), ["done", "total"]),
    note: t("updateWindowNote"),
    finished: toDotNetFormat(t("updateWindowFinished"), ["version"]),
    restoring: t("updateRestoringTitle"),
    cancelledHeading: t("updateWindowCancelledHeading"),
    failedHeading: t("updateWindowFailedHeading"),
    recovery: t("updateWindowRecovery"),
    openLog: t("updateOpenLog"),
    openBackup: t("updateWindowOpenBackup"),
    close: t("updateClose")
  });

  // The update helper (or the Linux installer) records how the last update went before EmuSAK reopens.
  const reportLastUpdate = (status: UpdateStatus) => {
    const fill = (key: "updateSucceeded" | "updateRolledBack" | "updateAborted" | "updateRecoveryNeeded") => t(key)
      .replace("{version}", status.targetVersion || "")
      .replace("{path}", status.recoveryPath || "");

    if (status.result === "success") {
      toast(fill("updateSucceeded"), "success");
      return;
    }

    const failed = (title: string, text: string): UpdateDialogView => ({
      mode: "failed",
      fromVersion: status.fromVersion,
      toVersion: status.targetVersion,
      subtitle: t("updateWindowFailedSubtitle"),
      title,
      text,
      details: status.message,
      logPath: status.logPath
    });
    if (status.result === "rolled-back") {
      setDialog(failed(t("updateFailed"), fill("updateRolledBack")));
    } else if (status.result === "aborted") {
      setDialog(failed(t("updateWindowCancelledHeading"), fill("updateAborted")));
    } else {
      setDialog(failed(t("updateFailed"), fill("updateRecoveryNeeded")));
    }
  };

  useEffect(() => {
    const handleManualUpdateOnly = () => setManualUpdateOnly(true);
    const handleForceManualUpdatePrompt = () => setForceManualUpdatePrompt(true);

    ipcRenderer.on("manual-update-only", handleManualUpdateOnly);
    ipcRenderer.on("force-manual-update-prompt", handleForceManualUpdatePrompt);
    ipcRenderer.invoke("is-manual-update-only").then(setManualUpdateOnly);

    return () => {
      ipcRenderer.removeListener("manual-update-only", handleManualUpdateOnly);
      ipcRenderer.removeListener("force-manual-update-prompt", handleForceManualUpdatePrompt);
    };
  }, []);

  useEffect(() => {
    (async () => {
      const status: UpdateStatus = await ipcRenderer.invoke("get-last-update-status").catch((): null => null);
      if (status) {
        await ipcRenderer.invoke("acknowledge-update-status").catch((): null => null);
        if (status.result === "success" && semver.valid(status.targetVersion)) {
          setJustUpdatedTo(status.targetVersion);
        }
        reportLastUpdate(status);
      }
      setLastUpdateReported(true);
    })();
  }, []);

  useEffect(() => {
    if (state === "downloaded") {
      Swal.fire({
        icon: "success",
        text: t("update_restart"),
        showCancelButton: true
      }).then(({ value }) => value && ipcRenderer.send("reboot-after-download"));
    }
  }, [state]);

  const installUpdate = async (note = "") => {
    if (!installsUpdatesItself) {
      // No update package for this platform: EmuSAK opens the release page to download it from.
      setDialog(null);
      await ipcRenderer.invoke("install-manual-update").catch((): null => null);
      return;
    }

    speedMeter.current = null;
    setDialog({
      mode: "working",
      fromVersion: currentVersion,
      toVersion: latestVersion,
      subtitle: t("updateDialogUpdatingTo").replace("{version}", latestVersion),
      steps,
      step: 0,
      barTitle: t("updateInProgressTitle"),
      percent: null,
      detailLeft: t("updatePreparing"),
      note,
      cancellable: true
    });

    const handleProgress = (_: unknown, progress: UpdateProgress) => {
      setDialog((previous) => (previous?.mode === "working" ? describeProgress(progress, previous) : previous));
    };

    ipcRenderer.on("update-progress", handleProgress);
    let result: UpdateResult;
    try {
      result = await ipcRenderer.invoke("install-manual-update", { helperText: helperText() });
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      ipcRenderer.removeListener("update-progress", handleProgress);
    }

    if (result?.cancelled) {
      // Back to the question, so the player can try again now or later.
      setDialog(promptView());
      toast(t("updateCancelled"), "info");
    } else if (!result?.ok) {
      setDialog({
        mode: "failed",
        fromVersion: currentVersion,
        toVersion: latestVersion,
        subtitle: t("updateWindowFailedSubtitle"),
        title: t("updateFailed"),
        text: result?.error || t("FETCH_FAILED"),
        logPath: result?.logPath
      });
    } else if (result.openedReleasePage) {
      setDialog(null);
    }
  };

  const cancelUpdate = async () => {
    const accepted = await ipcRenderer.invoke("cancel-manual-update").catch((): boolean => false);
    if (!accepted) {
      // Too late: the download is checked and the install is starting.
      setDialog((previous) => (previous?.mode === "working" ? { ...previous, cancellable: false } : previous));
    }
  };

  // Waits while a dialog is open, e.g. the report of an update that didn't finish.
  const dialogOpen = !!dialog;
  useEffect(() => {
    if (!hasManualUpdate || manualUpdatePromptShown || !lastUpdateReported || dialogOpen) {
      return;
    }

    setManualUpdatePromptShown(true);

    // Right after an update, a newer release still waiting is installed straight away: the player already asked
    // for the newest version. That is also how a version that can't install the newest release directly gets there,
    // through one it can install.
    if (installsUpdatesItself && justUpdatedTo && semver.eq(justUpdatedTo, currentVersion) && semver.lt(currentVersion, latestVersion)) {
      installUpdate(t("updateContinuing").replace("{version}", currentVersion).replace("{latestVersion}", latestVersion));
      return;
    }

    setDialog(promptView());
  }, [hasManualUpdate, currentVersion, latestVersion, manualUpdatePromptShown, lastUpdateReported, justUpdatedTo, dialogOpen]);

  const updateDialog = dialog && <UpdateDialog
    view={dialog}
    labels={{ later: t("updateLater"), whatsNew: t("updateWhatsNew"), cancel: t("updateCancel"), openLog: t("updateOpenLog"), close: t("updateClose") }}
    onUpdate={() => installUpdate()}
    onLater={() => setDialog(null)}
    onWhatsNew={() => ipcRenderer.invoke("open-release-notes").catch((): null => null)}
    onCancel={cancelUpdate}
    onOpenLog={() => dialog.logPath && ipcRenderer.invoke("open-update-log", dialog.logPath)}
    onClose={() => setDialog(null)}
  />;

  if ((process.platform !== "win32" || manualUpdateOnly) && hasManualUpdate) {
    return <>
      {updateDialog}
      <Box p={2} pb={0}>
        <Alert severity="info">
          You have version v{currentVersion}, please consider updating to the latest version from <a href="https://github.com/Casual-Gamer8001/EmuSAK/releases" target="_blank">GitHub</a> (v{ latestVersion })
        </Alert>
      </Box>
    </>;
  }

  if (!state) {
    return updateDialog || null;
  }

  return (
    <>
      {updateDialog}
      <Box p={2} pb={0}>
        <Alert severity="info">{ t(state === "downloading" ? "update_downloading" : "update_downloaded") }</Alert>
      </Box>
    </>
  );
};

export default UpdateComponent;
