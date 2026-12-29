import { BOOTLOADER, RUNNING, Coral, parseModel, uploadFirmware } from "./coral.js";
import { detector } from "./detect.js";

const FIRMWARE = "../firmware/patched/coralcode_single_ep.bin";
const MODEL = "models/ssdlite_mobiledet_coco_qat_postprocess_edgetpu.tflite";
const LABELS = "models/coco_labels.txt";
const SIZE = 320; // the model's input is 320 x 320
const THRESHOLD = 0.5;

const $ = (id) => document.getElementById(id);
const canvas = $("frame"), ctx = canvas.getContext("2d", { willReadFrequently: true });
let coral = null, detect = null, labels = [], running = false, times = [];

function step(name, state, text) {
  const li = document.querySelector(`[data-step="${name}"]`);
  li.className = state;
  li.querySelector(".state").textContent = text;
}

function status(text, error = false) {
  $("status").textContent = text;
  $("status").className = error ? "error" : "";
}

function setSources(enabled) {
  for (const el of [$("useCamera"), $("file"), ...document.querySelectorAll(".sample")]) el.disabled = !enabled;
}

const bytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());

async function connect() {
  const device = await navigator.usb.requestDevice({ filters: [BOOTLOADER, RUNNING] });
  if (device.vendorId === BOOTLOADER.vendorId) {
    step("firmware", "busy", "uploading");
    await uploadFirmware(device, await bytes(FIRMWARE));
    step("firmware", "done", "loaded");
    status("Firmware is in. The stick has restarted with a new USB ID, so click Connect once more and pick it again.");
    return;
  }
  step("firmware", "done", "running");
  step("chip", "busy", "waking");
  coral = new Coral(device);
  await coral.open();
  step("chip", "done", "awake");
  step("model", "busy", "uploading");
  const [model, text] = await Promise.all([bytes(MODEL), fetch(LABELS).then((r) => r.text())]);
  labels = text.trim().split("\n");
  const parsed = parseModel(model);
  detect = detector(parsed);
  await coral.loadModel(parsed);
  step("model", "done", "MobileDet");
  $("connect").hidden = true;
  $("stop").hidden = false;
  setSources(true);
  status("Ready. Use the camera or choose an image.");
}

async function classify() {
  const rgba = ctx.getImageData(0, 0, SIZE, SIZE).data;
  const rgb = new Uint8Array(SIZE * SIZE * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) { rgb[j++] = rgba[i]; rgb[j++] = rgba[i + 1]; rgb[j++] = rgba[i + 2]; }
  const start = performance.now();
  const found = detect(await coral.invoke(rgb), THRESHOLD);
  times.push(performance.now() - start);
  if (times.length > 30) times.shift();

  // Boxes go on top of the frame that was sent. The next frame paints over them.
  ctx.lineWidth = 2;
  ctx.font = "13px ui-monospace, monospace";
  ctx.textBaseline = "top";
  for (const { box: [top, left, bottom, right], label } of found) {
    const x = left * SIZE, y = top * SIZE, text = labels[label];
    ctx.strokeStyle = "#b8452f";
    ctx.strokeRect(x, y, (right - left) * SIZE, (bottom - top) * SIZE);
    ctx.fillStyle = "#b8452f";
    ctx.fillRect(Math.max(x, 0), Math.max(y, 0), ctx.measureText(text).width + 8, 18);
    ctx.fillStyle = "#fff8f2";
    ctx.fillText(text, Math.max(x, 0) + 4, Math.max(y, 0) + 3);
  }

  const rows = found.slice(0, 6).map(({ label, score }) => {
    const li = document.createElement("li"), name = document.createElement("span"), pct = document.createElement("span");
    name.textContent = labels[label];
    pct.className = "score";
    pct.textContent = `${Math.round(score * 100)}%`;
    li.append(name, pct);
    return li;
  });
  if (!rows.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Nothing it recognises in this frame.";
    rows.push(li);
  }
  $("top").replaceChildren(...rows);
  const median = [...times].sort((a, b) => a - b)[times.length >> 1];
  $("ms").textContent = `${median.toFixed(1)} ms`;
}

/** Draw the centre square of a video or image onto the canvas at the model's input size. */
function draw(source, width, height) {
  const side = Math.min(width, height);
  ctx.drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, SIZE, SIZE);
}

async function cameraLoop() {
  const video = $("camera");
  video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
  await video.play();
  running = true;
  let frames = 0, since = performance.now();
  while (running) {
    draw(video, video.videoWidth, video.videoHeight);
    await classify();
    if (++frames === 20) {
      $("fps").textContent = (20000 / (performance.now() - since)).toFixed(0);
      frames = 0; since = performance.now();
    }
    await new Promise(requestAnimationFrame);
  }
  video.srcObject.getTracks().forEach((t) => t.stop());
}

async function disconnect() {
  running = false;
  await new Promise((r) => setTimeout(r, 100)); // let the current inference finish
  if (coral) await coral.close();
  coral = null;
  for (const s of ["chip", "model"]) step(s, "", "waiting");
  $("connect").hidden = false;
  $("stop").hidden = true;
  setSources(false);
  status("Disconnected. The firmware stays loaded until the stick is unplugged.");
}

const guard = (fn) => async (...args) => {
  try { await fn(...args); } catch (e) {
    if (e.name === "NotFoundError") return; // the device picker was dismissed
    running = false;
    status(`${e.message} If the stick has stopped answering, unplug it and plug it back in.`, true);
  }
};

if (!navigator.usb) {
  $("connect").disabled = true;
  status("This browser has no WebUSB. Use Chrome or Edge on a desktop.", true);
}
$("connect").addEventListener("click", guard(connect));
$("stop").addEventListener("click", guard(disconnect));
$("useCamera").addEventListener("click", guard(async () => { if (!running) await cameraLoop(); }));
async function classifyImage(blob) {
  running = false;
  const image = await createImageBitmap(blob);
  await new Promise((r) => setTimeout(r, 100)); // let a camera inference finish
  draw(image, image.width, image.height);
  $("fps").textContent = "…";
  await classify();
}
$("file").addEventListener("change", guard((e) => classifyImage(e.target.files[0])));
for (const button of document.querySelectorAll(".sample")) {
  button.addEventListener("click", guard(async () => classifyImage(await (await fetch(button.dataset.src)).blob())));
}
