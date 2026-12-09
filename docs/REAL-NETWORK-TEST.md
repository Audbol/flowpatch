# FlowPatch 0.16.0: real Dante (and AVB) network test

The Dante control code has so far only been tested against simulated devices and synthetic packets.
This test checks it against real hardware, step by step, from safest to riskiest.
If you have AVB or Milan devices, [Stage 1b](#stage-1b-avb-and-milan-devices-read-only-safe) checks those too.

**Use a bench network or spare devices, not a live show.**
Write down how the devices are patched first (a screenshot of Dante Controller is enough), so you can put them back.

## Before you start

1. Install `FlowPatch_0.16.0_x64-setup.exe`. If you installed 0.14.0, which was named SignalFlow, uninstall SignalFlow afterwards (Windows Settings → Apps) and leave **Delete the application data** unticked.
2. Connect the PC to the Dante network (primary network port). Dante Controller can stay open alongside it.
3. Start FlowPatch. If Windows Firewall asks, choose **Allow** for private networks. Without that, discovery and control replies are blocked.
4. A fresh install starts in **read-only mode** (orange READ-ONLY badge in the toolbar). FlowPatch will only watch the network until you turn that off.
   - If you installed 0.1.0 before, your old settings are kept, so read-only may be off. Turn it on under **⚙ Options → Network settings…** before you start.
5. Under **⚙ Options → Network settings…**, pick the network adapter that is on the Dante network. Leave Simulator off. Saving restarts the app.
6. Click **Advanced** in the toolbar (next to the theme button). FlowPatch starts in Basic view, which hides device settings, the clock-leader controls, network renames, locks and the event log that later stages use. The choice is remembered.

## Stage 1: discovery (read-only, safe)

| # | Check | Expected |
|---|---|---|
| 1.1 | Device list on the left | Every Dante device that Dante Controller shows, with the same names, within about 10 seconds |
| 1.2 | Click a device. Look at Properties | Model, IP address, sample rate, encoding (bit depth) and latency match Dante Controller |
| 1.3 | Channel counts (e.g. `16×16`) | Match Dante Controller's transmit and receive channel counts |
| 1.4 | **Place all on canvas** | Each device shows its transmit and receive channels with their real names |
| 1.5 | Wires | Existing subscriptions are drawn as wires that match Dante Controller's routing view, with the same source channel names |
| 1.6 | Wire colours | Blue means connected. Compare a few against the status Dante Controller shows. |
| 1.7 | Unplug one device, wait about a minute | It turns grey (offline). Plug it back in and it returns. |
| 1.8 | **Matrix** view | Same subscriptions as Dante Controller's routing grid |
| 1.9 | Toolbar chip **Clock leader: …** | Names the same device that Dante Controller's **Clock Status** tab shows as Leader. ★ appears if that device has Preferred Leader ticked. |
| 1.10 | Leader / Follower badges on blocks and in the device list | Match Dante Controller's Clock Status tab. Followers can take up to a minute to appear after FlowPatch starts. |
| 1.11 | Unplug the leader | Within about 10 seconds another device takes over and the chip follows it. If two devices claim leadership at once, the chip turns red: "⚠ 2 clock leaders". |
| 1.12 | Right-click a device block → **Identify** (experimental; allowed in read-only mode) | The device's LEDs flash for a few seconds, and its block flashes on the canvas. Dante Controller's Identify does the same. |

If anything is wrong at this stage, stop and do **⚙ Options → Network settings… → Export diagnostics…** (see below).

## Stage 1b: AVB and Milan devices (read-only, safe)

Only if you have AVB devices. FlowPatch never changes AVB connections in this version; it only reads.
Compare with your AVB controller (Hive, or the maker's own software).

1. On Windows, install [Npcap](https://npcap.com) first, with its default options. On macOS and Linux see [PLATFORMS.md](PLATFORMS.md#avb-and-milan).
2. Under **⚙ Options → Network settings…**, tick **Discover AVB and Milan devices** and pick the adapter that is plugged into the AVB switch. Save; the app restarts.

| # | Check | Expected |
|---|---|---|
| 1b.1 | **⚙ Options → Network settings…** | Under the AVB checkbox: "Listening on <adapter> (<IP>, <MAC>)". If it says "Not running", note the message. |
| 1b.2 | Device list | Every AVB device your AVB controller shows, with an **AVB** or **Milan** badge, within about 15 seconds. Other controllers (such as Hive itself) are not listed. |
| 1b.3 | Click an AVB device. Look at Properties | Name, maker, model, firmware, entity ID and MAC address match your AVB controller. **Milan: Yes** for Milan devices. |
| 1b.4 | Channel names and counts | Match the device's input and output channels (audio clusters) in your AVB controller |
| 1b.5 | **Place all on canvas**, then look at the wires into an AVB device | One wire per mapped channel, from the talker's channel, matching the connections and channel mappings in your AVB controller |
| 1b.6 | Properties → **AVB streams** | Each input stream names the talker and talker stream it is connected to; each output stream counts its listeners |
| 1b.7 | Connect or disconnect a stream in your AVB controller | FlowPatch follows within a few seconds |
| 1b.8 | Unplug a talker | Its listeners' wires turn amber: "Talker not found on the network" |
| 1b.9 | Properties → **Clock** | The gPTP grandmaster matches what your AVB controller or switch shows |
| 1b.10 | Try to draw a wire to an AVB input | Refused with "AVB connections are read-only…" and nothing changes on the network |

## Stage 2: routing (turn read-only off)

Go to **⚙ Options → Network settings…**, untick **Read-only mode** and save. Make sure the toolbar says **● Live**.

| # | Action | Expected |
|---|---|---|
| 2.1 | Drag one transmit channel onto an unused receive channel | The wire appears, turns blue within a few seconds, and audio passes. Dante Controller shows the same subscription. |
| 2.2 | Select that wire and press Del | The subscription is removed, in Dante Controller too |
| 2.3 | Shift-click a range of 4 transmit pins, drag onto a receive pin | 4 subscriptions in order |
| 2.4 | Ctrl+Z | The 4 subscriptions are removed from the network |
| 2.5 | Switch to **Offline design**, change 2–3 wires, **Send to network** | The review lists exactly those changes. After sending, the network matches. |
| 2.6 | Save a **routing snapshot**, change a few routes, click the snapshot | The review lists the changes. Recalling puts the routing back. |
| 2.7 | Patch across devices from different manufacturers if you have them | Same results as 2.1 |
| 2.8 | Turn on **✔ Confirm**, drag a wire | A review appears first; Cancel sends nothing, OK routes it |
| 2.9 | Lock a device (right-click → Lock), then try to change one of its inputs | FlowPatch refuses with a 🔒 message; Dante Controller shows no change |
| 2.10 | Click **▮ Meters**, play audio into a device | If the device broadcasts signal presence, its channels show moving bars. Hover a channel's pin to read its level, peak and how many seconds ago the device last sent levels. Bars should no longer blank out between updates. Note which models show levels and which stay empty. After about a minute, the **Event log** has a line *Level meters: &lt;ip&gt; sends levels every … s* for each device — copy those lines. If bars still drop out, **⚙ Options → Network settings… → Export diagnostics…** now includes a few raw heartbeat packets per device. |

## Stage 2b: choosing the clock leader (experimental — brief audio dropout expected)

Do this when a short dropout is acceptable. Note which device Dante Controller shows with **Preferred Leader** ticked before you start.

| # | Action | Expected |
|---|---|---|
| 2b.1 | Click the **Clock leader** chip | The **Preferred Leader** column shows *set*/*off* for each device (or *unknown* if a device does not report it) |
| 2b.2 | **★ Make leader** on a device that is not the leader, confirm | Toast says it is now Preferred Leader. Within a few seconds the chip names that device with ★, and Dante Controller's Clock Status agrees. |
| 2b.3 | **Clear** on that device, then **Make leader** on the original one | Back to how it was |

If the toast says the device **did not confirm** the change, the event log and **Export diagnostics** hold what's needed to fix it — please send the diagnostics file.

## Stage 2c: device settings (experimental — audio drops out, use a spare device)

These follow the open-source netaudio project and have not been tried on hardware yet. Note the device's sample rate, encoding and latency in Dante Controller first.
After each change FlowPatch waits up to 6 seconds for the device to announce the new value: the toast says either *is now …* (confirmed) or *has not reported the new …*.

| # | Action | Expected |
|---|---|---|
| 2c.1 | Properties → **Device settings → Latency**, pick another value, confirm | Toast confirms it. Dante Controller's Device View shows the same latency. |
| 2c.2 | **Encoding**, pick another value (e.g. 24 → 32-bit), confirm, then change it back | Confirmed each time; Dante Controller agrees |
| 2c.3 | **Sample rate**: change a device that has no subscriptions, e.g. 48 → 96 kHz | The dialog warns if a connected device runs at another rate. Toast confirms it; some devices restart. Dante Controller agrees. Change it back. |
| 2c.4 | **Reboot…** | The device goes offline, then returns within about a minute with its settings and subscriptions |

If a toast says the device **has not reported** the new value, check Dante Controller: if the value did change there, FlowPatch's read-back is at fault; if not, the command was ignored. Either way, **Export diagnostics** and send it.

## Stage 3: renaming (riskiest — use a spare device)

Renaming uses message formats that have **not** been verified on hardware.
Do this on a device whose name nothing depends on, and note its original name.

| # | Action | Expected |
|---|---|---|
| 3.1 | Properties → ✎ on one **receive** channel, rename it | The new name shows in FlowPatch and in Dante Controller |
| 3.2 | ✎ on one **transmit** channel that feeds something | The new name shows. FlowPatch offers to re-point the receivers, and audio keeps flowing. |
| 3.3 | **Rename device on network…** | The device reappears under its new name, with no offline copy left under the old name. Subscriptions from it are re-pointed. |
| 3.4 | Rename everything back | Names match your notes |

If a device refuses, the event log shows the reply code, e.g. `device answered 0x…`. That code is exactly what's needed to fix it.

## Reporting results

For any step that fails, or looks different from Dante Controller:

1. **⚙ Options → Network settings… → Export diagnostics…** and save the file. It contains the event log, the last few thousand control packets, the device list and your design. It includes device names and IP addresses, but no audio.
2. Note the step number, the device make/model and its firmware version (shown in Dante Controller → Device View).
3. Send both back. The packet recording shows exactly where FlowPatch's protocol handling differs from what the device expects.

The **Control protocol** block in each device's Properties also gives a quick health check:
a high timeout count or a `lastError` points at a firewall, adapter or protocol problem.
