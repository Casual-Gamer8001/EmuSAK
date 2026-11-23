import { app } from "electron";
import fs from "fs";
import path from "path";

// EmuSAK used to be called RyuSAK. Standard installs keep their settings in the RyuSAK folder (%APPDATA%\RyuSAK on
// Windows, ~/.config/RyuSAK on Linux, ~/Library/Application Support/RyuSAK on macOS), so nobody loses their setup;
// Electron would otherwise name the folder after the app. Portable installs keep theirs in electron_cache next to the
// program, which src/index.ts sets up. This runs before anything else reads the settings folder.
if (!fs.existsSync(path.resolve(app.getPath("exe"), "..", "portable"))) {
  app.setPath("userData", path.join(app.getPath("appData"), "RyuSAK"));
}
