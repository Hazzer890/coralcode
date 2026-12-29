// CPU side of an SSD detection model: turn the chip's raw box encodings and class scores into
// boxes. This is TensorFlow Lite's TFLite_Detection_PostProcess op, simplified to one class per box.

const DEQUANTIZE = 6; // TensorFlow Lite builtin operator number

/** Decode a FlexBuffers map of numbers, which is how custom ops store their options. */
function flexMap(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const uint = (pos, width) => (width === 1 ? buf[pos] : width === 2 ? view.getUint16(pos, true) : view.getUint32(pos, true));
  const float = (pos, width) => (width === 4 ? view.getFloat32(pos, true) : view.getFloat64(pos, true));
  const value = (pos, width, packed) => {
    const kind = packed >> 2, child = 1 << (packed & 3);
    if (kind === 1 || kind === 2 || kind === 26) return uint(pos, width); // int, uint, bool (small and positive here)
    if (kind === 3) return float(pos, width);
    if (kind === 8) return float(pos - uint(pos, width), child); // indirect float
    return null;
  };
  const rootWidth = buf[buf.length - 1], packed = buf[buf.length - 2];
  if (packed >> 2 !== 9) throw new Error("operator options are not a map");
  const width = 1 << (packed & 3);
  const pos = buf.length - 2 - rootWidth;
  const values = pos - uint(pos, rootWidth);
  const count = uint(values - width, width);
  const keysRef = values - 3 * width;
  const keys = keysRef - uint(keysRef, width), keyWidth = uint(keysRef + width, width);
  const out = {};
  for (let i = 0; i < count; i++) {
    let k = keys + i * keyWidth;
    k -= uint(k, keyWidth);
    out[new TextDecoder().decode(buf.subarray(k, buf.indexOf(0, k)))] = value(values + i * width, width, buf[values + count * width + i]);
  }
  return out;
}

/**
 * Build a detector for a parsed model with an SSD post-processing op.
 * The returned function takes the outputs of `coral.invoke` and gives the boxes that score at
 * least `threshold`, best first, as { box: [ymin, xmin, ymax, xmax] in 0..1, label, score }.
 */
export function detector(model) {
  const post = model.ops.find((o) => o.kind === "TFLite_Detection_PostProcess");
  if (!post) throw new Error("model has no detection post-processing op");
  const options = flexMap(post.options);

  // Each post-processing input is a chip output, usually behind a DEQUANTIZE op that carries its scale.
  const source = (tensor) => {
    const made = model.ops.find((o) => o.outputs.includes(tensor));
    const quantised = made.kind === DEQUANTIZE ? made.inputs[0] : tensor;
    return { slot: model.tpu.outputs.indexOf(quantised), ...model.tensors[quantised] };
  };
  const boxes = source(post.inputs[0]), scores = source(post.inputs[1]);
  const anchorBytes = model.tensors[post.inputs[2]].data;
  const anchors = new Float32Array(anchorBytes.slice().buffer); // y, x, height, width per box
  const count = boxes.shape[1], perBox = scores.shape[2];
  const first = perBox - options.num_classes; // 1 when class 0 is background

  const corners = (raw, i) => {
    const e = (k) => (raw[i * 4 + k] - boxes.zeroPoint) * boxes.scale;
    const [ay, ax, ah, aw] = anchors.subarray(i * 4, i * 4 + 4);
    const y = (e(0) / options.y_scale) * ah + ay, x = (e(1) / options.x_scale) * aw + ax;
    const h = Math.exp(e(2) / options.h_scale) * ah, w = Math.exp(e(3) / options.w_scale) * aw;
    return [y - h / 2, x - w / 2, y + h / 2, x + w / 2];
  };
  const overlap = (a, b) => {
    const h = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), w = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    if (h <= 0 || w <= 0) return 0;
    return (h * w) / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - h * w);
  };

  return (outputs, threshold = 0.5, limit = 20) => {
    const rawBoxes = outputs[boxes.slot], rawScores = outputs[scores.slot];
    const cut = threshold / scores.scale + scores.zeroPoint;
    const found = [];
    for (let i = 0; i < count; i++) {
      let best = 0, label = 0;
      for (let c = first; c < perBox; c++) {
        const v = rawScores[i * perBox + c];
        if (v > best) { best = v; label = c - first; }
      }
      if (best >= cut) found.push({ box: corners(rawBoxes, i), label, score: (best - scores.zeroPoint) * scores.scale });
    }
    found.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const f of found) {
      if (kept.length === limit) break;
      if (kept.every((k) => overlap(k.box, f.box) <= options.nms_iou_threshold)) kept.push(f);
    }
    return kept;
  };
}
