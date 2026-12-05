export type MirrorFileMeta = {
  name: string;
  type: string;
  mtime: string;
  size: number;
};

export type MirrorDirMeta = Array<MirrorFileMeta>;

export type MirrorUploadResponse = {
  fileSize: number,
  fileName: string,
  fileId: string,
  contentType: string,
  deletionTime: string,
  deletionToken: string
};

export type PostShadersBody = {
  name: string,
  titleId: string,
  fileId: string,
  deletionToken: string,
  shaderCount: number,
  shaderType?: string
};

export type RyusakShaders = {
  [key: string]: number;
};

export type RyusakShaderVariant = {
  shaderCount: number,
  cacheKey: string,
  isDefault: boolean,
  path: string,
  // Servers record when each cache was last shared and the cache format it was made with.
  updatedAt?: string | null,
  cacheMetadata?: { shared?: { codeGenVersion?: number | null } | null } | null,
};

export type RyusakShaderVariants = {
  [titleId: string]: {
    [cacheKey: string]: RyusakShaderVariant
  };
};

// Game names the shader server keeps, by title ID. Its games page uses them before the eShop list.
export type RyusakGameNames = {
  [titleId: string]: string;
};

// The shader cache version of each game on this computer, by title ID, and the newest of them.
export type LocalShaderCacheKeys = {
  newest: string | null;
  byTitle: { [titleId: string]: string };
};

// An Eden pool as the Eden shader server describes it: the graphics cards that can use the same Eden shaders (one cache
// version, Vulkan driver and set of features), with a short label such as "NVIDIA · cache v19".
export type EdenShaderPoolMetadata = {
  format?: "eden",
  cacheVersion: number,
  driverId: number | null,
  vendor: string | null,
  features: number,
  featuresHex: string,
  featureNames?: string[],
  label: string,
  graphicsCount?: number,
  computeCount?: number
};

export type EdenShaderVariant = {
  shaderCount: number,
  cacheKey: string,
  isDefault: boolean,
  path: string,
  updatedAt?: string | null,
  cacheMetadata?: EdenShaderPoolMetadata | null
};

// The Eden shader server's caches: one per game and pool, by title ID and pool key.
export type EdenShaderVariants = {
  [titleId: string]: {
    [cacheKey: string]: EdenShaderVariant
  };
};

export type EdenShaderIndex = {
  available: boolean,
  variants: EdenShaderVariants,
  counts: RyusakShaders,
  threshold: number
};

// The pool Eden on this computer builds shaders for, read from the newest graphics shader of the newest Eden cache in
// a data folder. found is false when Eden hasn't written a cache there yet (or only one EmuSAK can't read).
export type EdenPcStamp = {
  found: boolean,
  poolKey?: string,
  label?: string,
  cacheVersion?: number,
  driverId?: number | null,
  driverVersion?: number | null,
  features?: number,
  // The game whose cache the stamp was read from.
  sourceTitleId?: string,
  // The cache version of the newest cache when EmuSAK can't read it, such as a newer Eden's.
  unsupportedVersion?: number | null
};

export type EdenGameCacheStatus = {
  exists: boolean,
  cacheVersion: number | null,
  records: number,
  graphics: number,
  compute: number,
  // A damaged or cut-off end: only the validRecords before errorOffset can be used.
  damaged: boolean,
  damageReason: string | null,
  errorOffset: number,
  validRecords: number,
  ownPoolKey: string | null,
  ownPoolLabel: string | null,
  // The game's shaders that count for this computer's pool, and graphics shaders of other pools.
  pcPoolCount: number,
  otherPoolGraphics: number,
  versionMismatch: boolean,
  unsupportedVersion: number | null,
  tooLarge: boolean
};

export type EdenShaderStatus = {
  titleId: string,
  game: EdenGameCacheStatus,
  pc: EdenPcStamp,
  edenRunning: boolean
};

export type EdenFailure = {
  ok: false,
  code: string,
  message: string | null,
  details?: { [key: string]: unknown }
};

export type EdenInstallResult = {
  ok: true,
  added: number,
  alreadyPresent: number,
  notFit: number,
  restamped: number,
  keptRecords: number,
  trimmedBytes: number,
  total: number,
  written: boolean
} | EdenFailure;

export type EdenShareResult = {
  ok: true,
  cacheKey: string,
  shaderCount: number,
  sharedRecords: number,
  added: number | null
} | EdenFailure;

export type EmulatorKind = "ryujinx" | "eden";

export type EmulatorConfigMeta = {
  path: string,
  name: string,
  // Configurations saved before multi-emulator support have no kind and belong to Ryujinx.
  emulator?: EmulatorKind,
  isDefault?: boolean,
  selected?: boolean
};

export type EShopTitleMeta = {
  id: string;
  name: string;
  iconUrl: string;
  normalizedName?: string;
};

export type EShopTitles = {
  [key: string]: EShopTitleMeta;
};

export enum LS_KEYS {
  CONFIG = "v2-emulators-bin",
  COVER_CACHE = "ryu-cover-cache",
  COVER_OVERRIDES = "ryu-cover-overrides",
  HIDDEN_GAMES = "ryu-hidden-games",
  TOS = "v2-tos",
  TAB = "v2-tab",
  ESHOP_UPDATE = "ryusak-eshop-update-date-2",
  LOCALE = "ryusak-locale"
}

export type RyusakEmulatorGames = string[];

export type RyusakEmulatorGame = {
  title: string,
  img: string
};

export type RyusakDownload = {
  filename: string,
  progress: number,
  downloadSpeed: number,
};

export type GithubLabel = {
  color: string;
  description: string;
  name: string;
};

export type GithubIssue = {
  items: {
    state: string;
    labels: Array<GithubLabel>;
  }[];
  mode?: "id" | "name";
};

export type GameBananaSearchGameResult = {
  id: number,
  name: string
};

export type GameBananaSearchModResult = {
  _aRecords: Array<{
    _idRow: number,
    _sName: string,
    _sProfileUrl: string,
    _bHasFiles?: boolean,
    _aPreviewMedia: {
      _aImages: Array<{
        _sBaseUrl: string,
        _sFile: string,
        _sFile220: string
      }>
    }
  }>
};

export type GameBananaMod = {
  id: number,
  name: string,
  url: string,
  cover: string,
  hasFiles: boolean,
};

export type GameBananaFile = {
  id: number,
  name: string,
  size: number,
  downloadUrl: string,
  description?: string,
};

export type Settings = {
  proxy?: string,
  steamGridDbApiKey?: string,
  gameIconSize?: string,
};
