# YandexMusicRust-Mod: Yandex Music mod for Windows

[Русский](README.md) · English

**YandexMusicRust-Mod** is an unofficial Yandex Music client for **Windows 10/11 x64** with a mod panel. Set your own background and font, customize the interface with CSS, and show your current track on Discord with Discord Rich Presence.

Rust handles the window, system tray, and Discord integration. The interface runs in Microsoft Edge WebView2. This project is not affiliated with Yandex.

**[Download the Windows installer](https://github.com/blackcago/YandexMusicRust-Mod/releases/latest/download/YandexMusic-Setup.exe)** · [All releases](https://github.com/blackcago/YandexMusicRust-Mod/releases) · [Add your own mod](#add-your-own-mod)

## Getting started

1. Download `YandexMusic-Setup.exe` and confirm the installation. If WebView2 is missing, install [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).
2. Sign in to Yandex Music. At the bottom of the left sidebar, click **Мод-панель** (Mod panel).
3. Search for «шрифт» (font), «снег» (snow), or «Discord» and open the matching section.

| Section | What you can do |
| --- | --- |
| App background | Choose Black, White, Northern Lights, Sunset, Ice, or your own image |
| App font | Choose one of five styles or upload your own font |
| Download tracks | Choose the audio quality, destination folder, and tracks to download |
| Falling snow | Set the number of snowflakes and their speed |
| Discord | Show the current track, playback progress, and paused status |
| Move tracks | Add tracks from a playlist or album page to Liked Tracks |
| Tools and CSS | Hide promotional elements or change the appearance |
| Navigation and playback | Hide podcasts and books, customize My Wave animations and startup playback, change cover art and artist visibility |
| Keyboard shortcuts | Use Alt + M for the panel, Alt + Space to play or pause and Alt + Left or Right to switch tracks in the active window |
| Window and system | Keep the window on top, exit on close, start with Windows or disable hardware acceleration |
| Updates and developer mode | Switch to manual updates or enable DevTools |
| About and other settings | View the version, visit GitHub or open config.json |

Launching the EXE again restores the existing window, including from the tray. Window controls have a contrasting background.

**ListenBrainz** is a free alternative to Last.fm for listening history and statistics. Paste your [user token](https://listenbrainz.org/settings/) into the ListenBrainz section and enable submissions. Listening history is public. Both services work independently.

If your phone cannot see the PC, check Ynison Remote status, enable experimental player mode and reconnect. This interrupts playback. Start a track on the PC and select it on the phone. The service decides whether to grant the requested player role.

**Ynison Remote** allows native Yandex device sync when available for your account and subscription. Restart the client from the tray after changing Ynison, developer mode or hardware acceleration.

**Last.fm** is opt-in. Create a [Last.fm API account](https://www.last.fm/api/account/create), enter your API key and shared secret in the scrobbling panel, authorize in your browser and confirm in the panel. Enable scrobbling to send the artist, track and start time after half the track or four minutes, whichever comes first. Tracks of 30 seconds or less are skipped. Windows DPAPI protects saved credentials. Disconnect to delete local keys.

### App background

In the mod panel, open **Фон приложения** (App background). Select a preset or upload a JPG, PNG, or WebP up to 10 MB. The image is stored locally and dimmed to keep text readable. Click **Как в Яндекс Музыке** (Match Yandex Music) to return to the app's original theme. **Удалить картинку** (Delete image) removes the saved file from your profile.

### Fonts

«Майнкрафт» (Minecraft) uses the pixel font Press Start 2P; «Киберпанк» (Cyberpunk) uses Russo One; «Мягкий округлый» (Soft Rounded) uses Comfortaa; «Рукописный» (Handwritten) uses Caveat; and «Книжный» (Book) uses Lora. All five support Cyrillic and work offline. See the [font files and SIL OFL licenses](assets/fonts/).

To use your own font, select a TTF, OTF, WOFF, or WOFF2 file up to 10 MB. The WebView2 profile stores one custom font file; uploading a new one replaces it. **Стандартный** (Default) restores the original font. The mod panel itself keeps the system font.

## Updates

Starting with **5.134.0**, the installed client checks GitHub for the latest stable release when it starts. If a new version is available, the window shows download, verification, and installation messages. The client checks the installer's size and SHA-256 against the data from GitHub, then closes and restarts **without additional confirmation**. Music playback is interrupted during the restart.

- When the client is fully closed, it does not download anything. The app keeps running when minimized to the tray. To check for updates without restarting, click the update button at the top of the mod panel.
- If GitHub is unavailable, you can keep listening and check again later.
- If you're on an older release, update once from the mod panel or download the installer using the link above. Before installing manually, quit the client from the system tray.
- Automatic updates are designed for installations in `%LOCALAPPDATA%\Programs\YandexMusicRust`. They do not replace builds in the development directory.

## Add your own mod

### Customize the appearance without rebuilding

Open **Мод-панель → Инструменты и CSS** (Mod panel → Tools and CSS), back up your existing styles, and append this snippet to the field:

```css
body #ym-mod-panel-btn {
  border: 1px solid #ffdb4d;
  border-radius: 24px;
}
```

Click **Применить CSS** (Apply CSS). The mod panel button will have a yellow border. To restore the original appearance, remove the snippet and apply the styles again.

### Add a toggle manually

This example adds a Compact Cards mode. All five edits are in [src/bridge.js](src/bridge.js). Before starting, set up a [local build](#building-on-windows).

1. In the `defaults` object inside `loadModsConfig()`, add `compactCards: false,`.
2. In the `openModDrawer()` template, insert a separate element immediately before the `ym-hide-promo` toggle:

```html
<label class="ym-toggle-row">
  <span>Компактные карточки</span>
  <input type="checkbox" id="ym-compact-cards" />
</label>
```

3. In the panel creation block, register the handler once, next to the `ym-hide-promo` handler:

```js
document.getElementById('ym-compact-cards').addEventListener('change', (event) => {
  const config = loadModsConfig();
  config.compactCards = event.target.checked;
  saveModsConfig(config);
});
```

4. At the end of `openModDrawer()`, where the other toggles are restored, add `document.getElementById('ym-compact-cards').checked = !!cfg.compactCards;`.
5. In `applyMods(cfg)`, add this rule after `const rules = [];`:

```js
if (cfg.compactCards) {
  rules.push('#ym-mod-drawer .ym-acc .ym-acc-head { padding: 6px 12px; }');
}
```

Run `node --check src/bridge.js`, then `cargo run`. Enable the mode, close the panel, and restart the client. Check that the setting persists and that disabling the mode restores the original spacing. Rebuild the client after editing the JavaScript because Rust embeds this file in the executable.

### Add a mod with AI assistance

Create a branch with `git switch -c mod/compact-cards`. Open the project in an editor with an AI assistant and give it a specific task. For example:

> Read src/bridge.js. Add a toggle labeled «Компактные карточки» (Compact Cards) under «Инструменты и CSS» (Tools and CSS). Leave it off by default. When enabled, reduce the vertical padding of card headings to 6px. Use loadModsConfig, saveModsConfig, and applyMods. Preserve the setting across restarts. Do not change any other settings, the version, or the update behavior. Check the syntax, show the changes, and explain how to test both states.

Review `git diff` and verify the behavior in the app. If a mod needs Windows access, the command handler is in [src/main.rs](src/main.rs). For Discord, see [src/discord_rpc.rs](src/discord_rpc.rs). Do not share tokens or profile files with the AI assistant.

## Building on Windows

You need Rust with the `x86_64-pc-windows-gnu` target, MinGW-w64 with `gcc` and `windres` on your PATH, Node.js, and `tar.exe`. Run these PowerShell commands from the repository root.

**UI assets are not included in Git.** Copy `app.dat` from an installed version, or put the unpacked UI in the `app\` directory. To develop using the directory, remove `app.dat` from the repository root.

```powershell
rustup toolchain install stable-x86_64-pc-windows-gnu
rustup override set stable-x86_64-pc-windows-gnu
Get-Command gcc, windres, node, tar.exe
node --check src/bridge.js
cargo test
cargo run
```

To build the installer, run `build-release.bat`. If the `app\` directory exists, the script repackages it as `app.dat`. The output is `yandex-music.exe` and `YandexMusic-Setup.exe`.

### Publishing an update

Keep the versions in both `Cargo.toml` files, the `app.rc` and `setup/setup.rc` resources, and the installer code in sync. Build the project and test the installation. Publish a stable GitHub Release with a tag such as `v5.134.0`. Under **Assets**, attach the file named exactly `YandexMusic-Setup.exe`. Updates require the installer size and SHA-256 reported by GitHub. A link in the release notes or a source archive is not enough.

If you distribute a build from a fork, point [src/update.rs](src/update.rs) at your own repository first.
