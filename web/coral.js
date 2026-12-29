// WebUSB driver for the Coral USB Accelerator. Runs in a browser or in Node with the `usb` package.
// Protocol taken from google-coral/libedgetpu and a usbmon trace of it; see re/NOTES.md.

export const BOOTLOADER = { vendorId: 0x1a6e, productId: 0x089a };
export const RUNNING = { vendorId: 0x18d1, productId: 0x9302 };

const TAG_INSTRUCTIONS = 0, TAG_INPUT = 1, TAG_PARAMETERS = 2;
const TYPE_PARAMETER_CACHING = 1;

// Chip registers (driver/config/beagle/beagle_csr_offsets.h).
const SCU_CTRL_0 = 0x1a30c, SCU_CTRL_2 = 0x1a314, SCU_CTRL_3 = 0x1a318, SCU_CTR_7 = 0x1a33c;
const RUN_CONTROLS = [0x44018, 0x44158, 0x44198, 0x441d8, 0x44218];
const TILE_CONFIG = 0x48788;
const TILE_RUN_CONTROLS = [0x400c0, 0x40150, 0x40110, 0x40250, 0x40298, 0x402e0, 0x40328, 0x40190, 0x401d0, 0x40210];
const INTERRUPT_CONTROLS = [0x4c060, 0x4c070, 0x4c080, 0x4c090, 0x4c0a0];

/** Minimal read-only FlatBuffers table. Field numbers follow executable/executable.fbs. */
class Table {
  constructor(view, pos) { this.view = view; this.pos = pos; }
  static root(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return new Table(view, view.getUint32(0, true));
  }
  slot(field) {
    const vtable = this.pos - this.view.getInt32(this.pos, true);
    const at = 4 + 2 * field;
    const offset = at < this.view.getUint16(vtable, true) ? this.view.getUint16(vtable + at, true) : 0;
    return offset ? this.pos + offset : 0;
  }
  int(field, fallback = 0) { const p = this.slot(field); return p ? this.view.getInt32(p, true) : fallback; }
  short(field, fallback = 0) { const p = this.slot(field); return p ? this.view.getInt16(p, true) : fallback; }
  vector(field) {
    const p = this.slot(field);
    if (!p) return null;
    const start = p + this.view.getUint32(p, true);
    return { start: start + 4, length: this.view.getUint32(start, true) };
  }
  bytes(field) {
    const v = this.vector(field);
    return v && new Uint8Array(this.view.buffer, this.view.byteOffset + v.start, v.length);
  }
  string(field) { const b = this.bytes(field); return b && new TextDecoder().decode(b); }
  tables(field) {
    const v = this.vector(field);
    return Array.from({ length: v ? v.length : 0 }, (_, i) => {
      const p = v.start + 4 * i;
      return new Table(this.view, p + this.view.getUint32(p, true));
    });
  }
  byteVectors(field) {
    const v = this.vector(field);
    return Array.from({ length: v ? v.length : 0 }, (_, i) => {
      const p = v.start + 4 * i, s = p + this.view.getUint32(p, true);
      return new Uint8Array(this.view.buffer, this.view.byteOffset + s + 4, this.view.getUint32(s, true));
    });
  }
}

/** Pull the Edge TPU executables out of a compiled `_edgetpu.tflite` file. */
export function parseModel(tflite) {
  // The custom op payload is a FlatBuffer with file identifier "DWN1" right after its root offset.
  const magic = [0x44, 0x57, 0x4e, 0x31];
  const at = tflite.findIndex((_, i) => magic.every((m, j) => tflite[i + j] === m));
  if (at < 4) throw new Error("not an Edge TPU compiled model");
  const pkg = Table.root(tflite.subarray(at - 4));
  const multi = Table.root(pkg.bytes(1));
  const executables = multi.byteVectors(0).map((raw) => {
    const exe = Table.root(raw);
    // `size` is what crosses USB (padded to 8 bytes); `shape` is height, width, channels of the real tensor.
    const layer = (l) => ({ name: l.string(0), size: l.int(1), shape: [l.int(2), l.int(3), l.int(4)] });
    return {
      type: exe.short(13),
      instructions: exe.tables(5).map((b) => b.bytes(0)),
      parameters: exe.bytes(6),
      inputs: exe.tables(8).map(layer),
      outputs: exe.tables(9).map(layer),
    };
  });
  const caching = executables.find((e) => e.type === TYPE_PARAMETER_CACHING);
  const inference = executables.find((e) => e.type !== TYPE_PARAMETER_CACHING);
  if (!inference) throw new Error("model has no inference executable");
  if (inference.inputs.length !== 1) throw new Error("only single-input models are supported");
  return { caching, inference, input: inference.inputs[0], outputs: inference.outputs };
}

