#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.9.*"
# dependencies = [
#   "tflite-runtime @ https://github.com/google-coral/pycoral/releases/download/v2.0.0/tflite_runtime-2.5.0.post1-cp39-cp39-linux_x86_64.whl",
#   "numpy<2",
# ]
# ///
"""Time inference on whatever firmware the Coral is running. Usage: bench.py [RUNS]

Run bench/setup.sh first. The driver does not replace firmware that is already running,
so flash the image to test with tools/coral.py before calling this.
"""
import hashlib
import statistics
import sys
import time
from pathlib import Path

import numpy as np
import tflite_runtime.interpreter as tflite

CACHE = Path(__file__).resolve().parent / "cache"
LIB = CACHE / "runtime/edgetpu_runtime/libedgetpu/direct/k8/libedgetpu.so.1"
runs = int(sys.argv[1]) if len(sys.argv) > 1 else 500

delegate = tflite.load_delegate(str(LIB))
for model in sorted((CACHE / "models").glob("*_edgetpu.tflite")):
    interp = tflite.Interpreter(str(model), experimental_delegates=[delegate])
    interp.allocate_tensors()
    inp = interp.get_input_details()[0]
    # Fixed input, so the output hash shows whether two firmwares compute the same thing.
    data = np.random.default_rng(0).integers(0, 256, inp["shape"], dtype=np.uint8)
    interp.set_tensor(inp["index"], data)
    for _ in range(20):  # first call uploads the model
        interp.invoke()
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        interp.invoke()
        times.append((time.perf_counter() - start) * 1e3)
    out = b"".join(interp.get_tensor(o["index"]).tobytes() for o in interp.get_output_details())
    times.sort()
    print(
        f"{model.name[:40]:40} median {statistics.median(times):6.3f} ms  "
        f"p05 {times[len(times) // 20]:6.3f}  p95 {times[-len(times) // 20]:6.3f}  "
        f"min {times[0]:6.3f}  output {hashlib.sha1(out).hexdigest()[:10]}"
    )
