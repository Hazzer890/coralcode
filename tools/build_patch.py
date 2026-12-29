#!/usr/bin/env python3
"""Build firmware/patched/coralcode_single_ep.bin from the stock single-endpoint image.

Adds string descriptors, WebUSB and Microsoft OS 2.0 descriptors, and fixes the
interrupt endpoint's wBytesPerInterval. New code and data are appended to the image.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STOCK = ROOT / "firmware/stock/apex_latest_single_ep.bin"
LPM = "--lpm" in sys.argv  # experimental: advertise U1/U2 exit latencies so the host enables link power management
OUT = ROOT / ("firmware/patched/coralcode_lpm_single_ep.bin" if LPM else "firmware/patched/coralcode_single_ep.bin")

VENDOR_CODE = 0x02  # bRequest for both WebUSB (wIndex 2) and MS OS 2.0 (wIndex 7)
LANDING_URL = "hazzer890.github.io/coralcode/web/"
INTERFACE_GUID = "{6b0c1c2e-7d55-4f0a-9d6b-3f1f6a1c4788}"

# Stock routines and RAM (see re/NOTES.md).
MEMCPY = 0x26BB  # r6:r7 code src, r4:r5 xdata dst, r2:r3 length
SEND_EP0 = 0x0AE5  # tail of GET_DESCRIPTOR: sends 0x46:0x47 bytes from xdata 0x0018
STALL = 0x28B0
SETUP = 0x01A0  # xdata copy of the 8-byte setup packet
LEN_HI, LEN_LO = 0x46, 0x47  # clamped wLength


def string_desc(text):
    data = text.encode("utf-16-le")
    return bytes([len(data) + 2, 3]) + data


def u16(value):
    return value.to_bytes(2, "little")


def msos_descriptor_set():
    name = "DeviceInterfaceGUIDs\0".encode("utf-16-le")
    value = (INTERFACE_GUID + "\0\0").encode("utf-16-le")
    prop = u16(10 + len(name) + len(value)) + u16(4) + u16(7) + u16(len(name)) + name + u16(len(value)) + value
    compat = u16(20) + u16(3) + b"WINUSB\0\0" + bytes(8)
    body = compat + prop
    return u16(10) + u16(0) + bytes.fromhex("00000306") + u16(10 + len(body)) + body


def bos(stock_caps, msos_len):
    webusb = bytes([24, 16, 5, 0]) + bytes.fromhex("38b60834 a909 a047 8bfd a0768815b665") + u16(0x0100) + bytes([VENDOR_CODE, 1])
    msos = bytes([28, 16, 5, 0]) + bytes.fromhex("df60ddd8 8945 c74c 9cd2 659d9e648a9f") + bytes.fromhex("00000306") + u16(msos_len) + bytes([VENDOR_CODE, 0])
    caps = stock_caps + webusb + msos
    return bytes([5, 15]) + u16(5 + len(caps)) + bytes([4]) + caps


class Asm:
    """Just enough 8051 to write the two hooks. Labels resolve on build()."""

    def __init__(self, origin):
        self.origin, self.items, self.labels = origin, [], {}

    def label(self, name):
        self.labels[name] = self.origin + sum(len(b) for b, _ in self.items)

    def raw(self, *data):
        self.items.append((bytes(data), None))

    def abs16(self, opcode, target):  # ljmp, lcall, mov dptr
        self.items.append((bytes([opcode, 0, 0]), ("abs", target)))

    def rel(self, *data, to):  # last byte is the relative offset
        self.items.append((bytes([*data, 0]), ("rel", to)))

    def data(self, name, blob):
        self.label(name)
        self.items.append((bytes(blob), None))

    def build(self):
        out, pc = bytearray(), self.origin
        for blob, fix in self.items:
            blob, pc = bytearray(blob), pc + len(blob)
            if fix:
                kind, target = fix
                addr = self.labels[target] if isinstance(target, str) else target
                if kind == "abs":
                    blob[1:3] = addr.to_bytes(2, "big")
                else:
                    offset = addr - pc
                    assert -128 <= offset <= 127, target
                    blob[-1] = offset & 0xFF
            out += blob
        return bytes(out)


def build():
    fw = bytearray(STOCK.read_bytes())
    msos = msos_descriptor_set()
    stock_caps = bytearray(fw[0x199A:0x19AB])  # USB 2.0 extension (7 bytes) + SuperSpeed capability (10 bytes)
    if LPM:
        assert stock_caps[7:10] == b"\x0a\x10\x03" and stock_caps[14:17] == bytes(3)
        stock_caps[14:17] = bytes([0x0A, 0xFF, 0x07])  # bU1DevExitLat 10 us, wU2DevExitLat 2047 us (the maximums)
    new_bos = bos(bytes(stock_caps), len(msos))
    a = Asm(len(fw))

    # String descriptors 1 and 2. Entered from 0x0a37 with A = string index (non-zero).
    a.label("strings")
    a.rel(0xB4, 1, to="not_mfr")  # cjne a,#1
    a.abs16(0x90, "s_mfr")
    a.rel(0x80, to="send_dptr")
    a.label("not_mfr")
    a.rel(0xB4, 2, to="stall")  # cjne a,#2
    a.abs16(0x90, "s_product")

    # Send the descriptor at DPTR, whose first byte is its length.
    a.label("send_dptr")
    a.raw(0xAE, 0x83, 0xAF, 0x82)  # mov r6,dph ; mov r7,dpl
    a.raw(0xE4, 0x93, 0xFB)  # clr a ; movc a,@a+dptr ; mov r3,a

    # Send r3 bytes from code r6:r7, clamped to wLength.
    a.label("send")
    a.raw(0xE5, LEN_HI)  # mov a,len_hi
    a.rel(0x70, to="clamp")  # jnz
    a.raw(0xEB, 0xC3, 0x95, LEN_LO)  # mov a,r3 ; clr c ; subb a,len_lo
    a.rel(0x50, to="copy")  # jnc: wLength <= r3
    a.label("clamp")
    a.raw(0x75, LEN_HI, 0, 0x8B, LEN_LO)  # mov len_hi,#0 ; mov len_lo,r3
    a.label("copy")
    a.raw(0x7C, 0x00, 0x7D, 0x18, 0xAB, LEN_LO, 0xAA, LEN_HI)  # r4:r5=0x0018 ; r3,r2=len
    a.abs16(0x12, MEMCPY)
    a.abs16(0x02, SEND_EP0)
    a.label("stall")
    a.abs16(0x02, STALL)

    # Vendor requests other than the stock register ones. Entered from 0x1465.
    a.label("vendor")
    a.abs16(0x90, SETUP + 1)
    a.raw(0xE0)  # movx a,@dptr (bRequest)
    a.rel(0xB4, VENDOR_CODE, to="stall")
    a.abs16(0x90, SETUP + 7)
    a.raw(0xE0, 0xF5, LEN_HI)
    a.abs16(0x90, SETUP + 6)
    a.raw(0xE0, 0xF5, LEN_LO)
    a.abs16(0x90, SETUP + 4)
    a.raw(0xE0)  # wIndex low
    a.rel(0xB4, 2, to="not_url")  # WebUSB GET_URL
    a.abs16(0x90, "url")
    a.rel(0x80, to="send_dptr")
    a.label("not_url")
    a.rel(0xB4, 7, to="stall")  # MS OS 2.0 descriptor set
    a.abs16(0x90, "msos")
    a.raw(0xAE, 0x83, 0xAF, 0x82, 0x7B, len(msos))  # r6:r7=dptr ; mov r3,#len
    a.rel(0x80, to="send")

    a.data("s_mfr", string_desc("Google"))
    a.data("s_product", string_desc("Coral USB Accelerator (coralcode)"))
    a.data("url", bytes([3 + len(LANDING_URL), 3, 1]) + LANDING_URL.encode())
    a.data("msos", msos)
    a.data("bos", new_bos)
    assert len(msos) < 256 and len(new_bos) < 256
    tail = a.build()
    lab = a.labels

    def patch(addr, old, new):
        assert fw[addr : addr + len(old)] == bytes(old), hex(addr)
        fw[addr : addr + len(new)] = bytes(new)

    patch(0x0A37, [0x02, 0x0B, 0x1D], [0x02, *lab["strings"].to_bytes(2, "big")])
    patch(0x1465, [0x02, 0x14, 0xF9], [0x02, *lab["vendor"].to_bytes(2, "big")])
    # GET_DESCRIPTOR(BOS): point at the new BOS.
    patch(0x0AB3, [0x90, 0x19, 0x98], [0x90, *(lab["bos"] + 3).to_bytes(2, "big")])
    patch(0x0ABC, [0x90, 0x19, 0x97], [0x90, *(lab["bos"] + 2).to_bytes(2, "big")])
    patch(0x0AD6, [0x7E, 0x19, 0x7F, 0x95], [0x7E, lab["bos"] >> 8, 0x7F, lab["bos"] & 0xFF])
    for dev in (0x18AB, 0x1910):  # high-speed and SuperSpeed device descriptors
        patch(dev + 12, [0x00, 0x01, 0, 0], [0x01, 0x01, 1, 2])  # bcdDevice 1.01, iManufacturer, iProduct
    patch(0x1993, [0x04, 0x00], [0x40, 0x00])  # interrupt endpoint wBytesPerInterval 4 -> 64

    OUT.write_bytes(fw + tail)
    print(f"{OUT.relative_to(ROOT)}: {len(fw) + len(tail)} bytes ({len(tail)} added)")


build()
