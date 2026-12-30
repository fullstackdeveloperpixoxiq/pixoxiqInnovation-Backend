"""Speed of recognition on this computer:  python benchmark.py [detect size ...]

Needs no pictures of people: the same work is done on noise. Times are for one sign-in (3 pictures)."""
import platform
import sys
from time import perf_counter

import engine as e  # before cv2: sets the picture size limit
import cv2
import numpy as np

print(platform.processor(), "| Python", platform.python_version())
rng = np.random.default_rng(1)
jpegs = [cv2.imencode(".jpg", cv2.GaussianBlur(rng.integers(0, 255, (480, 640, 3), np.uint8), (9, 9), 0))[1] for _ in range(3)]
box, points = np.array([200.0, 100, 200, 250]), e.TEMPLATE * 2 + [200, 100]
people = rng.normal(size=(1000, 128)).astype(np.float32)
people /= np.linalg.norm(people, axis=1, keepdims=True)

for size in [int(a) for a in sys.argv[1:]] or [640, 320]:
    start = perf_counter()
    engine = e.Engine(size)
    print(f"\ndetect size {size}: models loaded in {perf_counter() - start:.1f} s")
    rows = []
    for _ in range(60):
        t = [perf_counter()]
        images = [cv2.imdecode(j, cv2.IMREAD_COLOR) for j in jpegs]
        t.append(perf_counter())
        for img in images:
            engine.detect(img)
        t.append(perf_counter())
        engine.liveness([(img, box) for img in images])
        t.append(perf_counter())
        vector = np.mean([engine.embed(img, points) for img in images], 0)
        t.append(perf_counter())
        try:
            e.match(vector, range(1000), people, 0.5, 0.1)
        except e.Refused:
            pass
        t.append(perf_counter())
        rows.append([*np.diff(t), t[-1] - t[0]])
    for name, column in zip(["decode", "detect", "liveness", "embed", "match 1000 people", "total"], np.array(rows).T * 1000):
        print(f"  {name:18} typical {np.median(column):6.1f} ms   slowest 5% {np.percentile(column, 95):6.1f} ms")
