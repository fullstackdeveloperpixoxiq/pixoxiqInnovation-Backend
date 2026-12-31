# Face login models

Run on our own server with `onnxruntime-node` (MIT). Nothing is sent to an outside service.

| File | Purpose | Source | Licence |
| --- | --- | --- | --- |
| `yunet.onnx` | Finds faces and 5 landmarks | OpenCV Zoo, `face_detection_yunet_2023mar.onnx` | MIT (Shiqi Yu) |
| `yunet_free_size.onnx` | The same detector for this server | Made from `yunet.onnx`, see below | MIT (Shiqi Yu) |
| `sface.onnx` | Face template (128 numbers) | OpenCV Zoo, `face_recognition_sface_2021dec.onnx` | Apache-2.0 |
| `minifasnet_v2.onnx`, `minifasnet_v1se.onnx` | Photo / screen detection | yakhyo/face-anti-spoofing release `weights`, from minivision-ai/Silent-Face-Anti-Spoofing | Apache-2.0 |

`yunet_free_size.onnx` differs from `yunet.onnx` in one way: the input size is free (multiples of 32)
instead of fixed at 640 x 640, so a wide camera picture is not padded to a square. The weights are
untouched. The website uses the same file as `src/assets/yunet.onnx`. The factory service
(`face-service/`) keeps using the original.

SHA-256:

```
ebab7f90c7833fbccd46d3a555410e78d969db5438e169b6524be444862b3676 *minifasnet_v1se.onnx
b32929adc2d9c34b9486f8c4c7bc97c1b69bc0ea9befefc380e4faae4e463907 *minifasnet_v2.onnx
0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79 *sface.onnx
8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 *yunet.onnx
cb3ece9f3d9249ee9cef68df1333746130a5ad9c00f07f9f21d7272bee70dbcf *yunet_free_size.onnx
```
