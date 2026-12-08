# FlowPatch: a Dante routing designer

FlowPatch is an object-and-wire controller for Dante audio networks. Each device is a block on a canvas. Its receive channels are input nodes on the left edge and its transmit channels are output nodes on the right. Dragging a wire from an output to an input creates a Dante subscription.

FlowPatch was called **Patchbay** up to version 0.5.2. Designs (`.pbd.json`) and settings from Patchbay carry over. The desktop installers put FlowPatch next to the old app instead of replacing it, so uninstall Patchbay afterwards.

Version 0.14.0 was briefly released as **SignalFlow**. Its designs (`.sfd.json`) and settings carry over to FlowPatch 0.14.1 and later. If you installed it, uninstall SignalFlow afterwards and leave **Delete the application data** unticked: both names keep their settings in the same place.

For what Audinate's Dante Controller can do that FlowPatch can't yet, see **[docs/DANTE-CONTROLLER-GAPS.md](docs/DANTE-CONTROLLER-GAPS.md)**.

## Platforms

FlowPatch runs on **Windows, macOS, Linux, Raspberry Pi and Android**. A Raspberry Pi can also run headless and serve the UI to any browser. See **[docs/PLATFORMS.md](docs/PLATFORMS.md)** for installers and per-platform setup. Installers for every platform are built by GitHub Actions and attached to each release.

## Desktop app (Rust + Tauri)

The desktop app is the main way to run FlowPatch. Its backend is written in Rust (`src-tauri/`): mDNS discovery, the Dante ARC protocol, the clock (PTP) listener, the device simulator and the routing engine. The canvas UI in `public/` runs in the system web view: WebView2 on Windows, WebKit on macOS and Linux, and the system WebView on Android. Mouse, touch and pen all work; on narrow screens the side panels become drawers.

- **Install:** run the `FlowPatch_<version>_x64-setup.exe` installer from the repository's Releases page. It installs per-user, with no admin rights needed. A fresh install starts in read-only mode.
- **Network settings:** **⚙ Options → Network settings…** picks the Dante network interface and turns the simulator on or off. The app restarts to apply them. Settings are stored in `%APPDATA%\app.patchbay.controller\settings.json`.
- **Command-line overrides:** `FlowPatch.exe --sim`, `--no-dante`, `--read-only`, `--iface=<ip or adapter name>`.
- **Save and Open** use native Windows file dialogs.

Build it yourself (needs Rust with MSVC and Node, for the Tauri CLI):

```powershell
cd src-tauri
cargo test
npx @tauri-apps/cli@2 build    # installers land in the target folder under release\bundle\
```

If the Windows linker fails with LNK1104 because the checkout path is very long, point the build at a short folder. Create `src-tauri/.cargo/config.toml` (it is git-ignored, since it is machine-specific):

```toml
[build]
target-dir = "C:/flowpatch-target"
```

Testing on real hardware: follow [docs/REAL-NETWORK-TEST.md](docs/REAL-NETWORK-TEST.md).

## Browser version (Node)

The original Node server still works and needs no dependencies, only Node 18 or newer.

```powershell
node server.js --sim --no-dante   # simulator only, no hardware needed
node server.js                    # live Dante network
node server.js --sim              # both together
node server.js --iface=192.168.1.20 --port=8740
```

Then open http://127.0.0.1:8740. Add `--host=0.0.0.0` to reach it from other machines.
The server only answers requests addressed to an IP address, `localhost`, a single-label name or a local domain (`.local`, `.lan`, `.home.arpa`, `.internal`), and only takes changes from its own page. This stops other websites open in your browser from reaching it. If you reach it under another name, add `--allow-host=<name>` (comma-separated for several).

## Features

