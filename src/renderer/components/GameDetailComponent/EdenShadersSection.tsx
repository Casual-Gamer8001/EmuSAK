import React, { useEffect, useState } from "react";
import { Alert, Box, Button, Divider, Grid, IconButton, Tooltip, Typography } from "@mui/material";
import InfoIcon from "@mui/icons-material/Info";
import { styled } from "@mui/material/styles";
import MuiGrid from "@mui/material/Grid";
import useStore from "../../actions/state";
import useTranslation from "../../i18n/I18nService";
import { fillPlaceholders, invokeIpc } from "../../utils";
import { EdenFailure, EdenShaderStatus } from "../../../types";

interface IEdenShadersSectionProps {
  titleId: string;
  dataPath: string;
}

const GridWithVerticalSeparator = styled(MuiGrid)(({ theme }) => ({
  width: "100%",
  ...theme.typography.body2,
  "& [role=\"separator\"]": {
    margin: theme.spacing(0, 2),
  },
}));

// Same two-line titles as the Ryubing shader section, so both columns stay aligned in every language.
const TwoLinesTitle = styled(Typography)(() => ({
  lineHeight: "1.5em",
  height: "3em",
  overflow: "hidden"
}));

// The Eden part of a game's page: which Eden shaders fit this computer, how many this game has and EmuSAK has for
// them, and the buttons to download or share them.
const EdenShadersSection = ({ titleId, dataPath }: IEdenShadersSectionProps) => {
  const { t } = useTranslation();
  const [
    edenShaderIndex,
    refreshEdenShaderIndexAction,
    downloadEdenShadersAction,
    shareEdenShadersAction
  ] = useStore(state => [
    state.edenShaderIndex,
    state.refreshEdenShaderIndexAction,
    state.downloadEdenShadersAction,
    state.shareEdenShadersAction
  ]);
  const [status, setStatus] = useState<EdenShaderStatus>(null);
  const [statusError, setStatusError] = useState<EdenFailure>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    refreshEdenShaderIndexAction();
  }, [titleId]);

  useEffect(() => {
    let active = true;
    invokeIpc("get-eden-shader-status", titleId, dataPath)
      .then(result => {
        if (!active) return;
        if ("ok" in result) {
          setStatus(null);
          setStatusError(result);
        } else {
          setStatus(result);
          setStatusError(null);
        }
      })
      .catch((error: Error) => {
        if (active) setStatusError({ ok: false, code: "EDEN_FAILED", message: error.message });
      });
    return () => {
      active = false;
    };
  }, [titleId, dataPath, reload]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
      setReload(value => value + 1);
    }
  };

  const id = titleId.toUpperCase();
  const pc = status?.pc;
  const game = status?.game;
  const poolKey = pc?.found ? pc.poolKey : null;
  const gameVariants = edenShaderIndex.variants?.[id] || {};
  const serverCount = poolKey ? gameVariants[poolKey]?.shaderCount || 0 : 0;
  const otherPools = Object.values(gameVariants)
    .filter(variant => variant.cacheKey !== poolKey)
    .map(variant => variant.cacheMetadata?.label || variant.cacheKey);
  const localCount = game?.pcPoolCount || 0;
  const threshold = edenShaderIndex.loaded ? edenShaderIndex.threshold : -1;
  const gameUnusable = !game || game.versionMismatch || game.unsupportedVersion !== null || game.tooLarge;
  const poolChanged = Boolean(poolKey && game?.ownPoolKey && game.ownPoolKey !== poolKey && !game.versionMismatch);
  const shareDisabled = busy
    || threshold === -1
    || !edenShaderIndex.available
    || !poolKey
    || gameUnusable
    || game.ownPoolKey !== poolKey
    || (serverCount + threshold) >= localCount;
  const downloadDisabled = busy || !poolKey || serverCount === 0 || gameUnusable;

  return (
    <>
      <Grid container>
        <Grid item xs={3}>
          <h3 style={{ margin: "0 auto" }}>
            <Tooltip placement="right" title={(<div dangerouslySetInnerHTML={{ __html: t("shaderInfo") }} />)}>
              <IconButton style={{ position: "relative", top: -3 }} size="small" color="primary">
                <InfoIcon />
              </IconButton>
            </Tooltip>
            {t("shaders")}
          </h3>
        </Grid>

        <Grid item xs={9}>
          <h3 style={{ margin: "0 auto", textAlign: "right" }}>
            {t("threshold")}
            <Tooltip placement="right" title={(<div dangerouslySetInnerHTML={{ __html: t("shaderThreshold") }} />)}>
              <IconButton style={{ position: "relative", top: -3 }} size="small" color="primary">
                <InfoIcon />
              </IconButton>
            </Tooltip>
            <code style={{ position: "relative", top: -3 }}>{threshold}</code>
          </h3>
        </Grid>

        <Grid item xs={12}>
          <Divider />
        </Grid>
      </Grid>

      {
        pc?.found && (
          <Box mt={1} display="flex" alignItems="center">
            <Tooltip placement="right" title={t("edenShaderPoolInfo")}>
              <IconButton size="small" color="primary">
                <InfoIcon />
              </IconButton>
            </Tooltip>
            <Typography variant="body1">{fillPlaceholders(t("edenYourPool"), { label: pc.label })}</Typography>
          </Box>
        )
      }

      {
        statusError && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenCacheUnreadable"), { message: statusError.message || statusError.code })}
          </Alert>
        )
      }
      {
        pc && !pc.found && (
          pc.unsupportedVersion
            ? (
              <Alert severity="warning" sx={{ mt: 2 }}>
                {fillPlaceholders(t("edenVersionUnsupported"), { version: `${pc.unsupportedVersion}` })}
              </Alert>
            )
            : (
              <Alert severity="info" sx={{ mt: 2 }}>
                {t("edenNoCacheYet")}
              </Alert>
            )
        )
      }
      {
        status?.edenRunning && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {t("edenRunning")}
          </Alert>
        )
      }
      {
        game?.damaged && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenCacheDamaged"), { kept: `${game.validRecords}` })}
          </Alert>
        )
      }
      {
        // Skipped when the computer warning above already names the same unreadable version.
        game?.unsupportedVersion !== null && game?.unsupportedVersion !== undefined
          && !(pc && !pc.found && pc.unsupportedVersion === game.unsupportedVersion) && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenVersionUnsupported"), { version: `${game.unsupportedVersion}` })}
          </Alert>
        )
      }
      {
        game?.versionMismatch && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenGameVersionMismatch"), { gameVersion: `${game.cacheVersion}`, pcVersion: `${pc.cacheVersion}` })}
          </Alert>
        )
      }
      {
        game?.tooLarge && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {t("edenCacheTooLarge")}
          </Alert>
        )
      }
      {
        edenShaderIndex.loaded && !edenShaderIndex.available && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {t("edenIndexUnavailable")}
          </Alert>
        )
      }
      {
        edenShaderIndex.loaded && edenShaderIndex.available && poolKey && serverCount === 0 && (
          <Alert severity="info" sx={{ mt: 2 }}>
            {otherPools.length > 0 ? fillPlaceholders(t("edenOtherPoolsOnly"), { pools: otherPools.join(", ") }) : t("edenNoSharedShaders")}
          </Alert>
        )
      }
      {
        poolChanged && (
          <Alert severity="info" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenSharePoolChanged"), { label: game.ownPoolLabel })}
          </Alert>
        )
      }
      {
        poolKey && !poolChanged && game?.otherPoolGraphics > 0 && (
          <Alert severity="info" sx={{ mt: 2 }}>
            {fillPlaceholders(t("edenOtherPoolShaders"), { count: `${game.otherPoolGraphics}` })}
          </Alert>
        )
      }

      <GridWithVerticalSeparator container pt={2} spacing={0}>
        <GridWithVerticalSeparator item xs pr={2}>
          <Box>
            <TwoLinesTitle variant="h6" align="center">{t("localShadersCount")}</TwoLinesTitle>
            <p><Button style={{ pointerEvents: "none" }} variant="outlined" fullWidth>{localCount}</Button></p>
            <p>
              <Button
                variant="contained"
                fullWidth
                disabled={shareDisabled}
                onClick={() => run(() => shareEdenShadersAction(id, dataPath, poolKey, localCount))}
              >
                {threshold == -1 ? t("shaderUploadingUnavailable") : t("shareShaders")}
              </Button>
            </p>
          </Box>
        </GridWithVerticalSeparator>

        <Divider flexItem orientation="vertical" />

        <GridWithVerticalSeparator item xs pl={2}>
          <Box>
            <TwoLinesTitle variant="h6" align="center">{t("ryusakShadersCount")}</TwoLinesTitle>
            <p>
              <Button style={{ pointerEvents: "none" }} variant="outlined" fullWidth>
                {serverCount}
              </Button>
            </p>
            <p>
              <Button
                variant="contained"
                fullWidth
                disabled={downloadDisabled}
                onClick={() => run(() => downloadEdenShadersAction(id, dataPath))}
              >
                {t("dlShaders")}
              </Button>
            </p>
          </Box>
        </GridWithVerticalSeparator>
      </GridWithVerticalSeparator>
    </>
  );
};

export default EdenShadersSection;
