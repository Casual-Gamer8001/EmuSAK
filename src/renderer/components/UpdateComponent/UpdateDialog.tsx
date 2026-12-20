import React from "react";
import { Box, Button, Dialog } from "@mui/material";
import { keyframes } from "@emotion/react";
import emusakIcon from "../../resources/emusak_icon.png";

// The update dialog: a banner with the icon and both versions, then either the question, the progress of the update or
// what went wrong. EmuSAK's own colours, with the Joy-Con blue and red of its icon behind the logo.
const BLUE = "#448aff";
const BLUE_HI = "#8ab4ff";
const BLUE_LOW = "#2b63d9";
const CYAN = "#1ec8ff";
const RED = "#ff4f61";
const RED_LOW = "#c23646";
const TEXT = "rgba(255, 255, 255, .93)";
const TEXT2 = "rgba(255, 255, 255, .64)";
const TEXT3 = "rgba(255, 255, 255, .38)";

const sheen = keyframes`
  0% { left: -40%; }
  100% { left: 110%; }
`;
const slide = keyframes`
  0% { transform: translateX(-100%); }
  100% { transform: translateX(360%); }
`;
const pulse = keyframes`
  50% { transform: scale(.6); opacity: .6; }
`;

export interface UpdateDialogView {
  mode: "prompt" | "working" | "failed";
  fromVersion: string;
  toVersion: string;
  subtitle: string;
  // prompt and failed
  title?: string;
  text?: string;
  primaryLabel?: string;
  details?: string;
  logPath?: string;
  // working: the steps before `step` are done
  steps?: string[];
  step?: number;
  barTitle?: string;
  // null while nothing can be measured yet
  percent?: number | null;
  tone?: "normal" | "error";
  detailLeft?: string;
  detailRight?: string;
  note?: string;
  cancellable?: boolean;
}

export interface UpdateDialogLabels {
  later: string;
  whatsNew: string;
  cancel: string;
  openLog: string;
  close: string;
}

interface UpdateDialogProps {
  view: UpdateDialogView;
  labels: UpdateDialogLabels;
  onUpdate: () => void;
  onLater: () => void;
  onWhatsNew: () => void;
  onCancel: () => void;
  onOpenLog: () => void;
  onClose: () => void;
}

const fill = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

const Hero = ({ view }: { view: UpdateDialogView }) => (
  <Box sx={{ position: "relative", height: 104, overflow: "hidden", background: "linear-gradient(118deg, #0a1124 0%, #0f1d42 55%, #14306f 100%)" }}>
    <Box sx={{ ...fill, background: "repeating-linear-gradient(118deg, transparent 0 26px, rgba(255, 255, 255, .035) 26px 27px)" }} />
    <Box sx={{ position: "absolute", right: 70, top: -90, width: 230, height: 230, borderRadius: "50%", background: "radial-gradient(circle, rgba(30, 200, 255, .42), transparent 66%)" }} />
    <Box sx={{ position: "absolute", right: -60, bottom: -110, width: 240, height: 240, borderRadius: "50%", background: "radial-gradient(circle, rgba(255, 79, 97, .38), transparent 66%)" }} />
    <Box sx={{ position: "absolute", right: 150, top: -30, width: 3, height: 180, transform: "rotate(28deg)", background: "linear-gradient(rgba(30, 200, 255, .9), transparent)" }} />
    <Box sx={{ position: "absolute", right: 132, top: -30, width: 3, height: 180, transform: "rotate(28deg)", background: "linear-gradient(rgba(255, 79, 97, .8), transparent)" }} />
    <Box sx={{ position: "absolute", left: 22, top: "50%", transform: "translateY(-50%)", display: "flex", alignItems: "center", gap: "14px" }}>
      <Box component="img" src={emusakIcon} alt="" sx={{ width: 56, height: 56, filter: "drop-shadow(0 4px 10px rgba(0, 0, 0, .55))" }} />
      <Box>
        <Box sx={{ font: "italic 900 30px/1 \"Segoe UI\", Roboto, sans-serif", letterSpacing: ".3px", color: "#fff" }}>
          Emu<Box component="span" sx={{ color: CYAN }}>SAK</Box>
        </Box>
        <Box sx={{ fontSize: 13.5, color: TEXT2, mt: "5px" }}>{view.subtitle}</Box>
      </Box>
    </Box>
    <Box sx={{ position: "absolute", right: 20, bottom: 14, display: "flex", alignItems: "center", gap: "7px", fontSize: 12.5, color: TEXT2 }}>
      <Box component="span" sx={{ px: "10px", py: "3px", borderRadius: 999, bgcolor: "rgba(255, 255, 255, .08)", border: "1px solid rgba(255, 255, 255, .14)" }}>{view.fromVersion}</Box>
      &#8594;
      <Box component="span" sx={{ px: "10px", py: "3px", borderRadius: 999, bgcolor: "rgba(68, 138, 255, .22)", border: "1px solid rgba(68, 138, 255, .65)", color: "#dbe7ff" }}>{view.toVersion}</Box>
    </Box>
  </Box>
);

