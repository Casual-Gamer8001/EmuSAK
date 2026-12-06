# EmuSAK Community Build

*Formerly RyuSAK.*

![showDownloads](https://img.shields.io/github/downloads/Casual-Gamer8001/EmuSAK/total?style=for-the-badge)
![showVersion](https://img.shields.io/github/v/release/Casual-Gamer8001/EmuSAK?style=for-the-badge)
![showLicense](https://img.shields.io/github/license/Casual-Gamer8001/EmuSAK?style=for-the-badge)

<p align="center">
  <img width="80%" alt="screenshot" src="screenshot.png" />
</p>

This is a community-maintained fork of [Ecks1337/RyuSAK](https://github.com/Ecks1337/RyuSAK), which grew out of the original [EmuSAK](https://github.com/sinscove/EmuSAK) project. This build was called RyuSAK as well. It manages Eden too these days, not just Ryujinx and Ryubing, so it goes by EmuSAK again.

In an effort to keep Nintendo from fondling my booty cheeks. Product keys and firmware download/install functionality have been removed from this community build.

### Coming from RyuSAK
Your settings, configurations and shortcuts carry over, and in-app updates keep working. The program and the Windows and Steam Deck downloads keep the RyuSAK name for now (`RyuSAK.exe`, `RyuSAK-<version>-Setup.exe`, `RyuSAK-<version>-steamdeck-linux-x64.zip`), because older versions look for those names when they update themselves.

## Installation
Download EmuSAK from the [latest release](https://github.com/Casual-Gamer8001/EmuSAK/releases/latest).

### Windows
Download `RyuSAK-<version>-Setup.exe`. The setup wizard asks whether you want a standard install or a portable install before you choose the install folder.

If Windows SmartScreen says it protected your PC, choose **More info**, then **Run anyway**. This community build is not code signed.

#### Standard install
Choose **Standard install** in setup to store EmuSAK settings in your Windows user profile.

#### Portable
Choose **Portable install** in setup to create the `portable` marker and keep settings in an `electron_cache` folder next to `RyuSAK.exe`.

### Steam Deck / SteamOS
Download `RyuSAK-<version>-steamdeck-linux-x64.zip` on the Steam Deck.

1. Switch to **Desktop Mode**.
2. Extract the ZIP file. To update by hand later, extract the new ZIP over the old one: your settings stay in the folder.
3. Open the extracted `RyuSAK-linux-x64` folder (the folder and the program keep their old names).
4. Run `RyuSAK`.
5. If SteamOS blocks launch, right-click `RyuSAK`, open **Properties**, and allow it to execute as a program.
6. In EmuSAK, use **Configuration** to select your Ryujinx/Ryubing data folder.

Common Flatpak data paths are:

```text
~/.var/app/org.ryujinx.Ryujinx/config/Ryujinx
~/.var/app/org.ryubing.Ryubing/config/Ryujinx
~/.var/app/org.ryubing.Ryubing/config/Ryubing
```

#### Add EmuSAK to Gaming Mode
1. In Desktop Mode, open Steam.
2. Go to **Games > Add a Non-Steam Game to My Library**.
3. Click **Browse** and select the extracted `RyuSAK-linux-x64/RyuSAK` program.
4. Add it to your library. Steam names the entry after the program; you can rename it to EmuSAK in its **Properties**.
5. Right-click the new entry, open **Properties**, and set launch options to:

```text
--no-sandbox
```

6. Return to Gaming Mode and launch EmuSAK from your Steam library.

If you already added RyuSAK to Gaming Mode, that entry keeps working.

### macOS (Apple Silicon)
Download `EmuSAK-<version>-arm64.dmg` on an Apple Silicon (M1 or newer) Mac.

1. Open the `.dmg` and drag **EmuSAK** to your **Applications** folder. If RyuSAK is still there, you can delete it: EmuSAK keeps its settings.
2. This community build is not signed with an Apple Developer certificate, so Gatekeeper blocks the first launch. You only need to allow it once:
   - **macOS 15 or newer:** try to open EmuSAK, then go to **System Settings > Privacy & Security**, scroll down and click **Open Anyway**.
   - **macOS 14 or older:** right-click (or Control-click) EmuSAK in Applications, choose **Open**, then confirm **Open** in the dialog.
   - If macOS says the app is damaged or still refuses, run `xattr -cr /Applications/EmuSAK.app` in Terminal to clear the download quarantine, then open it normally.
3. In EmuSAK, use **Configuration** to select your Ryujinx/Ryubing data folder.

## Features
* Add one or multiple Ryujinx/Ryubing data folders to manage different emulator installs
* Manage Eden libraries next to Ryujinx/Ryubing, using the emulator tabs at the top
* List your game library
* Download, share, and merge shader caches through the community backend
* Download and share Eden shaders as well, on a server of their own: Eden can only use shaders made for the same kind of graphics card, driver and Eden version, so each game has a separate shared cache for each of those, and EmuSAK downloads the one that fits your computer
* Browse every game the community has shared shaders for, with each cache's shader count and cache version, from the **Shared shaders** button at the top. The cache EmuSAK would download for you is highlighted: the game's main cache whenever your Ryubing can read it, otherwise the one for your Ryubing's cache version. Ryubing rebuilds a downloaded cache for its own version the first time the game starts, so the main cache works whatever version it was made with. With an Eden configuration selected, the list shows the shared Eden shaders instead, and highlights the cache for your graphics card and Eden version
* Build a game's shaders from your own game files, so Ryubing compiles far fewer shaders while you play
* Use shader cache variant metadata when different Ryujinx/Ryubing cache formats are available
* Set custom game titles and covers
* Hide duplicates/unknowns from the EmuSAK library
* Show Ryubing compatibility data
* Install supported GameBanana mods directly into the emulator mods folder
* Get clear manual-install guidance when a GameBanana mod cannot be safely installed automatically
* Adjust game icon size with a polished live slider using friendly size labels
* Update in place from within the app. Downloads are checked against the release's SHA-256 before anything is installed. On Windows a small update helper takes over while EmuSAK is closed: it backs up the install, runs the silent installer with a progress window, and restores the previous version if anything fails. Linux and Steam Deck apply the update the same way, with a full rollback, and relaunch automatically. If an even newer release is waiting after an update, EmuSAK installs it straight away
* Run on Steam Deck/SteamOS using the Linux x64 test package

## Eden
EmuSAK can also manage [Eden](https://git.eden-emu.dev/eden-emu/eden). Use the **Ryubing** and **Eden** tabs at the top to switch emulators. Each one keeps its own list of configurations. The **Ryubing** tab also works with older Ryujinx builds, which use the same data folder.

* Games show up with the names and icons that Eden saved in its game list cache, so open Eden once and let it load your game folders first.
* For a portable install, choose **Configuration > Add additional configuration** and select the Eden program (`eden.exe`, the AppImage, or the `.app`). If a `user` folder sits next to it, EmuSAK uses that folder.
* GameBanana mods are installed into Eden's `load/<title ID>` folder.
* Shaders can be downloaded and shared from a game's page, as with Ryubing. Eden shaders live on their own server, apart from the Ryubing caches. EmuSAK works out which shared shaders fit your computer from the newest shader cache Eden made in that data folder, so start any game in Eden once before downloading. That also works for games you haven't played yet.
* Close Eden before downloading shaders. EmuSAK adds only the shaders the game's cache is missing, adjusts them to your graphics driver version, checks the new cache the way Eden reads it, keeps a backup of the previous one next to it (`vulkan.bin.emusak-backup-…`), and replaces the file in one step. It never touches Eden's driver cache (`vulkan_pipelines.bin`).
* Sharing sends only the game's shaders for your current graphics card, driver and Eden version. Shaders Eden made for another graphics card stay on your computer.
* The shader cache and mods buttons open the right folders for Eden.
* Eden 0.2.1 and older keep shader caches in the `shader` folder, while newer Eden builds use `cache/shader`. EmuSAK checks both.

## Building shaders from game files
Switch games ship their shaders compiled for the console's GPU, so Ryubing has to translate each one the first time the game uses it, which causes stutter. On a game's page, **Build shaders** reads the shader programs inside your own copy of the game (using the keys and game folders you set up in Ryubing) and adds them to Ryubing's shader cache ahead of time.

* Start the game once in Ryubing (until the title screen) before building. EmuSAK learns the game's graphics settings from the shaders Ryubing saved on that first run. Building again later, after playing more, adds anything it missed.
* Close Ryubing while building. The next time the game starts, Ryubing prepares the new shaders once, which can take a few minutes. After that, start-up is quick again.
* Ryubing keeps every cached shader in memory, so a bigger cache uses more RAM. When a game includes material information EmuSAK understands, it builds only the shaders those materials and your own play history indicate are likely to be used, up to a limit based on how much RAM your computer has. Games without that information keep the broader fallback.
* **Remove built shaders** takes out only what EmuSAK added and keeps the shaders Ryubing compiled while you played. A backup of the cache is also kept in the game's `cache/ryusak-shader-backups` folder.
* Built shaders stay on your computer: they are left out when you share shaders, and nothing is downloaded or uploaded while building.
* This works with Ryubing's shader cache format only. If a future Ryubing version changes that format, EmuSAK refuses to change the cache until it is updated.

In our test with Super Mario Odyssey, starting from a fresh player's cache, building added about 20,600 shaders. Ryubing then compiled 4 new shaders during the opening scenes instead of 99.

The builder is a small .NET program in `shaderbuilder/`. It uses Ryubing's own shader translator (MIT licensed, see `shaderbuilder/ryubing/SOURCE.md`) to check each shader exactly the way Ryubing would.

## Reporting issues & test results
This is a community-driven fork, so anyone can help. Every report stays verifiable because the templates ask for the exact version, platform, and logs.

Open an issue from the [**New issue**](https://github.com/Casual-Gamer8001/EmuSAK/issues/new/choose) page and pick a template:

- **Bug report** when something is broken or behaving incorrectly.
- **Build test report** when you've installed a build and want to tell us whether it works on your hardware. This is especially valuable for **macOS** and **Steam Deck**, which the maintainers may not be able to test directly, and it's how we confirm a build is good before promoting it to a full release.
- **Defective shader cache report** when a shader cache you downloaded is broken or does not help a specific game. Reports include the game's **Title ID**, which lets a maintainer deterministically verify the published cache (corrupt, incomplete, wrong shader count, or an outdated shader codegen), and anyone can reproduce that read-only check.
- **Feature request** for an idea or improvement.

For general questions or help, use the [Discord](https://discord.gg/kKKFmnaZyc) instead of opening an issue.

### Update logs
If an in-app update fails, attach its logs. Each update keeps them in its own folder:

- **Windows (standard install):** `%LOCALAPPDATA%\RyuSAK\updates\<version>\` (the folder keeps the old name)
- **Portable installs, Linux and Steam Deck:** `electron_cache/updates/<version>/` next to EmuSAK

`update-bootstrap.log` covers the download and verification, `apply-update.log` covers installing (and any rollback), and `installer.log` is the Windows setup log.

## Contributing
Requirements:
* Node.js
* Git
* .NET 10 SDK (for the shader builder)

Install dependencies: `npm install --include=dev`

Run local build: `npm start` (run `node scripts/build-shader-builder.js` once first, so the shader builder is available)

Package a Windows build: `npm run build` (this also publishes the shader builder in `shaderbuilder/` with the .NET SDK, and compiles the Windows update helper in `updater/windows` with the .NET Framework 4 C# compiler that comes with Windows)

Some names stay RyuSAK on purpose, because versions from before the rename look for them when they update: the program file (`RyuSAK.exe`, `RyuSAK`), the Windows and Steam Deck download names, the `RyuSAK-linux-x64` folder in the Steam Deck download, the installer ID, and the settings and update folders. The updater already accepts EmuSAK names for both downloads and the program, and it reads GitHub's whole release list rather than only the release marked **Latest**. So these can be renamed in a later release, published without **Set as the latest release** until older versions have moved on to a release that knows the new names.

Publishing a GitHub release (not a pre-release) posts a short announcement in #ryusak-announcements on the Discord and pings the RyuSAK role (`.github/workflows/announce-release.yml`). It uses the `DISCORD_RELEASE_WEBHOOK` repository secret and the `DISCORD_RELEASE_ROLE_ID` repository variable. To check the setup without posting, run the workflow by hand with **dry run** turned on.

## Credits
* Sin and the EmuSAK community for the original [EmuSAK](https://github.com/sinscove/EmuSAK), and for the name
* CapitaineJSparrow for creating the original [emusak-ui](https://github.com/CapitaineJSparrow/emusak-ui) project
* Ecks1337 and contributors for [RyuSAK](https://github.com/Ecks1337/RyuSAK), which this build continues
