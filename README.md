<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.png">
    <img src="docs/images/logo-light.png" alt="FlowPatch" width="440">
  </picture>
</p>

<p align="center">
  <b>Dante audio routing on a canvas.</b><br>
  Patch your Dante network by drawing wires between devices, watch levels and clock roles at a glance,<br>
  and plan changes offline before anything touches the network.
</p>

<p align="center">
  <a href="https://github.com/Audbol/flowpatch/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/Audbol/flowpatch?include_prereleases&label=release&color=2f6fb3"></a>
  <img alt="Windows, macOS, Linux, Raspberry Pi, Android" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Raspberry%20Pi%20%7C%20Android-4f8fd6">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-3cb498"></a>
</p>

<p align="center">
  <a href="https://audbol.github.io/flowpatch/"><b>Try the live demo in your browser</b></a> &nbsp;·&nbsp;
  <a href="https://github.com/Audbol/flowpatch/releases/latest"><b>Download</b></a>
</p>

![FlowPatch: six Dante devices wired on the canvas, with level meters, trunks and signal flags](docs/images/hero.png)

> [!WARNING]
> **FlowPatch is in beta.** Dante's control protocol is proprietary, so FlowPatch speaks it from community documentation, not from an Audinate specification. It is tested against its own device simulator, but not yet against a wide range of real hardware. Start in **read-only mode** (the default) or on a bench network, and read [Using it on a live network](#using-it-on-a-live-network) before you patch a show.

## Contents