const Steps = ({ steps, active }: { steps: string[]; active: number }) => (
  <Box sx={{ display: "flex", alignItems: "center", mt: "2px", mb: "20px" }}>
    {steps.map((label, index) => (
      <React.Fragment key={label}>
        <Box sx={{ display: "flex", alignItems: "center", gap: "8px", fontSize: 13, whiteSpace: "nowrap", transition: "color .3s",
          color: index < active ? TEXT2 : index === active ? TEXT : TEXT3, fontWeight: index === active ? 500 : 400 }}>
          <Box sx={{ width: 22, height: 22, flex: "none", borderRadius: "50%", display: "grid", placeItems: "center", fontSize: 12, fontWeight: 700, color: "#fff",
            border: "2px solid", borderColor: index <= active ? BLUE : "rgba(255, 255, 255, .22)", bgcolor: index < active ? BLUE : "transparent",
            boxShadow: index === active ? "0 0 0 4px rgba(68, 138, 255, .2)" : "none", transition: "all .3s" }}>
            {index < active && "\u2713"}
            {index === active && <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: BLUE, animation: `${pulse} 1.4s ease-in-out infinite`,
              "@media (prefers-reduced-motion: reduce)": { animation: "none" } }} />}
          </Box>
          {label}
        </Box>
        {index < steps.length - 1 && <Box sx={{ flex: 1, minWidth: 8, height: 2, mx: "10px", borderRadius: 2, transition: "background-color .3s",
          bgcolor: index < active ? BLUE : "rgba(255, 255, 255, .12)" }} />}
      </React.Fragment>
    ))}
  </Box>
);

// Real progress fills the bar smoothly; while nothing can be measured yet a short piece slides along it instead.
const Bar = ({ percent, tone }: { percent: number | null; tone: "normal" | "error" }) => {
  const sliding = percent === null || percent === undefined;
  const width = sliding ? 28 : Math.max(0, Math.min(100, percent));
  return (
    <Box role="progressbar" aria-labelledby="emusak-update-title" aria-valuemin={0} aria-valuemax={100} aria-valuenow={sliding ? undefined : Math.floor(width)}
      sx={{ position: "relative", height: 10, borderRadius: 999, bgcolor: "rgba(255, 255, 255, .08)", overflow: "hidden" }}>
      <Box sx={{
        position: "absolute", left: 0, top: 0, bottom: 0, width: `${width}%`, borderRadius: 999, overflow: "hidden",
        transition: sliding ? "none" : "width .3s ease-out",
        background: tone === "error" ? `linear-gradient(90deg, ${RED_LOW}, ${RED})` : `linear-gradient(90deg, ${BLUE_LOW}, ${BLUE} 65%, ${BLUE_HI})`,
        boxShadow: tone === "error" ? "0 0 14px rgba(255, 79, 97, .5)" : "0 0 14px rgba(68, 138, 255, .65)",
        animation: sliding ? `${slide} 1.2s ease-in-out infinite` : "none",
        "&::after": sliding ? { display: "none" } : {
          content: "\"\"", position: "absolute", top: 0, bottom: 0, left: "-40%", width: "40%",
          background: "linear-gradient(90deg, transparent, rgba(255, 255, 255, .35), transparent)", animation: `${sheen} 1.8s ease-in-out infinite`
        },
        "@media (prefers-reduced-motion: reduce)": {
          animation: "none", transition: "none",
          ...(sliding ? { width: "100%", opacity: .45 } : {}),
          "&::after": { display: "none" }
        }
      }} />
    </Box>
  );
};

