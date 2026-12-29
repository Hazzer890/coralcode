# Benchmark results

Taken 29 December 2026 on a USB 3 port at 5 Gbps, Linux 7.3.11, Google's `libedgetpu` 16.0 (direct, not throttled) with `tflite-runtime` 2.5. Each figure is the median of 500 runs after 20 warm-up runs, in milliseconds.

| Model | Stock | Patched |
|---|---|---|
| MobileNet v1 0.25 128 | not run | 0.81 |
| MobileNet v1 1.0 224 | not run | 2.48 |
| MobileNet v2 1.0 224 | 2.69 | 2.68 |
| SSD MobileNet v2 COCO | 7.09 | 7.14 |

Stock and patched were run alternately, twice each, on the last two models. Outputs are byte-identical between the two firmwares. The SSD difference of 0.05 ms showed up in both pairs, but the patched run always came second, so it may be an ordering effect.

## Where the time goes

A usbmon trace of the smallest model shows one inference as:

| Step | Time |
|---|---|
| Host sends 170,032 bytes of instructions | about 390 µs |
| Host sends 49,152 bytes of input | about 110 µs |
| Chip computes, firmware arms the transfer, results arrive | about 200 µs |
| Host turns around for the next run | about 50 µs |

The instruction stream is sent again on every inference. Bulk-out runs at roughly 430 MB/s, which is close to what a 5 Gbps link can carry.

The firmware's interrupt handler sits inside the 200 µs step along with the chip's own compute time. A control request through the firmware takes 60 to 80 µs round trip, so the handler is likely tens of microseconds. That caps what a faster handler could save at about 1% on the smallest model and well under 1% on the others.

## Link power management

`build_patch.py --lpm` builds an image that advertises U1 and U2 exit latencies (10 µs and 2047 µs). Linux then enables U1 and leaves U2 off. Three alternating benchmark runs showed no change in timing or output, and no link errors. Power draw was not measured, so the saving is unknown.

## Re-sending the instruction stream

The chip needs the instruction stream on every inference. Sending only the input after a first normal inference produced no result within 2 seconds, and left the stick unresponsive until it was unplugged.

## JavaScript driver

`web/coral.js` under Node 24, against the same stick, 200 runs each:

| Model | libedgetpu | coral.js |
|---|---|---|
| MobileNet v1 0.25 128 | 0.81 ms | 1.04 ms |
| MobileNet v2 1.0 224 | 2.69 ms | 2.98 ms |

Outputs match libedgetpu byte for byte on both models.
