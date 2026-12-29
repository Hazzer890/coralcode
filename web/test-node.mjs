// Run the WebUSB driver under Node against a real Coral and compare with libedgetpu's output.
// Needs bench/setup.sh and the fixtures in bench/cache/fixtures.
import { readFileSync } from "node:fs";
import { WebUSB } from "usb";
import { BOOTLOADER, Coral, RUNNING, parseModel, uploadFirmware } from "./coral.js";

const cache = new URL("../bench/cache/", import.meta.url);
const file = (path) => new Uint8Array(readFileSync(new URL(path, cache)));
const usb = new WebUSB({ allowAllDevices: true });
const find = async (ids) => (await usb.getDevices()).find((d) => d.vendorId === ids.vendorId && d.productId === ids.productId);

// A stick in its bootloader gets the patched firmware first, through the same code the demo page uses.
const boot = await find(BOOTLOADER);
if (boot) {
  await uploadFirmware(boot, new Uint8Array(readFileSync(new URL("../firmware/patched/coralcode_single_ep.bin", import.meta.url))));
  console.log("firmware uploaded over DFU");
  await new Promise((r) => setTimeout(r, 2000));
}
const device = await find(RUNNING);
if (!device) throw new Error("no Coral found");

const coral = new Coral(device);
await coral.open();
let failed = false;
for (const name of ["mobilenet_v1_0.25_128_quant_edgetpu", "mobilenet_v2_1.0_224_quant_edgetpu"]) {
  const model = parseModel(file(`models/${name}.tflite`));
  const input = file(`fixtures/${name}.input.bin`), expected = file(`fixtures/${name}.output.bin`);
  await coral.loadModel(model);
  let output;
  const runs = 200, start = performance.now();
  for (let i = 0; i < runs; i++) [output] = await coral.invoke(input);
  const ms = (performance.now() - start) / runs;
  const same = output.length === expected.length && output.every((v, i) => v === expected[i]);
  failed ||= !same;
  console.log(`${name}: ${same ? "matches libedgetpu" : "MISMATCH"}, ${ms.toFixed(3)} ms per inference`);
}
await coral.close();
process.exit(failed ? 1 : 0);