const UpdateDialog = ({ view, labels, onUpdate, onLater, onWhatsNew, onCancel, onOpenLog, onClose }: UpdateDialogProps) => (
  <Dialog
    open
    aria-labelledby="emusak-update-title"
    disableEscapeKeyDown={view.mode === "working"}
    onClose={(_, reason) => {
      // A click beside the dialog does nothing; Escape means "later" on the question and "close" after a failure.
      if (reason === "escapeKeyDown") {
        if (view.mode === "prompt") onLater();
        if (view.mode === "failed") onClose();
      }
    }}
    PaperProps={{ sx: { width: 500, maxWidth: "calc(100% - 32px)", m: 2, borderRadius: "14px", bgcolor: "#1e1e1e", backgroundImage: "none",
      border: "1px solid rgba(255, 255, 255, .09)", boxShadow: "0 24px 64px rgba(0, 0, 0, .65)", overflow: "hidden", color: TEXT } }}
  >
    <Hero view={view} />
    <Box sx={{ p: "20px 24px 18px" }}>
      {view.mode === "prompt" && <>
        <Box id="emusak-update-title" sx={{ fontSize: 18, fontWeight: 500, mb: 1 }}>{view.title}</Box>
        <Box sx={{ fontSize: 14, lineHeight: 1.55, color: TEXT2 }}>{view.text}</Box>
        <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 1, mt: "22px" }}>
          <Button onClick={onWhatsNew} sx={{ textTransform: "none", fontSize: 14, color: BLUE_HI, ml: -1 }}>{labels.whatsNew} &#8599;</Button>
          <Box sx={{ display: "flex", gap: 1 }}>
            <Button onClick={onLater}>{labels.later}</Button>
            <Button variant="contained" onClick={onUpdate} autoFocus>{view.primaryLabel}</Button>
          </Box>
        </Box>
      </>}

      {view.mode === "working" && <>
        <Steps steps={view.steps || []} active={view.step ?? 0} />
        <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 1.5, mb: "9px" }}>
          <Box id="emusak-update-title" sx={{ fontSize: 15, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{view.barTitle}</Box>
          <Box sx={{ fontSize: 15, fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>
            {view.percent === null || view.percent === undefined ? "" : `${Math.floor(Math.max(0, Math.min(100, view.percent)))}%`}
          </Box>
        </Box>
        <Bar percent={view.percent ?? null} tone={view.tone || "normal"} />
        <Box sx={{ display: "flex", justifyContent: "space-between", gap: 1.5, mt: "9px", minHeight: 18, fontSize: 13, color: TEXT2, fontVariantNumeric: "tabular-nums" }}>
          <span>{view.detailLeft}</span>
          <Box component="span" sx={{ textAlign: "right", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{view.detailRight}</Box>
        </Box>
        <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 2, mt: 2, minHeight: 36 }}>
          <Box sx={{ fontSize: 12.5, color: TEXT3 }}>{view.note}</Box>
          {view.cancellable && <Button onClick={onCancel}>{labels.cancel}</Button>}
        </Box>
      </>}

      {view.mode === "failed" && <>
        <Box id="emusak-update-title" sx={{ fontSize: 18, fontWeight: 500, mb: 1, color: "#ffb3bc" }}>{view.title}</Box>
        <Box sx={{ fontSize: 14, lineHeight: 1.55, color: TEXT2, wordBreak: "break-word" }}>{view.text}</Box>
        {view.details && <Box sx={{ fontSize: 12.5, color: TEXT3, mt: 1, wordBreak: "break-word" }}>{view.details}</Box>}
        <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1, mt: "22px" }}>
          {view.logPath && <Button onClick={onOpenLog}>{labels.openLog}</Button>}
          <Button variant="contained" onClick={onClose} autoFocus>{labels.close}</Button>
        </Box>
      </>}
    </Box>
  </Dialog>
);

export default UpdateDialog;
