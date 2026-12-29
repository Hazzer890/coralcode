# Notes on the stock single-endpoint image

Version stamp `18 09 10 05` at 0x18a3. Built with Keil C51. Code and XDATA are separate address spaces. Anything marked "guess" has not been confirmed.

## Routines

| Address | What it does |
|---|---|
| 0x0000 | Reset vector, jumps to C startup at 0x1e57, then `main` at 0x25db |
| 0x14fa | Interrupt handler. Reads status at 0x9030, arms a bulk-in transfer for each endpoint with data ready |
| 0x13a8 | Setup packet dispatcher. Standard requests go through the jump table at 0x13ed |
| 0x143e | Vendor requests. bRequest 0 is a 64-bit register, 1 is a 32-bit register, wValue and wIndex hold the address. Anything else returns without answering |
| 0x0880 | GET_DESCRIPTOR. Handles device, config, other-speed, string 0, qualifier and BOS |
| 0x0ae5 | Tail of GET_DESCRIPTOR. Sends `0x46:0x47` bytes from XDATA 0x0018 on endpoint 0 |
| 0x10a4 | SET_FEATURE, including U1 and U2 enable |
| 0x26bb | Copy. `r6:r7` code source, `r4:r5` XDATA destination, `r2:r3` length |
| 0x28b0 | Stall endpoint 0 |
| 0x05ac, 0x177d | Register read and write for the vendor requests |

## Memory

XDATA address `X` at 0x8000 and above is the chip register at `0x10000 + X`, the same address the host uses in its vendor requests. Names for those come from `beagle_csr_offsets.h` in libedgetpu: 0x9018 is `bo0_fifo_status`, 0x907c is `gcbb_credit0`, 0xa30c to 0xa33c are the `scu_ctrl` registers, 0xa200 is `efuse_00`.

| Address | What it holds |
|---|---|
| XDATA 0x0018 | Endpoint 0 transmit buffer. 162 bytes have been sent from it without trouble |
| XDATA 0x01a0 to 0x01a7 | The current setup packet |
| XDATA 0x8004 | Bits 4 to 6 give the link speed |
| XDATA 0x801c, 0x8028 | Endpoint 0 control (guess) |
| XDATA 0x9004, 0x900c | Byte counts waiting on the bulk-in endpoints (guess) |
| XDATA 0x9030, 0x9034 | Interrupt status and mask (guess) |
| XDATA 0xa30e | Bit 3 selects bus or self power for the config descriptor (guess) |
| bit 0x25.1 | Set when the link is SuperSpeed |
| 0x46:0x47 | wLength of the current request, clamped to the descriptor length |

## Descriptors

| Address | Descriptor |
|---|---|
| 0x18ab | Device, high speed |
| 0x18c7 | Config, high speed (60 bytes) |
| 0x190c | String 0 |
| 0x1910 | Device, SuperSpeed |
| 0x192c | Config, SuperSpeed (96 bytes) |
| 0x1995 | BOS (22 bytes). U1 and U2 exit latencies are zero, so Linux disables link power management |

## Bootloader

The bootloader at `1a6e:089a` takes a plain image over DFU with no signature or checksum. A DFU_DETACH request to the running firmware followed by a port reset returns to it. Images up to 12,117 bytes are known to load, since that is the size of the stock multi-endpoint image.

## Serial number

No per-chip ID has been confirmed. The block at chip address 0x1a200 (`efuse_00`) reads back what look like address and value pairs. Whether any of it differs between sticks needs a second Coral to compare.

## Warm reboot

The firmware survives a warm reboot of the host, because the USB port keeps power. Only unplugging or a DFU_DETACH returns the stick to its bootloader.

## Bulk protocol (single-endpoint mode)

Everything the host sends goes to endpoint 1 as an 8-byte header followed by the data. The header is a 32-bit length and a tag: 0 instructions, 1 input, 2 parameters.

- Loading a model: the parameter-caching executable's instructions, then its parameters, then a 16-byte event on endpoint 0x82.
- One inference: the inference executable's instructions, then the input. The output arrives on endpoint 0x81, padded to 8 bytes, then a 16-byte event on 0x82.

The executables are FlatBuffers inside the `.tflite` file, found by the `DWN1` identifier. The instruction streams are sent as stored, with no address patching.

## Hanging the stick

Sending an input without its instruction stream hangs the chip. It stops answering control requests, a port reset fails with "device not accepting address", and disabling the port in sysfs does not help. Unplugging it is the only recovery found.

## 8051 clock

`scu_ctrl_3` bit 31 selects the 8051 clock: 500 MHz when clear, 250 MHz when set. The driver runs it at 500 MHz.
