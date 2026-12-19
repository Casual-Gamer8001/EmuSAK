# EmuSAK Community Build

![Downloads](https://img.shields.io/github/downloads/Casual-Gamer8001/EmuSAK/total?style=for-the-badge)
![Release](https://img.shields.io/github/v/release/Casual-Gamer8001/EmuSAK?style=for-the-badge)
![License](https://img.shields.io/github/license/Casual-Gamer8001/EmuSAK?style=for-the-badge)

<p align="center">
  <img width="80%" alt="A game's page in EmuSAK" src="docs/game-page.png" />
</p>

EmuSAK is a companion app for the Switch emulators Ryubing and Eden. It shows your game library, downloads and shares shader caches so games stutter less, and installs GameBanana mods.

It's a community fork of [Ecks1337/RyuSAK](https://github.com/Ecks1337/RyuSAK), which came from the original [EmuSAK](https://github.com/sinscove/EmuSAK). This build was called RyuSAK up to 1.7.3. Now that it handles Eden too, it's back to EmuSAK.

In an effort to keep Nintendo from fondling my booty cheeks. Product keys and firmware download/install functionality have been removed from this community build.

Questions and help go in the [Discord](https://discord.gg/kKKFmnaZyc).

### Coming from RyuSAK?
RyuSAK 1.7.3 updates itself to EmuSAK with **Update Now**, and your settings, configurations and shortcuts come along. On a Mac, just download the new DMG. Some files still say RyuSAK on purpose, like `RyuSAK.exe` and the Windows and Steam Deck downloads, because older versions look for those names when they update.

## Install
Grab the newest build from the [releases page](https://github.com/Casual-Gamer8001/EmuSAK/releases/latest).

### Windows
Run `RyuSAK-<version>-Setup.exe`. Setup asks if you want a standard or a portable install.

- Standard keeps your settings in your Windows user profile.
- Portable keeps them in an `electron_cache` folder next to `RyuSAK.exe`, so you can move the whole folder around.

The build isn't code signed, so SmartScreen might warn you. Click **More info**, then **Run anyway**.

### Steam Deck / Linux
1. In Desktop Mode, download `RyuSAK-<version>-steamdeck-linux-x64.zip` and extract it.
2. Open the `RyuSAK-linux-x64` folder and run `RyuSAK`. If it won't start, right-click it, open **Properties** and allow it to run as a program.

EmuSAK finds Ryubing's data folder by itself if it's in one of the usual places: the Flatpak folders, or `~/.config/Ryujinx`, which is where EmuDeck puts it. If yours is somewhere else, add it with **Add additional configuration** in the Configuration menu.

To update by hand, extract a new zip over the old folder. Your settings live in that folder, so they stay.

To launch it from Gaming Mode:
1. In Desktop Mode, open Steam and choose **Games > Add a Non-Steam Game to My Library**.
2. Click **Browse**, pick `RyuSAK-linux-x64/RyuSAK` and add it. You can rename the entry to EmuSAK in its **Properties**.
3. Still in **Properties**, set the launch options to `--no-sandbox`.

If you already added RyuSAK to Steam, that shortcut keeps working.

### Mac (Apple Silicon)
1. Open `EmuSAK-<version>-arm64.dmg` and drag EmuSAK into Applications. If the old RyuSAK app is still there you can delete it, since EmuSAK keeps its settings.
2. The app isn't signed with an Apple developer certificate, so macOS blocks it the first time:
   - macOS 15 and newer: try to open it, then go to **System Settings > Privacy & Security** and click **Open Anyway**.
   - macOS 14 and older: right-click EmuSAK in Applications, choose **Open**, then **Open** again.
   - If it says the app is damaged, run `xattr -cr /Applications/EmuSAK.app` in Terminal and try again.
3. EmuSAK versions after 1.8.0 find Ryubing's folder (`~/Library/Application Support/Ryujinx`) by themselves. On 1.8.0, or if yours is somewhere else, use **Add additional configuration** and pick it (press Cmd+Shift+G in the picker to type the path).

I can't test the Mac build myself, so if you try it, a [build test report](https://github.com/Casual-Gamer8001/EmuSAK/issues/new?template=build_test_report.yml) helps a lot.

## What it does
- Lists the games in each Ryubing or Eden folder you add. The tabs at the top switch between emulators.
- Downloads the shader caches other players shared, and shares yours back.
- Shows every shared cache in the **Shared shaders** list, with the one EmuSAK would download for you highlighted.
- Builds shaders from your own game files for Ryubing, so the first play stutters less.
- Installs GameBanana mods into the right folder.
- Shows Ryubing's compatibility rating for each game.
- Custom titles and covers (SteamGridDB covers need your own API key), hiding games you don't care about, and a slider for the game icon size.
- Updates itself on Windows and the Steam Deck. Every download is checked against the release's checksum, and if an update fails, it puts the old version back.

<p align="center">
  <img width="80%" alt="The Shared shaders list" src="docs/shared-shaders.png" />
</p>

## Ryubing shaders
Open a game and click **Download shaders** to get its shared cache. Close Ryubing first. The downloaded cache replaces yours only once all of it has arrived, so if the download fails or you cancel it, your cache stays as it was.

EmuSAK downloads the game's main cache even when your own cache came from an older Ryubing version. Ryubing rebuilds downloaded shaders for its own version the first time the game starts, so the version doesn't have to match.

When you have more shaders for a game than the server does, **Share shaders** sends yours, and the server merges them into the shared cache.

## Eden
The Eden tab works mostly the same way. The differences:

- EmuSAK gets game names and icons from Eden's game list cache, so open Eden once and let it load your games first.
- For a portable Eden, use **Add additional configuration** and pick the Eden program (`eden.exe`, the AppImage or `Eden.app`). If there's a `user` folder next to it, EmuSAK uses that.
- Eden shaders only work on the same kind of graphics card, driver and Eden version they were made with. Each game gets a separate shared cache for each of those, on a different server from the Ryubing caches, and EmuSAK picks the one that matches your PC. It works that out from the newest shader cache in your Eden folder, so start any game in Eden once before downloading.
- Close Eden before downloading shaders. EmuSAK only adds the shaders your cache is missing, and it keeps a backup of the old cache next to it (`vulkan.bin.emusak-backup-...`).
- Sharing only sends shaders made for your current graphics card, driver and Eden version.
- Mods go in Eden's `load/<title ID>` folder.

## Building shaders from game files
Switch games come with shaders made for the Switch's GPU, so Ryubing has to translate each one the first time a game uses it. That's the stutter. **Build shaders from game files** on a game's page reads the shaders in your own copy of the game, using the keys and game folders you set up in Ryubing, and adds them to Ryubing's cache ahead of time.

- Start the game in Ryubing once (the title screen is enough) before building. EmuSAK learns the game's graphics settings from the shaders Ryubing saved.
- Close Ryubing while it builds. The next launch takes a few minutes while Ryubing prepares the new shaders, then it's fast again.
- Ryubing keeps every cached shader in memory, so EmuSAK tries to build only the shaders a game is likely to use, with a cap based on how much RAM you have.
- **Remove built shaders** takes out only what EmuSAK added. A backup of the cache also goes in the game's `cache/ryusak-shader-backups` folder.
- Built shaders stay on your PC. They're left out when you share, and nothing is uploaded or downloaded while building.
- If a future Ryubing changes its cache format, EmuSAK won't touch the cache until it's updated for it.

On Super Mario Odyssey with a fresh cache, building added about 20,600 shaders, and Ryubing only had to compile 4 new ones in the opening scenes instead of 99.

The builder is a small .NET program in `shaderbuilder/`. It uses Ryubing's own shader translator (MIT licensed, see `shaderbuilder/ryubing/SOURCE.md`).

## Reporting problems
Pick a template on the [New issue](https://github.com/Casual-Gamer8001/EmuSAK/issues/new/choose) page:

- Bug report, when something's broken
- Build test report, to say whether a build works on your setup (Mac and Steam Deck reports especially)
- Defective shader cache report, when a downloaded cache is broken or doesn't help a game
- Feature request

For questions, the [Discord](https://discord.gg/kKKFmnaZyc) is better than an issue.

If an in-app update fails, attach its logs. They're in `%LOCALAPPDATA%\RyuSAK\updates\<version>\` on a standard Windows install, and in `electron_cache/updates/<version>/` next to EmuSAK everywhere else.

## Building it yourself
You need Node.js, Git and the .NET 10 SDK (for the shader builder).

```
npm install --include=dev
node scripts/build-shader-builder.js   # once, so the shader builder exists
npm start                              # run it
npm run build                          # package it
```

`npm run build` also publishes the shader builder, and on Windows it compiles the update helper in `updater/windows` with the C# compiler that comes with Windows.

A few names still say RyuSAK on purpose: the program file, the Windows and Steam Deck download names, the `RyuSAK-linux-x64` folder, the installer ID, and the settings and update folders. Versions before 1.8.0 look for those names when they update. The updater already understands the EmuSAK names, so they can change in a later release once most people are on 1.8.0 or newer.

Publishing a release (not a pre-release) posts an announcement in #emusak-announcements on Discord and pings the EmuSAK role. That's `.github/workflows/announce-release.yml`, which uses the `DISCORD_RELEASE_WEBHOOK` secret and the `DISCORD_RELEASE_ROLE_ID` variable. Run it by hand with dry run turned on to test it without posting.

## Credits
- Sin and the EmuSAK community for the original [EmuSAK](https://github.com/sinscove/EmuSAK), and the name
- CapitaineJSparrow, who made the original emusak-ui
- Ecks1337 and everyone who worked on [RyuSAK](https://github.com/Ecks1337/RyuSAK), which this build continues
- The Ryubing team, whose shader translator the shader builder uses
