<img src="assets/icon.svg" width="64" height="64" alt="">

# coralCode

Created in [T3 Code](https://t3.codes).

Reverse engineering and patching the firmware of the Google Coral USB Accelerator.

The stick has no firmware of its own. It starts in a bootloader (`1a6e:089a`), the host uploads an 8051 image over DFU, and it comes back as `18d1:9302`. The bootloader accepts modified images, and unplugging the stick restores it.

## Layout

- `firmware/stock/` holds Google's two images, copied unchanged from [libedgetpu](https://github.com/google-coral/libedgetpu/tree/master/driver/usb) (Apache 2.0).
- `firmware/patched/` holds modified images. `probe_bcddevice.bin` changes only the device version, to prove a patched image runs.
- `re/` holds radare2 disassemblies of both stock images.
- `tools/coral.py` returns the stick to its bootloader, uploads an image, and reads chip registers.

## Usage

Needs `uv`, `dfu-util` and a udev rule that gives your user access to both USB IDs.

```
tools/coral.py status
tools/coral.py flash firmware/stock/apex_latest_single_ep.bin
tools/coral.py r32 0x1a30c
```

## Patched firmware

`tools/build_patch.py` builds `firmware/patched/coralcode_single_ep.bin` from the stock image. It adds:

- manufacturer and product strings
- a WebUSB descriptor, so a browser can open the stick
- Microsoft OS 2.0 descriptors, so Windows binds WinUSB without a driver install (not tested on Windows yet)
- a fix for the interrupt endpoint's `wBytesPerInterval`, which Linux used to correct on every plug

Register access and the bulk endpoints are unchanged. `re/NOTES.md` has the map of the stock image that the patch relies on.

## Benchmark

`bench/setup.sh` downloads Google's runtime library and four test models. `bench/bench.py` times them on whatever firmware is running. Results are in `bench/RESULTS.md`.

## Browser driver

`web/coral.js` is a driver written against the WebUSB API. It parses a compiled `_edgetpu.tflite` model, brings the chip up, and runs inference, with no native code. It can also upload firmware over DFU. `web/test-node.mjs` runs it under Node with the `usb` package and checks the output against Google's runtime.

It supports single-input models whose whole graph runs on the chip, such as the MobileNet classifiers. Models with CPU post-processing (SSD) or tiled output layouts are not handled yet, and it has not been run in a browser yet.