export class Coral {
  /** @param {USBDevice} device a device matching RUNNING, i.e. with firmware already loaded */
  constructor(device) { this.device = device; this.model = null; }

  async read(offset, bytes = 4) {
    const r = await this.device.controlTransferIn(
      { requestType: "vendor", recipient: "device", request: bytes === 4 ? 1 : 0, value: offset & 0xffff, index: offset >>> 16 }, bytes);
    return bytes === 4 ? r.data.getUint32(0, true) : r.data.getBigUint64(0, true);
  }

  async write(offset, value, bytes = 4) {
    const data = new DataView(new ArrayBuffer(bytes));
    if (bytes === 4) data.setUint32(0, value >>> 0, true); else data.setBigUint64(0, BigInt(value), true);
    const r = await this.device.controlTransferOut(
      { requestType: "vendor", recipient: "device", request: bytes === 4 ? 1 : 0, value: offset & 0xffff, index: offset >>> 16 },
      new Uint8Array(data.buffer));
    if (r.status !== "ok") throw new Error(`register write ${offset.toString(16)}: ${r.status}`);
  }

  async poll(read, done) {
    for (let i = 0; i < 1000; i++) if (done(await read())) return;
    throw new Error("register never reached the expected value");
  }

  /** Wake the chip and start its cores. Mirrors BeagleTopLevelHandler and UsbDriver::Open. */
  async open() {
    const d = this.device;
    await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    await d.claimInterface(0);

    await this.write(SCU_CTRL_0, (await this.read(SCU_CTRL_0)) & ~0x3f00); // USB and PCIe PHY out of inactive mode
    // Leave sleep (force_sleep = 2) with every clock at its maximum (bits 28-31 clear).
    await this.write(SCU_CTRL_3, ((await this.read(SCU_CTRL_3)) & 0x0f3fffff) | (2 << 22));
    await this.poll(() => this.read(SCU_CTRL_3), (v) => ((v >>> 8) & 3) === 0);
    await this.poll(() => this.read(RUN_CONTROLS[0], 8), (v) => v === 0n);
    await this.write(0x4a000, 1, 8); // idleRegister
    await this.write(TILE_CONFIG, 0x7f, 8);
    await this.poll(() => this.read(TILE_CONFIG, 8), (v) => v === 0x7fn);
    await this.write(0x40020, 0x1e02, 8); // deepSleep delays
    await this.write(SCU_CTRL_2, ((await this.read(SCU_CTRL_2)) & ~(3 << 18)) | (1 << 18)); // hardware clock gating
    await this.write(0x4c148, 0xf0, 8); // descr_ep
    await this.write(0x4c160, 0, 8); // multi_bo_ep: single bulk-out endpoint
    await this.write(0x4c058, 0x80, 8); // outfeed_chunk_length
    await this.setRunning(1);
    for (const r of INTERRUPT_CONTROLS) await this.write(r, 1, 8);
    await this.write(0x1a0d4, (await this.read(0x1a0d4)) | 0x80000000);
    await this.write(0x1a704, (await this.read(0x1a704)) & ~0x700000); // rambist_ctrl_1
    await this.write(SCU_CTR_7, (await this.read(SCU_CTR_7)) & ~0xc0000);
    await this.write(0x1a500, 1); // slv_abm_en
    await this.write(0x1a600, 1); // mst_abm_en
    await this.write(0x1a558, 3);
    await this.write(0x1a658, 3);
    await this.write(0x1a0d8, (await this.read(0x1a0d8)) | 0x80000000);
  }

  async setRunning(state) { // 1 = run, 2 = halt
    for (const r of RUN_CONTROLS) await this.write(r, state, 8);
    await this.write(TILE_CONFIG, 0x7f, 8);
    await this.read(TILE_CONFIG, 8);
    for (const r of TILE_RUN_CONTROLS) await this.write(r, state, 8);
  }

