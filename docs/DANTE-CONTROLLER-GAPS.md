# What Dante Controller does that FlowPatch doesn't (yet)

Compared against Audinate's Dante Controller 4.18 user guide (May 2026) and the 4.18.x release notes, December 2026. "Partly" means FlowPatch has a smaller version of the feature.

## Device settings (FlowPatch can only read or not show these)

| Dante Controller | FlowPatch today |
|---|---|
| Change **sample rate**, **pull-up/down**, **preferred encoding** (PCM 16/24/32) and **device latency** | Sample rate, encoding and latency are shown read-only; pull-up is not shown |
| **Reboot**, **Factory Reset**, **Clear Config** (optionally keeping IP settings) | — |
| **Identify** (flash the device's LEDs) | — |
| **Enable Sync To External** (word clock) and **Unicast Delay Requests** | — (only Preferred Leader can be set, experimental) |
| **Network Config:** Redundant or Switched mode, manufacturer switch/VLAN settings, static IP / netmask / DNS / gateway per port | — |
| **Dante device lock** with a 4-digit PIN (the device itself refuses changes) | Partly: FlowPatch device and wire locks protect only against changes made in FlowPatch |
| **Web Config** button (opens the device's own web page) | — |
| Manufacturer plug-in tabs (Dante AV video settings, HA Remote, Avid config, …) | — |

## Monitoring

| Dante Controller | FlowPatch today |
|---|---|
| **Clock Status:** sync and mute state, clock source, PTPv1/v2 state per interface, PTPv2 domain and priorities, frequency offset (ppm) | Partly: leader/follower roles, Preferred Leader, clock ID, stratum, split-leader warning |
| **Clock Status Monitor:** log of sync lost/regained and mute events (save as XML), per-device frequency-offset history | — |
| **Network Status:** Tx/Rx bandwidth per interface, link speed (red if slow, 10 Mbps flagged), latency-error and packet-error indicators, multicast bandwidth in the status bar | — |
| **Latency tab:** per-transmitter latency histogram, peak/average, late packets (save as PNG) | — |
| **Status tab:** product and Dante firmware versions, MAC addresses, CRC error counters, Clear Counters | Partly: model, maker, IP and control-protocol health (requests, timeouts, round-trip time) |
| **Automatic problem detection:** device names turn red/orange for IP misconfiguration (several DHCP servers, subnet conflicts), failsafe or upgrade mode, possibly non-genuine devices | Partly: device errors and offline state are shown |
| **Secondary (redundant) network:** primary and secondary connection LEDs, secondary subscription status | — (primary network only) |
| **Events tab:** filter by Information/Warning/Error, save as .log, a log file per session | Partly: event log (last 200 entries) and **Export diagnostics** (JSON) |
| **Signal column:** presence per channel (grey below −61 dBFS, green, red = clip) | Has it, as animated level meters from the same heartbeat data (experimental) |
| **Encryption** status icons (Dante media encryption) | — |

## Routing

| Dante Controller | FlowPatch today |
|---|---|
| **Presets:** XML files holding device names, channel names, sample rate, pull-up, encoding, latency, clock settings, IP settings, Tx flows and subscriptions; **partial apply**; devices matched by role (same device, same name, then same model) or by hand; an issues list before applying | Partly: **routing snapshots** and **design files** hold subscriptions, cached channel names and the layout. They don't hold or apply device settings, and there is no model-based role mapping |
| **Copy and paste** subscriptions and channel names between devices, or out to a spreadsheet | Partly: "Wire 1:1 from…" and multi-node wiring |
| **Multicast flows:** create Tx flows from chosen channels (16/32/64-channel cap), delete them, Flow Information dialog | — (multicast subscriptions are shown as such, but flows can't be managed) |
| **"Can't route" cross-points** (grey) when formats don't match, e.g. sample-rate or encoding mismatch | — (a mismatched subscription is only flagged after it fails) |
| **Advanced filter:** lock state, sample rate, pull-up, latency, media type, sync-to-external, subscription state, multicast flows, AES67 | Partly: matrix text filter and "only placed devices" |
| **Channel groups** (sets of 16), **swap routing axes**, compact scale | Partly: collapse devices and blocks; no axis swap |
| **Video and ancillary channels** (Dante AV video, USB/IR/serial) | — (audio only) |

## AES67 and SMPTE ST 2110-30

| Dante Controller | FlowPatch today |
|---|---|
| **RTP Config:** AES67 or ST 2110-30 mode (profiles), AES67 multicast prefix, flow format, RTP latency, payload type, multicast address range | — (AES67 PTPv2 clock roles are shown, nothing is configured) |
| **Clock Config** for RTP devices: AES67 auto/manual, PTPv1 on/off, PTP follower-only, PTPv2 DSCP, domain, priorities, intervals | — |
| Create **RTP Tx flows**; see third-party RTP flows; **External SDP sessions** (add, remove, export .sdpa) | — |

## Other Audinate tools Dante Controller works with

| Dante Controller | FlowPatch today |
|---|---|
| **Dante Domain Manager / Dante Director:** log in, choose a domain, connect devices; routing across subnets through domains | — (local subnet only, found by mDNS) |
| **Dante Updater** (bundled app) and an "update available" badge | — |
| **Dante Activator** (bundled app) for licensing channels on Dante Ready devices | — |
| Dante Virtual Soundcard: shares the chosen network interface, applies DVS's higher latency automatically | — |

## Interface

| Dante Controller | FlowPatch today |
|---|---|
| 8 interface languages | English only |
| Several Device View windows open at once | One Properties panel |
| Keyboard shortcuts for presets, Device View, filters, DDM login | Has its own set (save, open, undo, copy/paste, fit, lock wire) |

## Likely next steps

The ones with the most day-to-day value and a known command layout: **Identify**, **sample rate / encoding / latency**, **reboot**, and **clock sync/mute status**. The open-source netaudio project documents commands for identify, sample rate, encoding and latency; like FlowPatch's other write commands they would be experimental until tried on hardware. Network settings (IP, redundancy), multicast flow creation, AES67/2110 configuration and DDM are larger pieces of work.

## What FlowPatch has that Dante Controller doesn't

Canvas design with pages, annotations and colours; offline design with a reviewed **Send to network**; confirmation mode; app-level device and **wire locks**; routing snapshots with a review before recall; undo/redo of routing; animated level meters; read-only mode; SVG export and printing; a headless Raspberry Pi mode served to any browser; Android; a built-in device simulator with test signals.