| | |
|---|---|
| **Basic and Advanced view** | The **Basic / Advanced** switch in the toolbar. FlowPatch starts in **Basic**, which keeps the everyday controls: devices, canvas and matrix wiring, Live and Offline with Send to network, undo, open and save, zoom, Arrange, Expanded view, meters, the routing check, Identify and canvas labels. **Advanced** adds device settings (sample rate, encoding, latency) and Reboot, the clock-leader controls, renaming devices and channels on the network, creating and editing locks, flags and snapshots, confirmation mode, pages, annotations, align, export and print, and the event log. Locks, flags and other settings made in Advanced still apply in Basic: a locked wire stays locked and a flag is still drawn as a flag. The choice is remembered on this computer, not in the design file. |
| **Options** | **⚙ Options** in the toolbar collects this computer's preferences, which apply at once and are remembered on this computer: how many wires in sequence make a **trunk** (2–8, default 4), **arrowheads**, **trace on hover**, **clock badges**, whether **new blocks** show all channels or only connected ones, the **grid** and **snap to grid**, whether the **mouse wheel** zooms or scrolls (Ctrl + wheel zooms), how long the meters' **peak hold** lasts (or no peak tick), which **routing checks** run, whether FlowPatch **starts in** the mode used last or always offline, confirmation mode, theme and Basic/Advanced view. A separate section changes the open design's wire colours and bundling (saved in the design file), and in the desktop app **Network settings…** is there too. **Reset options to their defaults** puts this computer's options back. |
| **Canvas** | Drag devices from the Object Browser onto the canvas. Drag from an output node to an input node to wire them. Shift-click nodes to select a range, then drag one of them to wire many channels in order. |
| **Live mode** | Every wire you add or delete is sent to the network immediately. Wire colours show subscription status: blue means connected, dashed amber means unresolved or in progress, red means error, grey means the device is offline. |
| **Offline design** | Edit freely without touching the network. **Send to network** compares the design with the network and lets you review every receive-channel change before it is applied. **Retrieve** loads the current network routing into the design. |
| **Matrix** | A grid view with transmitters across the top and receivers down the side. You can collapse devices and filter channels. |
| **Design files** | Save and open `.fpd.json` files. They cache channel lists, so a design opens even when the devices are not on the network. Opening a file always switches to Offline mode, so a file never overwrites the network without your review. |
| **Pages** | A design can have several canvas pages (tabs under the canvas). All pages share one routing table. A wire whose other end is on another page is drawn as a label such as `FOH-CONSOLE · 3 (Page 2)`. Click the label to jump to that device. Right-click a tab to rename, move or delete it. |
| **Collapsible blocks** | The ▾ button on a device header hides every channel that has no connection. Click it again (▸) to show all channels. |
| **Split inputs and outputs** | Right-click a device that has both and choose **⇹ Split into inputs and outputs**. Its block becomes two: the outputs where the block was, and the inputs in a block beside it. Both halves are the same device, with the same colour, label and wiring, and each can be moved, collapsed or shown with wires as labels on its own, or placed on another page. **Arrange** puts the outputs half with the output-only devices on the left and the inputs half with the input-only devices on the right. Labels and **Go to** jump to the half that has that end of the wire. The expanded view shows a split device whole. Right-click either half → **Join inputs and outputs in one block** to put it back where you clicked. Available in Basic and Advanced. |
| **Wires as labels** | Right-click a device and choose "Show wires as labels" to replace its wires with labels at both ends, like off-page connectors. This keeps busy pages readable. |
| **Wire bundles** | When 4 or more wires (the number is set under **⚙ Options**) run in sequence between the same two devices (output n ➜ input m, n+1 ➜ m+1, …), they are drawn as one thick trunk with a channel count, fanning out to each node at both ends (like a multicore). Wires out of sequence, such as 4 ➜ 5 and 5 ➜ 4, are split off and drawn on their own, a little heavier, so they stand out; a gap or jump starts a new trunk. Each trunk is labelled with the channels it carries where it leaves and arrives (e.g. `Mic 1–8` and `In 1–8`). The trunk and its count turn amber or red if any of its wires has a problem (e.g. `16 · 2 ⚠`). Hover the count for the full list. **Hover a node** to trace its wire's whole route through the bundle while every other wire fades. Click a trunk to show its wires separately (spread so they don't cross), and click the dashed count badge to bundle them again. Right-click a trunk to lock, unlock or disconnect all its wires. **More ▾ → Draw every wire separately** turns bundling off for the design. |
| **Signal flags** | Like signal names in Q-SYS: right-click a wire and choose **⚑ Show as flag…** to replace it with a labelled flag at the output and at the input, so two devices are connected without a line across the page. The flag takes the output's canvas label or channel name, or a name you type (flag names are unique). To connect more inputs to the same flag, drag from the output's flag onto an input, drag an input onto any flag, or right-click inputs and choose **⚑ Connect to flag…**. The output's flag shows how many inputs use it (`Lead Vox ×3`). Hover a flag to light up every flag of that signal; double-click an input's flag to jump to its source. Right-click a trunk or an output to turn all its wires into flags, an output to add a flag before anything uses it, and a flag to edit its name and colour, show it as a wire again or remove it. A flag takes its source device's colour, like its wires; **Edit flag…** can give it a colour of its own (**A** goes back to automatic). When the last input using a flag is disconnected or patched to another source in FlowPatch (canvas, matrix, snapshot recall, Retrieve), the flag goes with it; undo brings both back. A flag added to an output before anything uses it is drawn dashed and stays until you use it. Flags change only how a connection is drawn; routing is the same. They are saved in the design file, follow device and channel renames, and are left out of the out-of-sequence check. |
| **Expanded view** | Click one device, Ctrl-click another, then press **⤢ Expand** in the toolbar (or use the button in Properties, or right-click either block). The two devices are shown side by side, large, with every channel: the sender on the left and the receiver on the right (**⇄ Swap** changes sides). Only the wires between them are drawn, level from output to input (their flags too, as wires). Connections to other devices show as labels at the edge. Wire, disconnect, lock and undo work as usual. The blocks don't move, and **Esc** or **✕ Close** returns to the page as it was. |
| **Routing check** | The **Routing check** list on the left flags things worth a second look in the devices placed in the design: wires the network reports a problem with (grouped per device pair, e.g. "12 wires FOH-CONSOLE ➜ DSP-CORE: No receive"), locked wires that were changed, wires out of sequence (e.g. Mic 4 ➜ In 5 when the rest run 1:1), and one output feeding several inputs of the same device. The count turns red or amber. Click an entry to jump to that wire. Click ✓ to mark one as intended; that is saved with the design, and "Show … marked as intended" brings them back. |
| **Copy / paste / align** | Ctrl+C, Ctrl+V and Ctrl+D work on canvas objects. Paste works across pages, and a device that is already on the target page is skipped. **More ▾** and the right-click menu offer align (edges and centers) and distribute for multiple selected objects. |
| **Export and print** | **More ▾ → Export page as SVG** saves the current page as a standalone vector drawing. **Print page** (Ctrl+P) prints the page fitted to landscape paper; choose "Save as PDF" in the print dialog to get a PDF. |
| **Routing snapshots** | **Save snapshot…** stores which source feeds every receive channel, for all devices in the design or only this page's devices. Clicking a snapshot shows a review of every channel that would change. In Live mode, confirming sends those changes to the network. In Offline mode, it loads them into the design. The ⋯ menu offers update, rename and delete. Snapshots are saved in the design file. |
| **Clock leader / followers** | FlowPatch listens (only listens, it never sends) to the PTP clock messages Dante devices use to elect their leader. The toolbar chip shows the current **Clock leader** and ★ if it is a preferred leader. Each device block and list entry shows a LEADER or FOLLOWER badge, and Properties has a Clock section. If more than one device is leading, the chip turns red, which usually means the network is split. Click the chip for a clock table. AES67 (PTPv2) roles are shown too. |
| **Choosing the clock leader** | In the clock table (click the chip) or a device's Properties, **★ Make leader** sets Dante's *Preferred Leader* on that device and clears it on any other device that has it, after a confirmation. **Clear** removes it. FlowPatch reads the setting back to confirm it. On real Dante hardware this is **experimental**: the command layout comes from the open-source netaudio project and has not been verified here yet. |
| **Confirmation mode** | The **✔ Confirm** toolbar button makes every live routing change (canvas, matrix, disconnect, undo) show a review first: source → destination, and what each input is fed by now. Nothing is sent until you confirm. The setting is remembered. |
| **Wire direction** | Arrowheads show signal flow into each input. Hover a wire to see **FROM** output → **TO** input and its status; hover a node to see what feeds it or everything it feeds. With a device selected, its outgoing wires turn orange and its incoming wires teal. |
| **Device locks** | Right-click a device (or Properties → **Lock device**) to lock it. A locked device's inputs cannot be re-routed or disconnected from anywhere (canvas, matrix, Send, snapshot recall, undo), it cannot be renamed, and its block cannot be moved or removed. Locks are saved in the design file. This is a FlowPatch lock, not Dante's PIN device lock. |
| **Wire locks** | Right-click a wire (or select it and press **L**, or Properties → **Lock wire**) to lock it. A locked wire shows a padlock near its input. It can't be deleted, and its input can't be given another source, from anywhere in FlowPatch (canvas, matrix, Send, snapshot recall, undo) until you unlock it. Right-click nodes to lock or unlock all their wires, or a device to lock its input wires. If a locked input is changed outside FlowPatch, its padlock turns red; right-click the input to **Restore locked source** or unlock it. Locks are saved in the design file. |
| **Arrange** | **Arrange** puts output-only devices on the left, devices with inputs and outputs in the middle and input-only devices on the right. Each column runs from the fewest channels to the most. Locked devices stay put. |
| **Channel canvas labels** | Double-click a node, or type in the label box next to a channel in Properties, to give that input or output a canvas label (shown in italics on the canvas and in the matrix). Like a device's canvas label, it changes only the design, never the device. |
| **Box-select nodes** | Drag a box across a column of nodes to select them, as in Tesira, then drag one of them onto a target to wire them all in order. Shift adds to the selection. A box that fully contains a block selects the block instead. |
| **Device colours** | Each device gets a colour from a palette, randomly, preferring colours not yet used. Its block header and every wire it sends take that colour. Change it in Properties (swatches or any colour). **More ▾** can shuffle the colours or switch back to plain wires. Wires with a problem keep their status colour. |
| **Level meters** | **▮ Meters** shows a level bar under every channel (−60 to 0 dBFS; amber above −18, red above −6). Levels are pushed to the screen about 25 times a second and animated like a hardware meter: instant rise, smooth fall, and a peak tick that holds for 1.5 s (3 s at clip). Hover a pin to read the level and peak in dBFS, and how long ago the device last sent levels. The simulator makes up levels. On a real network, FlowPatch only *listens*: Dante devices that broadcast per-channel "signal presence" in their heartbeat (224.0.0.233, UDP 8708) show levels; others stay empty. Devices send levels at their own pace, so a device's last levels are kept for as long as it keeps sending heartbeats (cleared after 5 s of silence, or 20 s with no new levels). The Event log reports how often each device sends them. That layout comes from the open-source netaudio project and is **experimental** until verified on hardware. |
| **Simulated signal** | In the simulator (and the browser demo), select a simulated device to choose what its outputs play: a varied demo mix, music, speech, a steady tone, pink noise or silence, at a level from −60 to 0 dBFS. Right-click an output to give it its own signal. Inputs wired to an output show the same level, so you can follow a signal through the routing; a tone at 0 dBFS shows clipping. Changing the signal turns the meters on. |
| **Dark mode** | The theme button cycles **Auto** (follows the system), **Light** and **Dark**. SVG exports and printouts always use the light theme. |
| **Device settings** | Properties → **Device settings** changes a device's **sample rate** (44.1–192 kHz), **encoding** (16/24/32-bit PCM) and **latency** (0.15–5 ms), after a confirmation that names any connected device running at another sample rate. FlowPatch then waits a few seconds for the device to announce the new value and says whether it did. **Identify** (also in the device's right-click menu) flashes the device's LEDs and its block on the canvas; it works in read-only mode. **Reboot…** restarts the device after a confirmation. Settings and Reboot are disabled for locked devices and in read-only mode. On real Dante hardware these commands are **experimental**: their layouts come from the open-source netaudio project and have not been verified here yet. In the simulator, subscriptions between devices at different sample rates fail, as they would on a real network. Devices and their transmit and receive channels can also be renamed on the network, and FlowPatch offers to re-point existing subscriptions to the new names. |
| **Read-only mode and diagnostics** | Read-only mode (⚙ Options → Network settings, or `--read-only`) blocks all writes to the network (Identify, which only flashes a device's LEDs, still works). Each device's Properties panel shows control-protocol health: requests, timeouts, round-trip time and the last error. **Export diagnostics…** saves a JSON bundle with the event log and the recent packet capture, which is useful for a bug report against a specific device. |
| **Annotations** | Text labels and group boxes. Moving a group box moves everything inside it. |
| **Other** | Undo and redo, right-click menus, "Wire 1:1 from…" bulk patching, Arrange, zoom and pan, and an event log. |

Shortcuts: Ctrl+S, Ctrl+O, Ctrl+Z, Ctrl+Y, Ctrl+A, Ctrl+C, Ctrl+V, Ctrl+D, Ctrl+P, Ctrl+PgUp/PgDn (switch page), Del, L (lock or unlock the selected wire or nodes' wires), F (fit), Esc. Space+drag or middle-drag pans the canvas.

## Scope of Send

Send only changes receive channels on devices that are **placed on the canvas and online**. Receivers on devices that are not in the design are left alone.

## Live-network caveats (read before using on a show network)

- The Dante control protocol is proprietary. `lib/dante-protocol.js` implements the packet layout that the open-source community has documented for discovery (`_netaudio-arc._udp` mDNS), reading channel counts and names, reading subscriptions, and adding or removing subscriptions. It is **not** an Audinate specification. It has only been tested against synthetic packets (`npm test`), not real hardware.
- Device and channel renaming use packet layouts that are inferred from community documentation and have not been verified against hardware. Try them on a spare device first. If a device rejects a request, its reply code appears in the event log and in diagnostics.
- Sample rate, encoding, latency, Identify and Reboot (`lib/dante-settings.js`) and Preferred Leader are experimental: their layouts come from the open-source netaudio project. Pull-up/down, factory reset, network (IP) settings, AES67 configuration and Dante Domain Manager are **not** implemented. Canvas labels change the design, not the device.
- Test on a bench network first. If parsing fails on a particular device, the device still shows up, with generic channel names.

## Layout

```
server.js               HTTP + SSE server, merges drivers
lib/mdns.js             zero-dependency mDNS / DNS-SD browser
lib/dante-protocol.js   ARC packet builders and parsers
lib/dante-driver.js     discovery, polling, subscribe/unsubscribe
lib/dante-settings.js   identify, sample rate, encoding, latency and reboot packets
lib/sim-driver.js       six virtual devices for demos
public/                 UI (canvas.js, matrix.js, state.js, app.js, tauri-bridge.js)
test/protocol.test.js   packet tests (Node)
src-tauri/src/          Rust desktop backend: protocol.rs, mdns.rs, dante.rs, sim.rs, hub.rs, main.rs
tools/build-standalone.js  builds the single-file browser demo
```
