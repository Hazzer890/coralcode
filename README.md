<img src="assets/icon.svg" width="64" height="64" alt="">

# coralCode

Created in [T3 Code](https://t3.codes).

The Google Coral USB Accelerator runs firmware built in 2018. This repo takes that firmware apart, patches it, measures whether new firmware could make the stick faster, and ends with a 400-line driver that runs object detection on the stick from a browser tab.

**[Try the demo](https://hazzer890.github.io/coralcode/web/)** with a Coral and desktop Chrome. Nothing to install.

Short version of what I found:

- The firmware is 11 KB of 8051 code, uploaded by the host on every plug.
- The bootloader takes any image you give it. There is no signature and no checksum.
- A patched image now gives the stick a name, WebUSB and Windows driver descriptors, and optional link power saving.
- Firmware cannot make inference faster. A USB trace shows where the time goes, and the firmware's share is around 1%.
- The whole USB protocol fits in one small JavaScript file, with output identical to Google's runtime and the same speed on a detection model.

## The stick has no firmware

Plug in a Coral and it shows up as `1a6e:089a`, a Global Unichip bootloader with a single DFU interface. Google's `libedgetpu` uploads a firmware image, the stick drops off the bus, and it comes back as `18d1:9302`. Unplug it and the firmware is gone.

Two images ship inside `libedgetpu`, one per endpoint mode. Both carry the version stamp `18 09 10 05`, which reads as 10 September 2018. The upstream repo last changed them in November 2020 and is now archived.

## It is an 8051

The image opens with a jump table and this:

```
c0 e0   push ACC
c0 f0   push B
c0 83   push DPH
c0 82   push DPL
c0 d0   push PSW
```

That is the interrupt prologue of the Keil C51 compiler. The USB controller inside the Edge TPU is run by an 8051 core, a design from 1980, clocked at 500 MHz according to Google's driver source.

`re/` has radare2 disassemblies of both images, and `re/NOTES.md` maps the routines that matter: the setup packet dispatcher, the descriptor handler, the vendor requests that read and write chip registers, and the interrupt handler that arms each result transfer. The hardware addresses the firmware touches turned out to be the same register addresses the host driver uses, offset by `0x10000`, so the names in Google's `beagle_csr_offsets.h` apply directly.

## The bootloader takes anything

To find out whether the bootloader checks what it is given, I changed two bytes of the stock image (the device version, 1.00 to 47.88) and uploaded it with `dfu-util`:

```
usb 4-1: New USB device found, idVendor=18d1, idProduct=9302, bcdDevice=47.88
```

The stick came up running it. The firmware lives in RAM, so a bad image costs nothing: unplug the stick and it is back in the bootloader. You do not even need to unplug it. The running firmware answers a DFU_DETACH request, and a port reset after that returns to the bootloader, which is how `tools/coral.py` reflashes in a loop.

## Patching without a compiler

`tools/build_patch.py` builds the patched image from the stock one. It appends 453 bytes of new code and data, and redirects two jumps in the original: the one that rejects string descriptors other than index 0, and the one that ignores unknown vendor requests. The new code is written with a 40-line assembler inside the script, because it only needs about 15 opcodes.

What the patch adds:

- Manufacturer and product strings. The stock firmware reports neither.
- A WebUSB descriptor with a landing page, so Chrome knows where the stick's page is.
- Microsoft OS 2.0 descriptors, so Windows binds WinUSB without a driver install. This is not tested on Windows yet.
- A proper error for unknown vendor requests. Stock never answers them and the host waits for a timeout.
- With `--lpm`, non-zero U1 and U2 exit latencies. Linux then enables the U1 link power state, which stock firmware prevents by reporting zeros.

## Can new firmware make it faster?

It cannot, and a usbmon trace shows why. This was the question the project started with. One inference of the smallest test model takes 0.8 ms:

| Step | Time |
|---|---|
| Host sends 170 KB of instructions | about 390 µs |
| Host sends 49 KB of input | about 110 µs |
| Chip computes, firmware arms the transfer, results arrive | about 200 µs |
| Host turns around for the next run | about 50 µs |

The bulk endpoints already run at the USB 3 maximum packet and burst sizes, and move data at about 430 MB/s on a 5 Gbps link. The firmware's only per-inference job is an interrupt handler inside that 200 µs step, next to the chip's own compute time. On a 500 MHz core that handler is a small fraction of it.

The instruction stream is half the time for a small model, so I tried sending it once and reusing it. The chip does not allow that. It needs the stream on every inference, and leaving it out hung the stick until it was unplugged.

Stock and patched firmware benchmark the same, with byte-identical outputs:

| Model | Stock | Patched |
|---|---|---|
| MobileNet v2 1.0 224 | 2.69 ms | 2.68 ms |
| SSD MobileNet v2 COCO | 7.09 ms | 7.14 ms |

Full numbers and method are in `bench/RESULTS.md`.

## A driver in 400 lines

Once the trace was readable, the protocol turned out to be small. The host wakes the chip with a few dozen register writes. Everything else goes to one bulk endpoint as an 8-byte header (length and a tag) followed by data: instructions, parameters or input. Results come back on a second endpoint. The compiled model is a FlatBuffer inside the `.tflite` file. It lists every transfer of a run in order, so the driver only has to follow the list, and its instruction streams go to the chip as stored.

`web/coral.js` implements that against the WebUSB API, including the DFU firmware upload, with no dependencies. `web/detect.js` adds the CPU half of an SSD detector: decoding boxes against their anchors and non-maximum suppression. Timings under Node:

| Model | libedgetpu | coral.js |
|---|---|---|
| MobileNet v1 0.25 128 | 0.81 ms | 1.08 ms |
| MobileNet v2 1.0 224 | 2.69 ms | 3.05 ms |
| SSDLite MobileDet 320 | 8.14 ms | 8.6 ms |

The classifier outputs match Google's runtime byte for byte. The detector's boxes and scores match [tinytpu](https://github.com/Hazzer890/tinytpu), a Python port of this driver that is itself checked against Google's runtime.

It is not the first browser driver for the Coral. Google published [WebCoral](https://coral.googlesource.com/webcoral) in 2021. This one is meant to be read: one file that shows the whole protocol.

## Try it

In a browser: open the [demo](https://hazzer890.github.io/coralcode/web/), click Connect, and pick the stick. It runs MobileDet on your camera and draws a box around what it finds. If it is fresh from being plugged in, the page uploads the firmware first and asks you to connect a second time, because the stick comes back with a different USB ID.

From Linux, with `uv`, `dfu-util` and a udev rule that gives your user access to both USB IDs:

```
tools/coral.py status
tools/coral.py flash firmware/patched/coralcode_single_ep.bin
tools/coral.py r32 0x1a30c
```

To benchmark, or to test the driver under Node:

```
bench/setup.sh && bench/bench.py
cd web && npm install && npm test
```

## Layout

- `firmware/stock/` holds Google's two images, copied unchanged from [libedgetpu](https://github.com/google-coral/libedgetpu/tree/master/driver/usb).
- `firmware/patched/` holds the patched images. `probe_bcddevice.bin` is the two-byte test.
- `re/` holds the disassemblies and `NOTES.md`.
- `tools/` holds the flash tool and the patch builder.
- `bench/` holds the benchmark and its results.
- `web/` holds the driver, the demo page and the Node test.

## Limits

- One stick. Nothing here has been checked on a second Coral, on the M.2 or PCIe versions, or on a USB 2 port.
- The driver handles single-input classifiers and SSD detectors. The detector keeps one class per box and does not reproduce TensorFlow Lite's ordering of tied scores. Other CPU-side operators are not implemented.
- No per-chip serial number. The chip has an eFuse block, but telling a serial from configuration data needs a second stick to compare.
- Power draw was not measured, so the saving from link power management is unknown.
- The multi-endpoint image is disassembled but not analysed.

## Licence and credits

The firmware images and the test model are Google's, under Apache 2.0, from [libedgetpu](https://github.com/google-coral/libedgetpu) and [test_data](https://github.com/google-coral/test_data). The protocol details come from reading `libedgetpu` and from USB traces of it. Everything else in this repo is also Apache 2.0.

This is unofficial and not affiliated with Google.
