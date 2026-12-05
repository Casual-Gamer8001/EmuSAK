import { ipcRenderer } from "electron";
import Swal, { SweetAlertOptions } from "sweetalert2";
import { SetState } from "zustand/vanilla";
import useStore from "./state";
import useTranslation from "../i18n/I18nService";
import dance from "../resources/dance.gif";
import { fillPlaceholders, invokeIpc } from "../utils";
import { EdenFailure, EdenInstallResult, EdenShaderIndex, EdenShareResult } from "../../types";

export type EdenShaderIndexState = EdenShaderIndex & { loaded: boolean };

export interface IEdenShaders {
  edenShaderIndex: EdenShaderIndexState,
  refreshEdenShaderIndexAction: () => Promise<void>,
  downloadEdenShadersAction: (titleId: string, dataPath: string) => Promise<void>,
  shareEdenShadersAction: (titleId: string, dataPath: string, poolKey: string, localCount: number) => Promise<void>,
}

const { t } = useTranslation();

const EMPTY_INDEX: EdenShaderIndexState = { loaded: false, available: false, variants: {}, counts: {}, threshold: -1 };

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

const detail = (failure: EdenFailure, key: string) => {
  const value = failure.details?.[key];
  return value === undefined || value === null ? "?" : String(value);
};

const unexpectedFailure = (error: unknown): EdenFailure => ({
  ok: false,
  code: "EDEN_FAILED",
  message: error instanceof Error ? error.message : String(error)
});

// What to tell the player when an Eden download or share fails. Messages that come from files or the server are shown
// as text, never as HTML.
const failureAlert = (failure: EdenFailure): SweetAlertOptions | null => {
  const message = failure.message || failure.code;

  switch (failure.code) {
    case "CANCELLED":
      return null;
    case "EDEN_RUNNING":
      return { icon: "warning", text: t("edenRunning") };
    case "NO_EDEN_CACHE":
      return { icon: "info", text: t("edenNoCacheYet") };
    case "EDEN_NO_SHARED_SHADERS":
      return { icon: "info", text: t("edenNoSharedShaders") };
    case "EDEN_CACHE_VERSION_UNSUPPORTED":
      return { icon: "warning", text: fillPlaceholders(t("edenVersionUnsupported"), { version: detail(failure, "cacheVersion") }) };
    case "EDEN_CACHE_VERSION_MISMATCH":
      return {
        icon: "warning",
        text: fillPlaceholders(t("edenGameVersionMismatch"), { gameVersion: detail(failure, "gameVersion"), pcVersion: detail(failure, "pcVersion") })
      };
    case "EDEN_DOWNLOAD_INVALID":
      return { icon: "error", text: t("edenDownloadInvalid") };
    case "EDEN_CACHE_CHANGED":
      return { icon: "warning", text: t("edenCacheChanged") };
    case "EDEN_WRITE_FAILED":
      return { icon: "error", text: fillPlaceholders(t("edenWriteFailed"), { message }) };
    case "EDEN_CACHE_TOO_LARGE":
      // The server answers with this code when its cache for the game is full.
      return { icon: "error", text: failure.details?.error ? t("edenServerCacheFull") : t("edenCacheTooLarge") };
    case "FETCH_FAILED":
      return { icon: "error", text: t("FETCH_FAILED") };
    case "EDEN_NO_GAME_CACHE":
      return { icon: "info", text: t("edenNoGameCache") };
    case "EDEN_CACHE_NO_GRAPHICS":
      return { icon: "info", text: t("edenNoGraphicsShaders") };
    case "EDEN_SHARE_POOL_CHANGED":
      return { icon: "warning", text: fillPlaceholders(t("edenSharePoolChanged"), { label: detail(failure, "label") }) };
    case "EDEN_SHARE_DUPLICATE":
      return { icon: "info", text: t("edenShareDuplicate") };
    case "EDEN_SHARE_REFUSED":
      return { icon: "error", text: fillPlaceholders(t("edenShareRefused"), { message }) };
    case "SHADER_UPLOAD_FAIL":
      return { icon: "error", text: fillPlaceholders(t("SHADER_UPLOAD_FAIL"), { status: message }) };
    case "SHADER_POST_FAIL":
      return { icon: "error", html: fillPlaceholders(t("SHADER_POST_FAIL"), { details: escapeHtml(message) }) };
    case "INVALID_EDEN_CACHE":
    case "EDEN_CACHE_DAMAGED":
      return { icon: "error", text: fillPlaceholders(t("edenCacheUnreadable"), { message }) };
    default:
      return { icon: "error", text: fillPlaceholders(t("edenFailed"), { message }) };
  }
};