  async send(tag, data) {
    const header = new DataView(new ArrayBuffer(8));
    header.setUint32(0, data.byteLength, true);
    header.setUint8(4, tag);
    await this.device.transferOut(1, new Uint8Array(header.buffer));
    await this.device.transferOut(1, data);
  }

  /** Upload a parsed model's parameters to the chip. Call once per model. */
  async loadModel(model) {
    this.model = model;
    if (!model.caching) return;
    for (const chunk of model.caching.instructions) await this.send(TAG_INSTRUCTIONS, chunk);
    await this.send(TAG_PARAMETERS, model.caching.parameters);
    await this.device.transferIn(2, 16); // completion event
  }

  /**
   * Run one inference. Returns the raw output bytes, one Uint8Array per output layer.
   * @param {Uint8Array} input exactly model.input.size bytes
   */
  async invoke(input, { sendInstructions = true } = {}) {
    const { inference, outputs } = this.model;
    if (input.byteLength !== this.model.input.size) throw new Error(`input must be ${this.model.input.size} bytes`);
    if (sendInstructions) for (const chunk of inference.instructions) await this.send(TAG_INSTRUCTIONS, chunk);
    await this.send(TAG_INPUT, input);
    const total = outputs.reduce((n, o) => n + o.size, 0);
    const raw = new Uint8Array(Math.ceil(total / 1024) * 1024);
    for (let got = 0; got < total; ) {
      const r = await this.device.transferIn(1, raw.length - got);
      raw.set(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), got);
      got += r.data.byteLength;
    }
    await this.device.transferIn(2, 16); // completion event
    let at = 0;
    return outputs.map((o) => {
      const tensor = raw.subarray(at, at + o.shape[0] * o.shape[1] * o.shape[2]);
      at += o.size;
      return tensor;
    });
  }

  /** Halt the cores and put the chip back to sleep. */
  async close() {
    for (const r of INTERRUPT_CONTROLS.slice(1)) await this.write(r, 0, 8);
    await this.write(0x1a0d4, (await this.read(0x1a0d4)) & 0x7fffffff);
    await this.write(0x1a704, (await this.read(0x1a704)) | 0x700000);
    await this.write(SCU_CTR_7, (await this.read(SCU_CTR_7)) | 0xc0000);
    for (const r of [0x1a500, 0x1a600, 0x1a558, 0x1a658]) await this.write(r, 0);
    await this.write(0x1a0d8, (await this.read(0x1a0d8)) & 0x7fffffff);
    await this.write(INTERRUPT_CONTROLS[0], 0, 8);
    await this.setRunning(2);
    await this.write(SCU_CTRL_3, (await this.read(SCU_CTRL_3)) | (3 << 22));
    await this.poll(() => this.read(SCU_CTRL_3), (v) => ((v >>> 8) & 3) === 2);
    await this.write(0x1907c, 0xf); // gcbb_credit0
    await this.write(0x1907c, 0);
    await this.device.releaseInterface(0);
    await this.device.close();
  }
}

/** Upload a firmware image to a Coral in its bootloader (BOOTLOADER ids) over DFU, then reset it. */
export async function uploadFirmware(device, image) {
  await device.open();
  if (!device.configuration) await device.selectConfiguration(1);
  await device.claimInterface(0);
  const dfu = (request, value) => ({ requestType: "class", recipient: "interface", request, value, index: 0 });
  const status = async () => {
    const r = await device.controlTransferIn(dfu(3, 0), 6); // DFU_GETSTATUS
    if (r.data.getUint8(0) !== 0) throw new Error(`DFU error ${r.data.getUint8(0)}`);
  };
  let block = 0;
  for (let at = 0; at < image.byteLength; at += 256) {
    await device.controlTransferOut(dfu(1, block++), image.subarray(at, at + 256)); // DFU_DNLOAD
    await status();
  }
  await device.controlTransferOut(dfu(1, block)); // zero-length download ends the transfer
  await status();
  try { await device.reset(); } catch { /* the device drops off the bus as it restarts */ }
  try { await device.close(); } catch { /* already gone */ }
}
