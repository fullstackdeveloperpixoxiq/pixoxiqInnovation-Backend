"""Finds, checks and recognises faces. Same models and the same maths as the backend's
src/face/engine.js, which makes the enrolled templates: test_service.py checks that they agree."""
import base64
import binascii
import os
import threading
from pathlib import Path
from time import perf_counter

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", str(4_000_000))  # read by cv2 on import
import cv2
import numpy as np
import onnxruntime as ort

MODELS = Path(__file__).resolve().parent.parent / "src" / "face" / "models"
MODEL_VERSION = "sface_2021dec"
DETECT_SCORE = 0.7
MIN_FACE = 0.11  # of the longest picture side (90 px of 800 in the backend)
FACING = 0.3  # |head turn| below this = looking at the camera
THREADS = 4  # more is slower: the models are small (see benchmark.py)
SAME_PERSON = 0.5  # between the pictures of one sign-in
TEMPLATE = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]])


class Refused(Exception):
    """`reason` is one of the backend's refusal codes; `detail` is for the HR log only."""

    def __init__(self, reason, detail=""):
        super().__init__(reason)
        self.reason, self.detail = reason, detail


def _session(name, provider):
    options = ort.SessionOptions()
    options.log_severity_level = 3
    options.intra_op_num_threads = THREADS
    providers = [p for p in dict.fromkeys([provider, "CPUExecutionProvider"]) if p in ort.get_available_providers()]
    return ort.InferenceSession(str(MODELS / name), options, providers=providers)


def head_turn(points):
    a, b, nose = points[:3]
    d = b - a
    return float((nose - (a + b) / 2) @ d / (d @ d))


class Engine:
    def __init__(self, detect_size=640, provider="CPUExecutionProvider"):
        cv2.setNumThreads(THREADS)
        self.detect_size = detect_size
        self.detector = cv2.FaceDetectorYN.create(str(MODELS / "yunet.onnx"), "", (detect_size, detect_size), DETECT_SCORE, 0.3)
        self.sface = _session("sface.onnx", provider)
        self.live_models = [(_session("minifasnet_v2.onnx", provider), 2.7), (_session("minifasnet_v1se.onnx", provider), 4.0)]
        self.lock = threading.Lock()  # the detector keeps state between calls
        # First runs are slow: do them now, not at the first sign-in
        blank = np.zeros((480, 640, 3), np.uint8)
        box, points = np.array([200.0, 100, 200, 250]), TEMPLATE * 2 + [200, 100]
        self.detect(blank), self.embed(blank, points), self.liveness([(blank, box)])

    def detect(self, img):
        """[(box x y w h, 5 points, score)], best first, in picture pixels"""
        h, w = img.shape[:2]
        scale = self.detect_size / max(h, w)
        small = cv2.resize(img, (max(round(w * scale), 1), max(round(h * scale), 1)), interpolation=cv2.INTER_LINEAR)
        self.detector.setInputSize((small.shape[1], small.shape[0]))
        _, rows = self.detector.detect(small)
        if rows is None:
            return []
        rows = rows.astype(np.float64)
        rows[:, 0:14:2] *= w / small.shape[1]
        rows[:, 1:14:2] *= h / small.shape[0]
        return [(r[:4], r[4:14].reshape(5, 2), r[14]) for r in rows[np.argsort(-rows[:, 14])]]

    def embed(self, img, points):
        """128 numbers of length 1 for one face, after turning and scaling it to the trained position"""
        t, f = TEMPLATE.mean(0), points.mean(0)
        p, q = TEMPLATE - t, points - f
        re = (p * q).sum() / (p * p).sum()
        im = (p[:, 0] * q[:, 1] - p[:, 1] * q[:, 0]).sum() / (p * p).sum()
        to_image = np.array([[re, -im, f[0] - re * t[0] + im * t[1]], [im, re, f[1] - im * t[0] - re * t[1]]])
        face = cv2.warpAffine(img, to_image, (112, 112), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
        raw = self.sface.run(None, {self.sface.get_inputs()[0].name: cv2.dnn.blobFromImage(face, swapRB=True)})[0][0]
        return raw / np.linalg.norm(raw)

    def liveness(self, faces):
        """0 to 1 for [(img, box)]: how likely they show a live face, not a print or a screen"""
        scores = []
        for session, crop in self.live_models:
            batch = []
            for img, (x, y, fw, fh) in faces:
                h, w = img.shape[:2]
                s = min((h - 1) / fh, (w - 1) / fw, crop)
                cx, cy = x + fw / 2, y + fh / 2
                x1, y1 = max(0, int(cx - fw * s / 2)), max(0, int(cy - fh * s / 2))
                x2, y2 = min(w - 1, int(cx + fw * s / 2)), min(h - 1, int(cy + fh * s / 2))
                batch.append(cv2.resize(img[y1 : y2 + 1, x1 : x2 + 1], (80, 80)).transpose(2, 0, 1))
            logits = session.run(None, {session.get_inputs()[0].name: np.array(batch, np.float32)})[0]
            e = np.exp(logits - logits.max(1, keepdims=True))
            scores.append(e[:, 1] / e.sum(1))
        return float(np.mean(scores))

    def read(self, pictures, live_threshold, ms):
        """Pictures (base64 JPEG) of one person facing the camera -> their template"""
        start = perf_counter()

        def lap(name):
            nonlocal start
            now = perf_counter()
            ms[name] = round((now - start) * 1000, 1)
            start = now

        try:
            images = [cv2.imdecode(np.frombuffer(base64.b64decode(p, validate=True), np.uint8), cv2.IMREAD_COLOR) for p in pictures]
        except (binascii.Error, ValueError, cv2.error):
            images = [None]
        if any(i is None for i in images):
            raise Refused("bad_frames")
        lap("decode")
        with self.lock:
            found = [self.detect(i) for i in images]
        lap("detect")
        for img, faces in zip(images, found):
            if len(faces) > 1:
                raise Refused("multiple_faces")
            if not faces or faces[0][0][2] < MIN_FACE * max(img.shape) or abs(head_turn(faces[0][1])) > FACING:
                raise Refused("no_face")
        live = self.liveness([(img, faces[0][0]) for img, faces in zip(images, found)])
        lap("live")
        if live < live_threshold:
            raise Refused("not_live", f"live score {live:.2f}, needs {live_threshold}")
        vectors = np.array([self.embed(img, faces[0][1]) for img, faces in zip(images, found)])
        lap("embed")
        if (vectors @ vectors[0]).min() < SAME_PERSON:
            raise Refused("not_live", "the pictures do not show the same person")
        mean = vectors.sum(0)
        return mean / np.linalg.norm(mean)


def match(vector, ids, matrix, threshold, margin):
    """(position, score) of the best match, when clearly good enough and clearly ahead of everyone else"""
    if not len(ids):
        raise Refused("not_recognized")
    scores = matrix @ vector
    best = int(scores.argmax())
    score = float(scores[best])
    if score < threshold:
        raise Refused("not_recognized", f"best match {score:.2f}, needs {threshold}")
    if len(ids) > 1 and score - float(np.partition(scores, -2)[-2]) < margin:
        raise Refused("ambiguous")
    return best, score