const showFailure = async (failure: EdenFailure) => {
  const alert = failureAlert(failure);
  if (alert) {
    await Swal.fire(alert);
  }
};

const clearPreviousShareKeys = (prefix: string) => {
  Object.keys(localStorage)
    .filter(key => key.startsWith(prefix))
    .forEach(key => localStorage.removeItem(key));
};

const createEdenShadersSlice = (set: SetState<IEdenShaders>): IEdenShaders => ({
  edenShaderIndex: EMPTY_INDEX,
  refreshEdenShaderIndexAction: async () => {
    try {
      const index = await invokeIpc("load-eden-shader-index");
      set({ edenShaderIndex: { ...index, loaded: true } });
    } catch {
      set({ edenShaderIndex: { ...EMPTY_INDEX, loaded: true } });
    }
  },
  downloadEdenShadersAction: async (titleId, dataPath) => {
    const id = titleId.toUpperCase();
    // Also the name of the download for the main process, so the download manager can cancel it.
    const downloadKey = `Eden ${id}`;
    useStore.getState().upsertFileAction({ filename: downloadKey, downloadSpeed: Infinity, progress: 0 });

    const onProgress = (_: unknown, eventKey: string, percentage: number, downloadSpeed: number) => {
      useStore.getState().updateFileProgress(downloadKey, eventKey, percentage, downloadSpeed);
    };

    ipcRenderer.on("download-progress", onProgress);
    let result: EdenInstallResult;
    try {
      result = await invokeIpc("install-eden-shaders", id, dataPath, downloadKey);
    } catch (error) {
      result = unexpectedFailure(error);
    } finally {
      ipcRenderer.removeListener("download-progress", onProgress);
      useStore.getState().removeFileAction(downloadKey);
    }

    if (result.ok === false) {
      return showFailure(result);
    }

    const lines = [
      result.added > 0
        ? fillPlaceholders(t("edenShadersInstalled"), { added: `${result.added}`, total: `${result.total}` })
        : fillPlaceholders(t("edenShadersAlreadyInstalled"), { count: `${result.alreadyPresent}` })
    ];
    if (result.trimmedBytes > 0) {
      lines.push(t("edenShadersTrimmed"));
    }

    await Swal.fire({
      ...(result.added > 0 ? { imageUrl: dance } : { icon: "info" as const }),
      text: lines.join(" ")
    });
  },
  shareEdenShadersAction: async (titleId, dataPath, poolKey, localCount) => {
    const id = titleId.toUpperCase();
    const keyPrefix = `eden-share-${id}-${poolKey}-`;
    const key = `${keyPrefix}${localCount}`;

    if (localStorage.getItem(key)) {
      await Swal.fire({ icon: "info", text: t("edenShareAlreadyShared") });
      return;
    }

    const progressLabel = t("shadersSharing");
    useStore.getState().upsertFileAction({ filename: progressLabel, downloadSpeed: Infinity, progress: Infinity });

    let result: EdenShareResult;
    try {
      result = await invokeIpc("share-eden-shaders", id, dataPath, poolKey);
    } catch (error) {
      result = unexpectedFailure(error);
    } finally {
      useStore.getState().removeFileAction(progressLabel);
    }

    if (result.ok === false) {
      if (result.code === "EDEN_SHARE_DUPLICATE") {
        localStorage.setItem(key, "true");
      }
      return showFailure(result);
    }

    clearPreviousShareKeys(keyPrefix);
    localStorage.setItem(key, "true");
    await useStore.getState().refreshEdenShaderIndexAction();

    await Swal.fire({
      imageUrl: dance,
      text: result.added === null || result.shaderCount === null
        ? t("shadersShared")
        : fillPlaceholders(t("edenShadersShared"), { added: `${result.added}`, total: `${result.shaderCount}` })
    });
  }
});

export default createEdenShadersSlice;
