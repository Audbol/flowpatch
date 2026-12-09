# Installing FlowPatch on each platform

Installers for every platform are attached to each release on GitHub (Releases page).
They are built automatically by `.github/workflows/build.yml` into a draft release, which stays private until it is published. Publishing it runs `.github/workflows/pages.yml`, which updates the browser demo at https://audbol.github.io/flowpatch/.
If one platform's build fails or GitHub has no build machine for it (this happens with macOS), the release is published without it;
re-running the failed job on the Actions tab later adds it to the same release.

| Platform | File | Notes |
|---|---|---|
| Windows 10/11 (x64) | `FlowPatch_<ver>_x64-setup.exe` (or `.msi`) | Per-user install, no admin needed. Not code-signed yet: if SmartScreen warns, choose **More info → Run anyway**. |
| macOS 11+ (Intel and Apple Silicon) | `FlowPatch_<ver>_universal.dmg` | Unsigned: see below. |
| Linux x64 (Ubuntu 22.04+, Debian 12+, Fedora) | `.deb`, `.rpm` or `.AppImage` | See "Linux permissions". |
| Raspberry Pi 4/5 (64-bit Raspberry Pi OS Bookworm) | `FlowPatch_<ver>_arm64.deb` | Desktop app; or run headless, below. |
| Android 8+ (phones and tablets) | `FlowPatch_android_app-universal-debug.apk` | Test build: see below. |
| Any browser (demo) | `FlowPatch_browser-demo.html` | Open it in a browser, or use it online at https://audbol.github.io/flowpatch/. Simulated devices only; it never touches a network. |

Every platform starts in **read-only mode** on a fresh install. Turn it off under **⚙ Options → Network settings…** when you are ready to make changes.

## macOS

The app is not yet signed with an Apple Developer certificate, so macOS blocks it on first launch.

1. Open the `.dmg` and drag **FlowPatch** to Applications.
2. In Applications, **right-click FlowPatch → Open**, then confirm **Open**. If macOS says the app "is damaged", run this once in Terminal:
   ```sh
   xattr -dr com.apple.quarantine /Applications/FlowPatch.app
   ```
3. When macOS asks to let FlowPatch **find devices on your local network**, choose **Allow**. Without that permission, no Dante devices are found. You can change it later under System Settings → Privacy & Security → Local Network.

## Linux (and Raspberry Pi desktop)

```sh
sudo apt install ./FlowPatch_<ver>_amd64.deb     # x64
sudo apt install ./FlowPatch_<ver>_arm64.deb     # Raspberry Pi / ARM64
```

**Linux permissions.** Linux only lets privileged programs open network ports below 1024. The Dante clock (PTP) uses ports 319 and 320, so without this step the leader/follower display stays empty. Discovery and routing work either way. Run once after installing or upgrading:

```sh
sudo setcap cap_net_bind_service=+ep "$(command -v flowpatch)"
```

If a firewall is enabled (`ufw`), allow the Dante control traffic from your Dante subnet, for example:

```sh
sudo ufw allow from 192.168.1.0/24 to any port 5353,319,320 proto udp
```

Raspberry Pi notes:
- Use the **64-bit** Raspberry Pi OS (Bookworm or newer). 32-bit is not built.
- Use the Pi's **wired Ethernet** port for Dante, not Wi-Fi.
- On a Pi, FlowPatch turns off WebKit's DMA-BUF renderer, which garbles the window on the Pi's GPU. If the window still shows smeared lines, start it from a terminal with `WEBKIT_DISABLE_COMPOSITING_MODE=1 flowpatch` and tell us whether that fixes it.
- On the official 7" touchscreen, the device list and Properties open from the ☰ and ⓘ buttons. Drag with one finger to pan and pinch to zoom.

## Raspberry Pi headless (control it from any browser)

A Pi can sit in the rack and serve FlowPatch to a laptop or tablet on the network. This uses the Node version and needs no desktop.

```sh
sudo apt install -y nodejs git
git clone https://github.com/Audbol/flowpatch.git ~/flowpatch
cd ~/flowpatch
node server.js --host=0.0.0.0 --read-only       # try it; open http://<pi-address>:8740
```

To start it automatically at boot, use the provided service file (edit the user and path inside first):

```sh
sudo cp docs/systemd/flowpatch.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now flowpatch
```

**Security:** headless mode has no login. Anyone who can reach port 8740 can change routing. Only expose it on a trusted control network, or keep `--read-only`.

## Android

- The APK is a **test build** (debug-signed). To install it, allow "Install unknown apps" for your browser or file manager. Each new build from a different build machine may need the previous version uninstalled first. A store-ready signed build needs a signing key; set that up before wider distribution.
- Connect the phone or tablet to a Wi-Fi network bridged to the Dante network. Discovery relies on multicast, which some Wi-Fi access points block or rate-limit. A wired network with a USB Ethernet adapter is the most reliable option.
- **Clock leader/follower roles are not available on Android:** Android apps cannot open ports below 1024, which PTP needs. Routing, discovery and everything else work.
- **Save / Export** writes to `Download/FlowPatch` on the device. **Open** uses Android's file picker.
- The layout is designed for tablets; phones work in landscape.

## Building it yourself

Desktop on any platform (needs Rust and Node 18+; Linux also needs `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`):

```sh
cd src-tauri
npx @tauri-apps/cli@2 build
```

Android (needs Android SDK + NDK, Java 17):

```sh
npm install --no-save @tauri-apps/cli@2      # the Gradle build runs `npm run tauri`
cd src-tauri
npx @tauri-apps/cli@2 android init --ci
bash ../scripts/android-prepare.sh      # multicast lock + network permissions
npx @tauri-apps/cli@2 android build --apk --debug
```
