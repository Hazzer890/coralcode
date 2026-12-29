#!/bin/sh
# Download Google's Edge TPU runtime library and four test models into bench/cache.
set -e
cd "$(dirname "$0")" && mkdir -p cache/runtime cache/models && cd cache
curl -sL -o runtime.zip https://github.com/google-coral/libedgetpu/releases/download/release-grouper/edgetpu_runtime_20221024.zip
unzip -q -o runtime.zip -d runtime
for m in mobilenet_v1_0.25_128_quant_edgetpu.tflite mobilenet_v1_1.0_224_quant_edgetpu.tflite mobilenet_v2_1.0_224_quant_edgetpu.tflite ssd_mobilenet_v2_coco_quant_postprocess_edgetpu.tflite; do
  curl -sL -o models/$m https://github.com/google-coral/test_data/raw/master/$m
done