- [What it does](#what-it-does)
- [Download](#download)
- [Quick start](#quick-start)
- [Screenshots](#screenshots)
- [Features](#features)
- [Using it on a live network](#using-it-on-a-live-network)
- [Run from source](#run-from-source)
- [How it is built](#how-it-is-built)
- [Help test the beta](#help-test-the-beta)
- [Upgrading from Patchbay or SignalFlow](#upgrading-from-patchbay-or-signalflow)
- [Licence, trademarks and thanks](#licence-trademarks-and-thanks)

## What it does

FlowPatch is an object-and-wire controller for [Dante](https://www.audinate.com/meet-dante/what-is-dante) audio networks. Each device is a block on a canvas. Its receive channels are nodes on the left edge and its transmit channels are nodes on the right. Dragging a wire from an output to an input creates a Dante subscription.

- **Patch by drawing.** Drag one wire, or select a range of nodes and wire many channels in order. A matrix view is there when a grid is quicker.
- **Live or offline.** In **Live** mode every wire goes to the network at once. In **Offline design** you edit freely, and **Send to network** shows every change for review before anything is applied.
- **Stays readable at scale.** Wires in sequence bundle into trunks, blocks can hide unconnected channels, signal flags replace long wires, and the expanded view puts two devices side by side with every channel.
- **Shows what's happening.** Level meters on every channel, clock leader and follower roles, a colour for each subscription's status, and a routing check that flags likely mistakes.
- **Sees AVB too (new, read-only).** Milan and other AVB devices show up next to your Dante devices in the desktop app, with their channels, stream connections and stream problems. FlowPatch doesn't change AVB connections yet.
- **Protects what matters.** Device and wire locks, confirmation mode, read-only mode and routing snapshots you can recall.
- **Runs where you need it.** Windows, macOS, Linux, Raspberry Pi (as a desktop app, or headless in a rack and used from any browser) and Android tablets.
- **Try it without hardware.** A built-in simulator has six virtual Dante devices with test signals and three Milan AVB devices, and the [browser demo](https://audbol.github.io/flowpatch/) needs no install at all.

## Download

Beta builds for every platform are on the **[Releases page](https://github.com/Audbol/flowpatch/releases)**.

| Platform | File | Notes |
|---|---|---|
| Windows 10/11 (x64) | `FlowPatch_<version>_x64-setup.exe` (or `.msi`) | Installs per user, no admin rights needed. The installer isn't code-signed yet, so SmartScreen may warn: **More info → Run anyway**. |
| macOS 11+ (Apple Silicon and Intel) | `FlowPatch_<version>_universal.dmg` | Not signed by Apple yet: **right-click → Open** the first time, and allow local-network access when asked. |
| Linux x64 | `.deb`, `.rpm` or `.AppImage` | One `setcap` command enables the clock display: see [Linux](docs/PLATFORMS.md#linux-and-raspberry-pi-desktop). |
| Raspberry Pi 4/5 (64-bit OS) | `FlowPatch_<version>_arm64.deb` or `.aarch64.rpm` | Or run it [headless](docs/PLATFORMS.md#raspberry-pi-headless-control-it-from-any-browser) and use it from any browser. |
| Android 8+ | `FlowPatch_android_app-universal-debug.apk` | Test build: allow "Install unknown apps". Clock roles aren't available on Android. |
| Any browser | `FlowPatch_browser-demo.html` | The demo: one file, simulated devices only, never touches a network. Or [try it online](https://audbol.github.io/flowpatch/). |

Setup details for each platform are in **[docs/PLATFORMS.md](docs/PLATFORMS.md)**.

## Quick start

1. **Install and open FlowPatch.** A fresh install starts in **read-only mode**: it shows the network but changes nothing on it.
2. **Pick the network.** Connect the computer to the Dante network (wired is best). Under **⚙ Options → Network settings…**, choose the network adapter that is on the Dante network. The app restarts.
3. **Place the devices.** They appear under **Network devices** on the left. Drag them onto the canvas, or click **Place all on canvas** and then **Arrange**.
4. **Route.** When you're ready to make changes, turn off read-only mode in Network settings. With **● Live** showing in the toolbar, drag from an output (right edge of a block) to an input (left edge of another).
5. **Or plan first.** Switch to **Offline design**, make your changes, then press **Send to network** to review and apply them.

No Dante hardware to hand? Turn on the **simulator** in Network settings, start the app with `--sim`, or [try the demo in your browser](https://audbol.github.io/flowpatch/).

FlowPatch starts in the **Basic** view, which keeps the everyday controls. Switch to **Advanced** in the toolbar for device settings, clock control, locks, flags, snapshots, pages and export.

## Screenshots

<table>
  <tr>
    <td width="50%"><a href="docs/images/dark.png"><img src="docs/images/dark.png" alt="Dark theme with one output's route traced"></a><br><sub><b>Dark theme.</b> Hovering an output traces its whole route and shows its level and every input it feeds.</sub></td>
    <td width="50%"><a href="docs/images/expanded.png"><img src="docs/images/expanded.png" alt="Expanded view of a stagebox and a console"></a><br><sub><b>Expanded view.</b> Two devices side by side with every channel. Connections to other devices show as labels.</sub></td>
  </tr>
  <tr>
    <td><a href="docs/images/send.png"><img src="docs/images/send.png" alt="Send design to network review"></a><br><sub><b>Offline design.</b> Send to network lists every receive channel that will change before anything is sent.</sub></td>
    <td><a href="docs/images/matrix.png"><img src="docs/images/matrix.png" alt="Matrix view"></a><br><sub><b>Matrix.</b> Transmitters across the top, receivers down the side; device groups collapse.</sub></td>
  </tr>
  <tr>
    <td><a href="docs/images/props.png"><img src="docs/images/props.png" alt="Advanced view with device properties"></a><br><sub><b>Advanced view.</b> Device settings, clock role, Identify and the simulator's test signal. A selected device's outgoing wires turn orange and incoming wires teal.</sub></td>
    <td><a href="docs/images/clock.png"><img src="docs/images/clock.png" alt="Clock status table"></a><br><sub><b>Clock status.</b> Leader and followers from listening to PTP, and Dante's Preferred Leader.</sub></td>
  </tr>
  <tr>
    <td><a href="docs/images/options.png"><img src="docs/images/options.png" alt="Options dialog"></a><br><sub><b>Options.</b> Trunk size, arrowheads, grid and snap, mouse wheel, meter peak hold, routing checks, start-up mode and theme.</sub></td>
    <td align="center"><a href="docs/images/mobile.png"><img src="docs/images/mobile.png" alt="FlowPatch on a phone-sized screen" height="300"></a><br><sub><b>Small screens.</b> On phones and tablets the side panels become drawers; pinch to zoom.</sub></td>
  </tr>
</table>

## Features

Click a group to open it.

<details>
<summary><b>Wiring and views</b>: canvas, live and offline, matrix, expanded view, pages</summary>

| Feature | How it works |
|---|---|
| **Canvas** | Drag devices from the device list onto the canvas. Drag from an output node to an input node to wire them. Shift-click nodes to select a range, then drag one of them to wire many channels in order. |
| **Box-select nodes** | Drag a box across a column of nodes to select them, as in Tesira, then drag one of them onto a target to wire them all in order. Shift adds to the selection. A box that fully contains a block selects the block instead. |
| **Live mode** | Every wire you add or delete is sent to the network immediately. Wire colours show subscription status: blue means connected, dashed amber means unresolved or in progress, red means error, grey means the device is offline. |
| **Offline design** | Edit freely without touching the network. **Send to network** compares the design with the network and lets you review every receive-channel change before it is applied. **Retrieve** loads the current network routing into the design. |
| **Matrix** | A grid view with transmitters across the top and receivers down the side. You can collapse devices and filter channels. |
| **Expanded view** | Click one device, Ctrl-click another, then press **⤢ Expand** in the toolbar (or use the button in Properties, or right-click either block). The two devices are shown side by side, large, with every channel: the sender on the left and the receiver on the right (**⇄ Swap** changes sides). Only the wires between them are drawn, level from output to input (their flags too, as wires). Connections to other devices show as labels at the edge. Wire, disconnect, lock and undo work as usual. The blocks don't move, and **Esc** or **✕ Close** returns to the page as it was. |
| **Pages** | A design can have several canvas pages (tabs under the canvas). All pages share one routing table. A wire whose other end is on another page is drawn as a label such as `FOH-CONSOLE · 3 (Page 2)`. Click the label to jump to that device. Right-click a tab to rename, move or delete it. |
| **Arrange** | **Arrange** puts output-only devices on the left, devices with inputs and outputs in the middle and input-only devices on the right. Each column runs from the fewest channels to the most. Locked devices stay put. |
| **Copy, paste, align** | Ctrl+C, Ctrl+V and Ctrl+D work on canvas objects. Paste works across pages, and a device that is already on the target page is skipped. **More ▾** and the right-click menu offer align (edges and centres) and distribute for multiple selected objects. |
| **Other** | Undo and redo, right-click menus, "Wire 1:1 from…" bulk patching, zoom and pan, and an event log. |

</details>

<details>
<summary><b>Keeping big systems readable</b>: trunks, collapsing, split blocks, signal flags, labels, colours</summary>

| Feature | How it works |
|---|---|
| **Wire bundles** | When 4 or more wires (the number is set under **⚙ Options**) run in sequence between the same two devices (output n ➜ input m, n+1 ➜ m+1, …), they are drawn as one thick trunk with a channel count, fanning out to each node at both ends, like a multicore. Wires out of sequence, such as 4 ➜ 5 and 5 ➜ 4, are split off and drawn on their own, a little heavier, so they stand out; a gap or jump starts a new trunk. Each trunk is labelled with the channels it carries where it leaves and arrives (e.g. `Mic 1–8` and `In 1–8`). The trunk and its count turn amber or red if any of its wires has a problem (e.g. `16 · 2 ⚠`). Hover the count for the full list. **Hover a node** to trace its wire's whole route through the bundle while every other wire fades. Click a trunk to show its wires separately (spread so they don't cross), and click the dashed count badge to bundle them again. Right-click a trunk to lock, unlock or disconnect all its wires. **More ▾ → Draw every wire separately** turns bundling off for the design. |
| **Collapsible blocks** | The ▾ button on a device header hides every channel that has no connection. Click it again (▸) to show all channels. |
| **Split inputs and outputs** | Right-click a device that has both and choose **⇹ Split into inputs and outputs**. Its block becomes two: the outputs where the block was, and the inputs in a block beside it. Both halves are the same device, with the same colour, label and wiring, and each can be moved, collapsed or shown with wires as labels on its own, or placed on another page. **Arrange** puts the outputs half with the output-only devices on the left and the inputs half with the input-only devices on the right. Labels and **Go to** jump to the half that has that end of the wire. The expanded view shows a split device whole. Right-click either half → **Join inputs and outputs in one block** to put it back where you clicked. |
| **Signal flags** | Like signal names in Q-SYS: right-click a wire and choose **⚑ Show as flag…** to replace it with a labelled flag at the output and at the input, so two devices are connected without a line across the page. The flag takes the output's canvas label or channel name, or a name you type (flag names are unique). To connect more inputs to the same flag, drag from the output's flag onto an input, drag an input onto any flag, or right-click inputs and choose **⚑ Connect to flag…**. The output's flag shows how many inputs use it (`Lead Vox ×3`). Hover a flag to light up every flag of that signal; double-click an input's flag to jump to its source. Right-click a trunk or an output to turn all its wires into flags, an output to add a flag before anything uses it, and a flag to edit its name and colour, show it as a wire again or remove it. When the last input using a flag is disconnected or re-patched in FlowPatch, the flag goes with it; undo brings both back. Flags change only how a connection is drawn; routing is the same. They are saved in the design file and follow device and channel renames. |
| **Wires as labels** | Right-click a device and choose "Show wires as labels" to replace its wires with labels at both ends, like off-page connectors. This keeps busy pages readable. |
| **Wire direction** | Arrowheads show signal flow into each input. Hover a wire to see **FROM** output → **TO** input and its status; hover a node to see what feeds it or everything it feeds. With a device selected, its outgoing wires turn orange and its incoming wires teal. |
| **Device colours** | Each device gets a colour from a palette, preferring colours not yet used. Its block header and every wire it sends take that colour. Change it in Properties (swatches or any colour). **More ▾** can shuffle the colours or switch back to plain wires. Wires with a problem keep their status colour. |
| **Channel canvas labels** | Double-click a node, or type in the label box next to a channel in Properties, to give that input or output a canvas label (shown in italics on the canvas and in the matrix). Like a device's canvas label, it changes only the design, never the device. |
| **Annotations** | Text labels and group boxes. Moving a group box moves everything inside it. |

</details>

<details>
<summary><b>Monitoring</b>: level meters, clock roles, routing check</summary>

| Feature | How it works |
|---|---|
| **Level meters** | **▮ Meters** shows a level bar under every channel (−60 to 0 dBFS; amber above −18, red above −6), animated like a hardware meter: instant rise, smooth fall and a peak tick that holds for 1.5 s (set in Options; 3 s at clip). Hover a pin to read the level and peak in dBFS, and how long ago the device last sent levels. On a real network FlowPatch only *listens*: Dante devices that broadcast per-channel "signal presence" in their heartbeat (224.0.0.233, UDP 8708) show levels; others stay empty. This is **experimental** until verified on more hardware. |
| **Clock leader and followers** | FlowPatch listens (it never sends) to the PTP clock messages Dante devices use to elect their leader. The toolbar chip shows the current **Clock leader** and ★ if it is a preferred leader. Each block and list entry shows a LEADER or FOLLOWER badge, and Properties has a Clock section. If more than one device is leading, the chip turns red, which usually means the network is split. Click the chip for a clock table. AES67 (PTPv2) roles are shown too. |
| **Routing check** | The **Routing check** list on the left flags things worth a second look: wires the network reports a problem with (grouped per device pair, e.g. "12 wires FOH-CONSOLE ➜ DSP-CORE: No receive"), locked wires that were changed, wires out of sequence (e.g. Mic 4 ➜ In 5 when the rest run 1:1), and one output feeding several inputs of the same device. Click an entry to jump to that wire. Click ✓ to mark one as intended; that is saved with the design. |
| **Simulated signal** | In the simulator (and the browser demo), select a simulated device to choose what its outputs play: a varied demo mix, music, speech, a steady tone, pink noise or silence, at a level from −60 to 0 dBFS. Right-click an output to give it its own signal. Inputs wired to an output show the same level, so you can follow a signal through the routing. |

</details>

<details>
<summary><b>Safety</b>: read-only mode, confirmation, locks, snapshots</summary>

| Feature | How it works |
|---|---|
| **Read-only mode** | A fresh install starts read-only: FlowPatch shows the network but blocks every write (Identify, which only flashes a device's LEDs, still works). Turn it off under **⚙ Options → Network settings…**, or force it on with `--read-only`. |
| **Basic and Advanced view** | **Basic** (the default) keeps the everyday controls: devices, canvas and matrix wiring, Live and Offline with Send to network, undo, open and save, zoom, Arrange, Expanded view, meters, the routing check, Identify and canvas labels. **Advanced** adds device settings and Reboot, the clock-leader controls, renaming on the network, locks, flags and snapshots, confirmation mode, pages, annotations, align, export and print, and the event log. Locks, flags and other settings made in Advanced still apply in Basic. |
| **Confirmation mode** | The **✔ Confirm** toolbar button makes every live routing change (canvas, matrix, disconnect, undo) show a review first: source → destination, and what each input is fed by now. Nothing is sent until you confirm. |
| **Device locks** | Right-click a device (or Properties → **Lock device**) to lock it. A locked device's inputs cannot be re-routed or disconnected from anywhere in FlowPatch, it cannot be renamed, and its block cannot be moved or removed. This is a FlowPatch lock, not Dante's PIN device lock. |
| **Wire locks** | Right-click a wire (or select it and press **L**) to lock it. A locked wire shows a padlock near its input and can't be deleted or given another source until you unlock it. If a locked input is changed outside FlowPatch, its padlock turns red; right-click the input to **Restore locked source** or unlock it. |
| **Routing snapshots** | **Save snapshot…** stores which source feeds every receive channel, for all devices in the design or only this page's devices. Clicking a snapshot shows a review of every channel that would change. In Live mode, confirming sends those changes to the network. In Offline mode, it loads them into the design. |
| **Scope of Send** | Send only changes receive channels on devices that are **placed in the design and online**. Receivers on devices that are not in the design are left alone. |

</details>

<details>
<summary><b>Device control</b>: sample rate, encoding, latency, Identify, Reboot, renaming, Preferred Leader</summary>

| Feature | How it works |
|---|---|
| **Device settings** | Properties → **Device settings** changes a device's **sample rate** (44.1–192 kHz), **encoding** (16/24/32-bit PCM) and **latency** (0.15–5 ms), after a confirmation that names any connected device running at another sample rate. FlowPatch then waits for the device to announce the new value and says whether it did. **Identify** flashes the device's LEDs and its block on the canvas. **Reboot…** restarts the device after a confirmation. These commands are **experimental** on real hardware. |
| **Renaming** | Devices and their transmit and receive channels can be renamed on the network, and FlowPatch offers to re-point existing subscriptions to the new names. |
| **Choosing the clock leader** | In the clock table or a device's Properties, **★ Make leader** sets Dante's *Preferred Leader* on that device and clears it on any other device that has it, after a confirmation. FlowPatch reads the setting back to confirm it. **Experimental** on real hardware. |
| **Diagnostics** | Each device's Properties panel shows control-protocol health: requests, timeouts, round-trip time and the last error. **Export diagnostics…** saves a JSON bundle with the event log and the recent packet capture. |

</details>

<details>
<summary><b>AVB and Milan</b> (new, read-only): devices, streams, connections, stream problems</summary>

| Feature | How it works |
|---|---|
| **Discovery** | Turn on **Discover AVB and Milan devices** under **⚙ Options → Network settings…** in the desktop app (Windows, macOS, Linux), or start it with `--avb`. FlowPatch finds AVB devices with IEEE 1722.1 (AVDECC) and reads each one's name, maker, model, firmware, input and output channels, streams and channel mappings. Their blocks carry an **AVB** or **AVB · MILAN** badge. |
| **Connections** | Each device reports which talker stream feeds each of its input streams, and its channel mappings say which talker channel arrives on which input, so AVB connections are drawn as wires, like Dante subscriptions. Changes made by another controller show up within seconds. |
| **Stream problems** | A wire turns amber or red, and the routing check lists it, when the talker has gone, the stream has no bandwidth reservation (with the reason Milan devices give, such as a switch port on the way that isn't AVB-capable), the stream formats differ, or a stream channel carries nothing on the talker. The routing check also warns when AVB devices follow different gPTP grandmasters. |
| **Properties** | Entity ID, MAC address, firmware, serial number, Milan support, the gPTP grandmaster, and every input and output stream with its format, channels, talker or number of listeners, and state. |
| **Read-only for now** | FlowPatch doesn't connect or disconnect AVB streams, change mappings, or rename or configure AVB devices yet: wiring to or from an AVB device is refused with a message. Use your AVB controller (such as Hive) for those. Dante and AVB can't carry audio to each other without a bridge device. |
| **Requirements** | AVB runs directly on Ethernet rather than IP, so FlowPatch needs raw network access: **Npcap** on Windows (from [npcap.com](https://npcap.com), installed separately), libpcap on macOS and Linux. See [Platforms: AVB](docs/PLATFORMS.md#avb-and-milan). Not available on Android or in the browser version. |

</details>

<details>
<summary><b>Files, export and preferences</b></summary>

| Feature | How it works |
|---|---|
| **Design files** | Save and open `.fpd.json` files. They cache channel lists, so a design opens even when the devices are not on the network. Opening a file always switches to Offline mode, so a file never overwrites the network without your review. |
| **Export and print** | **More ▾ → Export page as SVG** saves the current page as a standalone vector drawing. **Print page** (Ctrl+P) prints the page fitted to landscape paper; choose "Save as PDF" in the print dialog to get a PDF. |
| **Options** | **⚙ Options** collects this computer's preferences: how many wires in sequence make a trunk (2–8, default 4), arrowheads, trace on hover, clock badges, whether new blocks show all channels or only connected ones, the grid and snap to grid, whether the mouse wheel zooms or scrolls, meter peak hold, which routing checks run, whether FlowPatch starts in the mode used last or always offline, confirmation mode, theme and view. A separate section changes the open design's wire colours and bundling. |
| **Dark mode** | The theme button cycles **Auto** (follows the system), **Light** and **Dark**. SVG exports and printouts always use the light theme. |

**Shortcuts:** Ctrl+S, Ctrl+O, Ctrl+Z, Ctrl+Y, Ctrl+A, Ctrl+C, Ctrl+V, Ctrl+D, Ctrl+P, Ctrl+PgUp/PgDn (switch page), Del, L (lock or unlock the selected wire), F (fit), Esc. Space+drag or middle-drag pans the canvas.

</details>

For what Audinate's Dante Controller can do that FlowPatch can't yet, see **[docs/DANTE-CONTROLLER-GAPS.md](docs/DANTE-CONTROLLER-GAPS.md)**.

## Using it on a live network

Read this before using FlowPatch on a show network.

- **The protocol is reverse-engineered.** Dante's control protocol is proprietary. FlowPatch implements the packet layouts the open-source community has documented for discovery (`_netaudio-arc._udp` mDNS), reading channel counts and names, reading subscriptions, and adding or removing subscriptions. It is **not** an Audinate specification, and so far it has been tested against synthetic packets and the built-in simulator rather than a wide range of hardware.
- **Some commands are experimental.** Device and channel renaming, sample rate, encoding, latency, Identify, Reboot and Preferred Leader use layouts inferred from community work and have not been verified on hardware here. Try them on a spare device first. If a device rejects a request, its reply code appears in the event log and in diagnostics.
- **Not implemented:** pull-up/down, factory reset, network (IP) settings, redundant (secondary) networks, AES67 configuration and Dante Domain Manager. Canvas labels change the design, never the device.
- **AVB support is new and only reads.** It follows IEEE 1722.1 and Milan and is tested against simulated AVB devices, but not yet against real AVB hardware. It sends discovery, descriptor reads and stream-state queries only, never connection changes.
- **Start safe.** Use read-only mode or a bench network first. If parsing fails on a particular device, it still shows up, with generic channel names.
- **The headless server has no login.** Anyone who can reach its port can change routing, so only expose it on a trusted control network, or run it with `--read-only`.

## Run from source

### Desktop app (Rust + Tauri)

The desktop app is the main way to run FlowPatch. You need Rust and Node 18 or newer (for the Tauri CLI); on Windows, Rust's MSVC toolchain; on Linux, `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`.

```sh
cd src-tauri
cargo test
npx @tauri-apps/cli@2 build    # installers land in target/release/bundle/
```

- **Command-line options:** `FlowPatch --sim` (add the simulator), `--no-dante` (no real network), `--avb` (discover AVB devices), `--read-only`, `--iface=<ip or adapter name>`.
- **Settings** are stored in the app's data folder, e.g. `%APPDATA%\app.patchbay.controller\settings.json` on Windows.
- If the Windows linker fails with `LNK1104` because the checkout path is very long, point the build at a short folder in `src-tauri/.cargo/config.toml` (git-ignored, since it is machine-specific):

  ```toml
  [build]
  target-dir = "C:/flowpatch-target"
  ```

Android builds are covered in [docs/PLATFORMS.md](docs/PLATFORMS.md#building-it-yourself).

### Browser version (Node)

The original Node server still works and needs no dependencies, only Node 18 or newer.

```sh
node server.js --sim --no-dante   # simulator only, no hardware needed
node server.js                    # live Dante network
node server.js --sim              # both together
node server.js --iface=192.168.1.20 --port=8740
```

Then open http://127.0.0.1:8740. Add `--host=0.0.0.0` to reach it from other machines. The server only answers requests addressed to an IP address, `localhost`, a single-label name or a local domain (`.local`, `.lan`, `.home.arpa`, `.internal`), and only accepts changes from its own page, so other websites open in your browser can't reach it. If you reach it under another name, add `--allow-host=<name>` (comma-separated for several).

### Tests and the demo

```sh
npm test                          # protocol, flag and design-model tests (Node)
cd src-tauri && cargo test        # Rust backend tests
node tools/build-standalone.js    # builds dist/flowpatch-demo.html, the single-file browser demo
```

## How it is built

The desktop app's backend is written in Rust (`src-tauri/`): mDNS discovery, the Dante ARC control protocol, the PTP clock listener, level-meter heartbeats, the AVB (IEEE 1722.1) controller, the device simulator and the routing engine. The UI in `public/` is plain JavaScript and SVG with no framework, and it runs unchanged in the system web view (WebView2 on Windows, WebKit on macOS and Linux, the system WebView on Android), in any browser served by the Node server, and in the single-file demo. Mouse, touch and pen all work; on narrow screens the side panels become drawers.

```
src-tauri/src/          Rust desktop backend: protocol, mDNS, Dante driver, clock, meters, settings, AVB (avdecc.rs, avb.rs), simulator
public/                 UI: canvas.js, matrix.js, state.js, app.js, tauri-bridge.js
server.js               Node HTTP + SSE server (browser version and headless Raspberry Pi)
lib/                    Node backend: mdns.js, dante-protocol.js, dante-driver.js, dante-settings.js, sim-driver.js, …
test/                   Node tests (protocol packets, flags, design model)
tools/build-standalone.js   builds the single-file browser demo
.github/workflows/      on each version tag: builds installers for every platform and publishes the demo site
```

## Help test the beta

Bug reports from real Dante hardware are the most useful thing right now.

- **Testing on hardware:** [docs/REAL-NETWORK-TEST.md](docs/REAL-NETWORK-TEST.md) is a step-by-step test plan, from read-only checks to routing and device settings.
- **Reporting a problem:** open an [issue](https://github.com/Audbol/flowpatch/issues) with your platform, FlowPatch version and the devices involved (model and firmware). **⚙ Options → Network settings… → Export diagnostics…** saves a JSON file with the event log and recent control packets that makes protocol problems much easier to fix. It contains device names and IP addresses (no audio), so look it over before attaching it to a public issue.

## Upgrading from Patchbay or SignalFlow

FlowPatch was called **Patchbay** up to version 0.5.2, and version 0.14.0 was briefly released as **SignalFlow**. Designs (`.pbd.json`, `.sfd.json`) and settings from both carry over. The installers put FlowPatch next to the old app instead of replacing it, so uninstall the old one afterwards, leaving **Delete the application data** unticked.

## Licence, trademarks and thanks

FlowPatch is released under the [MIT licence](LICENSE).

Dante is a trademark of Audinate Pty Ltd. FlowPatch is an independent project and is not affiliated with, endorsed by or supported by Audinate. Q-SYS and Tesira, mentioned for comparison, are trademarks of their owners.

Much of what is publicly known about Dante's control protocol comes from the open-source [netaudio](https://github.com/chris-ritsen/network-audio-controller) project, whose packet layouts FlowPatch's device settings, Preferred Leader and level meters are based on. Thank you.
