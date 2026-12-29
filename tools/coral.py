#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["pyusb"]
# ///
"""Talk to a Coral USB Accelerator. Usage: coral.py status | dfu | flash FILE | r32 OFFSET | r64 OFFSET"""
import subprocess
import sys
import time

import usb.core

BOOT = (0x1A6E, 0x089A)  # bootloader, waiting for firmware
RUN = (0x18D1, 0x9302)  # firmware running


def find(ids):
    return usb.core.find(idVendor=ids[0], idProduct=ids[1])


def wait(ids, seconds=5):
    end = time.time() + seconds
    while time.time() < end:
        if (dev := find(ids)) is not None:
            return dev
        time.sleep(0.1)
    sys.exit(f"device {ids[0]:04x}:{ids[1]:04x} did not appear")


def to_dfu():
    """Send DFU_DETACH and reset the port, which drops the firmware."""
    if find(BOOT) is not None:
        return
    dev = wait(RUN, 1)
    dev.ctrl_transfer(0x21, 0, 1000, 0, None)
    try:
        dev.reset()
    except usb.core.USBError:
        pass
    wait(BOOT)


def flash(path):
    to_dfu()
    time.sleep(0.5)
    # dfu-util exits non-zero when the device vanishes during its final reset; wait(RUN) is the real check.
    subprocess.run(["dfu-util", "-d", "1a6e:089a", "-D", path, "-R"], capture_output=True)
    dev = wait(RUN)
    print(f"running {path}, bcdDevice {dev.bcdDevice:04x}")


def read_reg(offset, wide):
    """Vendor request 0 reads a 64-bit register, request 1 a 32-bit one."""
    data = wait(RUN, 1).ctrl_transfer(0xC0, 0 if wide else 1, offset & 0xFFFF, offset >> 16, 8 if wide else 4)
    print(f"[{offset:#07x}] = {int.from_bytes(data, 'little'):#x}")


cmd, *args = sys.argv[1:] or ["status"]
if cmd == "status":
    print("bootloader" if find(BOOT) is not None else "running" if find(RUN) is not None else "not found")
elif cmd == "dfu":
    to_dfu()
    print("bootloader")
elif cmd == "flash":
    flash(args[0])
elif cmd in ("r32", "r64"):
    read_reg(int(args[0], 0), cmd == "r64")
else:
    sys.exit(__doc__)
