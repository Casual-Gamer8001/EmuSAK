import React, { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  FormControl,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  SelectChangeEvent,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import DownloadIcon from "@mui/icons-material/Download";
import RefreshIcon from "@mui/icons-material/Refresh";
import { useNavigate } from "react-router-dom";
import useStore from "../../actions/state";
import useTranslation, { appLocale } from "../../i18n/I18nService";
import { fillPlaceholders, invokeIpc } from "../../utils";
import { EmulatorConfigMeta, EShopTitleMeta, LocalShaderCacheKeys, LS_KEYS, RyusakGameNames, RyusakShaderVariant, RyusakShaderVariants } from "../../../types";
import { EMULATOR_LABELS, kindOf, supportsShaderSharing } from "../../../emulators";

const coverRepositoryUrl = "https://ryusak-shader-backend.azurewebsites.net/covers";
const titleIdPattern = /^[0-9A-F]{16}$/;
const noLocalCacheKeys: LocalShaderCacheKeys = { newest: null, byTitle: {} };

// "guest-65537_shared-65538_codegen-7354" is shown as 7354, the part that changes between Ryubing versions.
const versionOfCacheKey = (cacheKey: string) => /codegen-(\d+)$/.exec(cacheKey)?.[1] ?? cacheKey;

type SortOrder = "name" | "shaders" | "recent";

type ListedCache = {
  key: string;
  count: number;
  // null when the cache was shared before RyuSAK recorded cache versions.
  version: string | null;
  isDefault: boolean;
};

type ListedGame = {
  id: string;
  name: string;
  known: boolean;
  caches: ListedCache[];
  maxCount: number;
  updatedAt: string | null;
  searchText: string;
};

const getJsonLocalStorage = <T,>(key: LS_KEYS, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
};

// Same clean-up as the shader server's games page: no trademark signs, curly quotes or "Nintendo Switch 2 Edition" suffixes.
const cleanTitleName = (value: string) => {
  const base = String(value || "")
    .replace(/[\u2122\u00AE\u00A9]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, "\"")
    .replace(/\s*[:\u2013\u2014-]?\s*Nintendo Switch\s*2 Edition.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  return base
    .replace(/ [\u2013\u2014-] /g, (_: string, offset: number) => (base.slice(0, offset).includes(":") ? " " : ": "))
    .replace(/\s+/g, " ")
    .trim();
};

// Lets "pokemon" find "Pokémon" and ignores punctuation.
const foldForSearch = (value: string) => String(value || "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/['\u2019]/g, "")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const toIsoDate = (value?: string | null) => {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

const cacheVersion = (variant: RyusakShaderVariant) => {
  const codeGenVersion = variant.cacheMetadata?.shared?.codeGenVersion;
  return codeGenVersion === undefined || codeGenVersion === null ? null : String(codeGenVersion);
};

const nameCollator = new Intl.Collator("en", { sensitivity: "base" });

// One row per game on the shader server, biggest cache first in each row.
const buildGames = (variants: RyusakShaderVariants, metas: Record<string, EShopTitleMeta>, serverNames: RyusakGameNames): ListedGame[] =>
  Object.entries(variants || {}).flatMap(([key, caches]) => {
    const id = key.toUpperCase();
    const listed = Object.values(caches || {})
      .filter(variant => Number.isInteger(variant?.shaderCount) && variant.shaderCount >= 0)
      .map(variant => ({
        key: variant.cacheKey,
        count: variant.shaderCount,
        version: cacheVersion(variant),
        isDefault: variant.isDefault === true,
        updatedAt: toIsoDate(variant.updatedAt)
      }))
      .sort((left, right) => right.count - left.count || Number(right.isDefault) - Number(left.isDefault));

    if (!titleIdPattern.test(id) || listed.length === 0) {
      return [];
    }

    // The server's own names come first, as on its games page; the eShop list (or the user's own title) covers the rest.
    const metaName = metas[id]?.name;
    const eShopName = metaName && metaName.toUpperCase() !== id ? metaName : "";
    const serverName = typeof serverNames?.[id] === "string" ? serverNames[id].trim() : "";
    const name = cleanTitleName(serverName || eShopName);

    return [{
      id,
      name,
      known: name.length > 0,
      caches: listed.map(({ key: cacheKey, count, version, isDefault }) => ({ key: cacheKey, count, version, isDefault })),
      maxCount: listed.reduce((max, cache) => Math.max(max, cache.count), 0),
      updatedAt: listed.map(cache => cache.updatedAt).filter(Boolean).sort().pop() || null,
      searchText: `${foldForSearch(name)} ${id.toLowerCase()}`
    }];
  });

const byName = (left: ListedGame, right: ListedGame) => {
  if (left.known !== right.known) {
    return left.known ? -1 : 1;
  }

  return (left.known ? nameCollator.compare(left.name, right.name) : 0) || left.id.localeCompare(right.id);
};

const sorters: Record<SortOrder, (left: ListedGame, right: ListedGame) => number> = {
  name: byName,
  shaders: (left, right) => right.maxCount - left.maxCount || byName(left, right),
  recent: (left, right) => (right.updatedAt || "").localeCompare(left.updatedAt || "") || byName(left, right)
};

const dateFormat: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };
const formatDate = (iso: string | null) => {
  if (!iso) return "";
  const date = new Date(iso);
  try {
    return date.toLocaleDateString(appLocale(), dateFormat);
  } catch {
    return date.toLocaleDateString("en", dateFormat);
  }
};

const formatNumber = (value: number) => {
  try {
    return value.toLocaleString(appLocale());
  } catch {
    return value.toLocaleString("en");
  }
};

const ShaderListComponent = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [ryujinxShaderVariants, refreshShaderIndexAction, selectedConfig] = useStore(state => [
    state.ryujinxShaderVariants as RyusakShaderVariants,
    state.refreshShaderIndexAction as () => Promise<void>,
    state.selectedConfig as EmulatorConfigMeta
  ]);
  const [metas, setMetas] = useState<Record<string, EShopTitleMeta>>({});
  const [serverNames, setServerNames] = useState<RyusakGameNames>({});
  const [libraryIds, setLibraryIds] = useState<Set<string>>(new Set());
  const [localCacheKeys, setLocalCacheKeys] = useState<LocalShaderCacheKeys>(noLocalCacheKeys);
  const [libraryScan, setLibraryScan] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("name");

  const titleIds = useMemo(
    () => Object.keys(ryujinxShaderVariants || {}).map(id => id.toUpperCase()).filter(id => titleIdPattern.test(id)),
    [ryujinxShaderVariants]
  );

  const loadNames = async (ids: string[]) => {
    const [names, resolved] = await Promise.all([
      invokeIpc("load-game-names").catch((): RyusakGameNames => ({})),
      Promise.all(ids.map(id => invokeIpc("build-metadata-from-titleId", id).catch((): EShopTitleMeta => null)))
    ]);

    const nextMetas: Record<string, EShopTitleMeta> = {};
    resolved.forEach((meta, index) => {
      if (meta) nextMetas[ids[index]] = meta;
    });

    setServerNames(names || {});
    setMetas(nextMetas);
  };

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    loadNames(titleIds).finally(() => !cancelled && setIsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [titleIds]);

  // Games in the selected configuration open their own page, where the shaders can be downloaded.
  // Their shader caches also tell which cache version the user's Ryubing writes, which decides the cache they get.
  useEffect(() => {
    if (!selectedConfig) {
      return;
    }

    const emulator = kindOf(selectedConfig);
    const scanLibrary = async () => {
      try {
        const ids = await invokeIpc("scan-games", selectedConfig.path, emulator);
        setLibraryIds(new Set((ids || []).map(id => id.toUpperCase())));
      } catch {
        setLibraryIds(new Set());
      }
    };
    const readLocalCacheKeys = async () => {
      try {
        setLocalCacheKeys(supportsShaderSharing(emulator)
          ? await invokeIpc("get-shader-cache-keys", selectedConfig.path, emulator)
          : noLocalCacheKeys);
      } catch {
        setLocalCacheKeys(noLocalCacheKeys);
      }
    };
    scanLibrary();
    readLocalCacheKeys();
  }, [selectedConfig, libraryScan]);

  const refresh = async () => {
    setIsLoading(true);
    setLibraryScan(scan => scan + 1);
    try {
      await refreshShaderIndexAction();
    } finally {
      setIsLoading(false);
    }
  };

  const games = useMemo(() => buildGames(ryujinxShaderVariants, metas, serverNames), [ryujinxShaderVariants, metas, serverNames]);
  const totals = useMemo(() => ({
    games: games.length,
    caches: games.reduce((sum, game) => sum + game.caches.length, 0),
    lastShare: games.map(game => game.updatedAt).filter(Boolean).sort().pop() || null
  }), [games]);

  const query = foldForSearch(searchTerm);
  const rawQuery = searchTerm.trim().toLowerCase();
  const visibleGames = games
    .filter(game => !query || game.searchText.includes(query) || (rawQuery.length > 0 && game.id.toLowerCase().includes(rawQuery)))
    .sort(sorters[sortOrder]);

  const coverOverrides = getJsonLocalStorage<{ [key: string]: string }>(LS_KEYS.COVER_OVERRIDES, {});
  const coverCache = getJsonLocalStorage<{ [key: string]: string }>(LS_KEYS.COVER_CACHE, {});
  const coverUrl = (game: ListedGame) => {
    const iconUrl = metas[game.id]?.iconUrl;
    const usableIcon = iconUrl && !iconUrl.includes("image-not-found") ? iconUrl : null;
    return coverOverrides[game.id]
      || coverCache[game.id]
      || usableIcon
      || `${coverRepositoryUrl}/${game.id}.svg?name=${encodeURIComponent(game.known ? game.name : game.id)}`;
  };

  const openGame = (game: ListedGame) => {
    if (selectedConfig && libraryIds.has(game.id)) {
      navigate("/detail", { state: { titleId: game.id, dataPath: selectedConfig.path, emulator: kindOf(selectedConfig) } });
    }
  };

  // The same choice the game's page makes: the version of the game's own cache on this computer, otherwise the version
  // the user's Ryubing writes now.
  const yourCacheKey = (game: ListedGame) => localCacheKeys.byTitle[game.id] || localCacheKeys.newest;
  // The shared caches are Ryubing caches. Other emulators, such as Eden, build their own, so RyuSAK downloads none of
  // these for them and the list marks nothing.
  const emulator = selectedConfig ? kindOf(selectedConfig) : "ryujinx";
  const getsSharedShaders = supportsShaderSharing(emulator);
  // The cache the game's Download button gets: the one for that version, or the game's main cache when there's none.
  // None when the game has neither, which is when the button is turned off.
  const cacheYouGet = (game: ListedGame) => {
    if (!getsSharedShaders) return null;
    const key = yourCacheKey(game);
    return (key ? game.caches.find(cache => cache.key === key) : undefined) || game.caches.find(cache => cache.isDefault) || null;
  };
  const yourVersion = localCacheKeys.newest ? versionOfCacheKey(localCacheKeys.newest) : null;

  const hasList = titleIds.length > 0;

  return (
    <Box p={3}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
        <Box sx={{ flex: 1, display: "flex", justifyContent: "flex-start" }}>
          <Button onClick={() => navigate("/")} size="small" variant="outlined"><ArrowBackIcon /></Button>
        </Box>
        <Typography component="h3" noWrap sx={{ flex: "0 1 auto", m: 0, textAlign: "center", fontSize: "1.17em", fontWeight: 700 }}>
          {t("shaderList")}
        </Typography>
        <Box sx={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>
          <Button onClick={refresh} startIcon={<RefreshIcon />} variant="outlined" disabled={isLoading}>{t("refresh")}</Button>
        </Box>
      </Box>

      <Stack spacing={2} mt={2}>
        {
          hasList && (
            <Typography variant="body2" color="text.secondary">
              <b>{fillPlaceholders(t("shaderListSummary"), { games: formatNumber(totals.games), caches: formatNumber(totals.caches) })}</b>
              {totals.lastShare && <> &middot; {fillPlaceholders(t("shaderListLastShare"), { date: formatDate(totals.lastShare) })}</>}
              <br />
              {
                getsSharedShaders && (<>
                  {
                    yourVersion
                      ? <Typography component="span" variant="body2" color="primary" sx={{ fontWeight: 700 }}>{fillPlaceholders(t("shaderListYourVersion"), { version: yourVersion })}</Typography>
                      : <i>{t("shaderListYourVersionUnknown")}</i>
                  }
                  <br />
                </>)
              }
              {getsSharedShaders ? t("shaderListIntro") : fillPlaceholders(t("shaderListIntroOtherEmulator"), { emulator: EMULATOR_LABELS[emulator] })}
            </Typography>
          )
        }

        {
          !hasList && !isLoading && (
            <Alert severity="warning">{t("shaderListUnavailable")}</Alert>
          )
        }

        {
          hasList && (
            <Box sx={{ display: "flex", gap: 2, alignItems: "flex-end" }}>
              <TextField
                type="search"
                variant="standard"
                label={t("shaderListSearch")}
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                sx={{ flex: 1 }}
              />
              <FormControl variant="standard" sx={{ minWidth: 200 }}>
                <InputLabel id="shader-list-sort-label">{t("shaderListSort")}</InputLabel>
                <Select
                  labelId="shader-list-sort-label"
                  value={sortOrder}
                  onChange={(e: SelectChangeEvent) => setSortOrder(e.target.value as SortOrder)}
                >
                  <MenuItem value="name">{t("shaderListSortName")}</MenuItem>
                  <MenuItem value="shaders">{t("shaderListSortShaders")}</MenuItem>
                  <MenuItem value="recent">{t("shaderListSortRecent")}</MenuItem>
                </Select>
              </FormControl>
            </Box>
          )
        }

        {
          isLoading && (
            <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}><CircularProgress /></Box>
          )
        }

        {
          !isLoading && hasList && (
            visibleGames.length === 0
              ? <Typography align="center" color="text.secondary" py={4}>{t("shaderListNoMatch")}</Typography>
              : (
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>{t("shaderListGame")}</TableCell>
                        <TableCell>{t("shaderListCaches")}</TableCell>
                        <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>{t("shaderListShared")}</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {
                        visibleGames.map(game => {
                          const inLibrary = Boolean(selectedConfig) && libraryIds.has(game.id);
                          const youGet = cacheYouGet(game);
                          return (
                            <TableRow
                              key={game.id}
                              hover={inLibrary}
                              tabIndex={inLibrary ? 0 : -1}
                              onClick={() => openGame(game)}
                              onKeyDown={e => e.key === "Enter" && openGame(game)}
                              sx={{ cursor: inLibrary ? "pointer" : "default" }}
                            >
                              <TableCell>
                                <Tooltip title={inLibrary ? t("shaderListOpenGame") : ""} placement="top-start">
                                  <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, minWidth: 0 }}>
                                    <Box
                                      sx={{
                                        width: 48,
                                        height: 48,
                                        flex: "0 0 48px",
                                        borderRadius: 1,
                                        backgroundColor: "#444",
                                        backgroundSize: "cover",
                                        backgroundImage: `url(${coverUrl(game)})`
                                      }}
                                    />
                                    <Box sx={{ minWidth: 0 }}>
                                      <Typography
                                        variant="body2"
                                        sx={{ fontWeight: 600, fontStyle: game.known ? "normal" : "italic" }}
                                        color={game.known ? "text.primary" : "text.secondary"}
                                      >
                                        {game.known ? game.name : t("shaderListUnknownTitle")}
                                      </Typography>
                                      <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                                        <Typography variant="caption" color="text.secondary" sx={{ fontFamily: "monospace" }}>{game.id}</Typography>
                                        {inLibrary && <Chip size="small" color="success" variant="outlined" label={t("shaderListInLibrary")} />}
                                      </Box>
                                    </Box>
                                  </Box>
                                </Tooltip>
                              </TableCell>
                              <TableCell>
                                <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
                                  {
                                    game.caches.map(cache => {
                                      const isYours = youGet !== null && cache.key === youGet.key;
                                      const versionLabel = cache.version ?? t("shaderListLegacy");
                                      const details = cache.version
                                        ? fillPlaceholders(t("shaderListCacheTooltip"), { count: formatNumber(cache.count), version: cache.version })
                                        : t("shaderListLegacyHint");
                                      return (
                                        <Tooltip key={cache.key} title={isYours ? `${details} (${t("shaderListYouGet")})` : details}>
                                          <Chip
                                            size="small"
                                            color={isYours ? "primary" : "default"}
                                            variant={isYours ? "filled" : "outlined"}
                                            icon={isYours ? <DownloadIcon /> : undefined}
                                            label={`${formatNumber(cache.count)} · ${versionLabel}`}
                                            sx={{ fontStyle: cache.version ? "normal" : "italic" }}
                                          />
                                        </Tooltip>
                                      );
                                    })
                                  }
                                </Box>
                              </TableCell>
                              <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>
                                <Typography variant="body2" color="text.secondary">{formatDate(game.updatedAt)}</Typography>
                              </TableCell>
                            </TableRow>
                          );
                        })
                      }
                    </TableBody>
                  </Table>
                </TableContainer>
              )
          )
        }
      </Stack>
    </Box>
  );
};

export default ShaderListComponent;
