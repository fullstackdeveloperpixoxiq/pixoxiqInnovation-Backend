"""python -m unittest test_service      (pip install -r requirements-dev.txt; no pictures of people)

FACE_TEST_PHOTOS=<folder of an LFW-style set: person/photo.jpg> adds checks on real faces."""
import base64
import json
import os
import random
import subprocess
import time
import unittest
from pathlib import Path
from unittest import mock

KEY = "44" * 32
os.environ |= {"FACE_SERVICE_KEY": KEY, "BACKEND_URL": "http://127.0.0.1:9", "ALLOWED_ORIGINS": "https://www.pixoxiq.com", "FRAMES": "3"}

import app as service  # before cv2: sets the picture size limit
import cv2
import numpy as np
from fastapi.testclient import TestClient
from engine import TEMPLATE, Refused, head_turn, match

LIMITS = {"threshold": 0.5, "margin": 0.1, "liveness": 0.7}
PHOTOS = os.environ.get("FACE_TEST_PHOTOS")
BACKEND = Path(__file__).resolve().parent.parent
client = TestClient(service.app)  # not entered: no background sync


def unit(*values):
    v = np.zeros(128, np.float32)
    v[: len(values)] = values
    return v / np.linalg.norm(v)


def load(**vectors):
    rows = [{"id": i, "v": 1000 + i, "t": base64.b64encode(v.astype("<f4").tobytes()).decode()} for i, v in enumerate(vectors.values(), 1)]
    service.people = service.People().load({"model": "sface_2021dec", "version": "1", "limits": LIMITS, "people": rows})


def jpeg(img):
    return base64.b64encode(cv2.imencode(".jpg", img)[1]).decode()


count = iter(range(10**6))
ticket = lambda exp=45: service.seal("ticket", {"id": f"t{next(count)}", "exp": int(time.time()) + exp})
BLANK = [jpeg(np.full((480, 640, 3), 120, np.uint8))] * 3


def ask(frames, given=None):
    return client.post("/recognize", json={"ticket": given or ticket(), "frames": frames})


class Matching(unittest.TestCase):
    def reason(self, *args):
        with self.assertRaises(Refused) as refused:
            match(*args, 0.5, 0.1)
        return refused.exception.reason

    def test_only_a_clear_match_is_accepted(self):
        ravi, meera = unit(1), unit(0, 1)
        both = np.array([ravi, meera])
        self.assertEqual(match(unit(1, 0, 0.5), [1, 2], both, 0.5, 0.1)[0], 0)
        self.assertEqual(self.reason(unit(0, 0, 1), [1, 2], both), "not_recognized")  # stranger
        self.assertEqual(self.reason(unit(0.45, 0, 1), [1, 2], both), "not_recognized")  # weak
        self.assertEqual(self.reason(unit(1, 0.95), [1, 2], both), "ambiguous")
        self.assertEqual(self.reason(ravi, [], both[:0]), "not_recognized")  # nobody enrolled

    def test_head_turn_sign(self):
        self.assertLess(abs(head_turn(TEMPLATE)), 0.05)
        turned = TEMPLATE.copy()
        turned[2, 0] += 20
        self.assertGreater(head_turn(turned), 0.4)


class Api(unittest.TestCase):
    def setUp(self):
        load(ravi=unit(1), meera=unit(0, 1))

    def answer(self, response):
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(list(response.json()), ["result"])  # nothing readable for the tablet
        return service.unseal("result", response.json()["result"])

    def recognised(self, vector, given=None):
        with mock.patch.object(service.engine, "read", return_value=vector):
            return self.answer(ask(BLANK, given))

    def test_match_unknown_and_lookalike(self):
        given = ticket()
        answer = self.recognised(unit(1), given)
        self.assertEqual((answer["id"], answer["v"], answer["cid"]), (1, 1001, service.unseal("ticket", given)["id"]))
        self.assertIn("match", answer["ms"])
        for vector, reason in ((unit(0, 0, 1), "not_recognized"), (unit(1, 1), "ambiguous")):
            answer = self.recognised(vector)
            self.assertEqual(answer["reason"], reason)
            self.assertNotIn("id", answer)

    def test_a_ticket_works_once_even_in_parallel(self):
        from concurrent.futures import ThreadPoolExecutor

        given = ticket()
        with ThreadPoolExecutor(4) as pool:
            codes = sorted(r.status_code for r in pool.map(lambda _: ask(BLANK, given), range(4)))
        self.assertEqual(codes, [200, 401, 401, 401])

    def test_without_a_valid_ticket_nothing_is_looked_at(self):
        forged = service.seal("result", {"id": "x", "exp": time.time() + 45})
        with mock.patch.object(service.engine, "read") as read:
            for bad in ("", "x", forged, ticket(-1000)):
                self.assertIn(ask(BLANK, bad or " ").status_code, (400, 401))
            read.assert_not_called()

    def test_unusable_pictures(self):
        self.assertEqual(self.answer(ask(BLANK))["reason"], "no_face")
        self.assertEqual(self.answer(ask(["%%%"] * 3))["reason"], "bad_frames")
        self.assertEqual(self.answer(ask([base64.b64encode(b"x" * 500).decode()] * 3))["reason"], "bad_frames")
        self.assertEqual(self.answer(ask([jpeg(np.zeros((3000, 3000, 3), np.uint8))] * 3))["reason"], "bad_frames")  # memory bomb
        self.assertEqual(ask(BLANK[:1]).status_code, 400)
        self.assertEqual(ask("x").status_code, 400)
        self.assertEqual(client.post("/recognize", content=b"[]").status_code, 400)
        self.assertEqual(client.post("/recognize", content=b"x" * 6_000_001).status_code, 413)

    def test_several_dark_turned_or_printed_faces(self):
        box, points = np.array([200.0, 100, 200, 250]), TEMPLATE * 2 + [200, 100]
        turned = points.copy()
        turned[2, 0] += 60
        face = (box, points, 0.9)
        for reason, faces in (("multiple_faces", [face, face]), ("no_face", [])):
            with mock.patch.object(service.engine, "detect", return_value=faces):
                self.assertEqual(self.answer(ask(BLANK))["reason"], reason)
        for poor in ((np.array([200.0, 100, 40, 50]), points, 0.9), (box, turned, 0.9)):
            with mock.patch.object(service.engine, "detect", return_value=[poor]):
                self.assertEqual(self.answer(ask(BLANK))["reason"], "no_face")
        with mock.patch.object(service.engine, "detect", return_value=[face]), mock.patch.object(service.engine, "liveness", return_value=0.2):
            answer = self.answer(ask(BLANK))
            self.assertEqual((answer["reason"], answer["detail"]), ("not_live", "live score 0.20, needs 0.7"))

    def test_not_ready_other_websites_and_wrong_key(self):
        self.assertTrue(client.get("/health").json()["ready"])
        ok, other = (client.get("/health", headers={"Origin": o}).headers for o in ("https://www.pixoxiq.com", "https://evil.example"))
        self.assertEqual(ok["access-control-allow-origin"], "https://www.pixoxiq.com")
        self.assertNotIn("access-control-allow-origin", other)
        service.people = service.People()
        self.assertFalse(client.get("/health").json()["ready"])
        self.assertEqual(ask(BLANK).status_code, 503)
        with self.assertRaises(ValueError):
            service.people.load({"model": "other"})
        with mock.patch.object(service.urllib.request, "urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps({"data": {"sealed": "nonsense"}}).encode()
            with self.assertRaisesRegex(ValueError, "FACE_SERVICE_KEY"):
                service.sync()

    def test_messages_open_in_the_backend_and_back(self):
        script = f"process.env.JWT_SECRET='x';process.env.MONGO_URI='mongodb://x';process.env.FACE_SERVICE_URL='https://x';process.env.FACE_SERVICE_KEY='{KEY}';const m=await import('./src/services/faceService.js');console.log(JSON.stringify([m.unseal('result',process.argv[1]),m.unseal('ticket',process.argv[1]),m.seal('ticket',{{id:'é1'}})]))"
        out = subprocess.run(["node", "--input-type=module", "-e", script, service.seal("result", {"cid": "é"})], cwd=BACKEND, capture_output=True, text=True, encoding="utf-8")
        opened, mislabelled, sealed = json.loads(out.stdout.strip().splitlines()[-1])
        self.assertEqual((opened, mislabelled), ({"cid": "é"}, None))
        self.assertEqual(service.unseal("ticket", sealed), {"id": "é1"})


@unittest.skipUnless(PHOTOS, "FACE_TEST_PHOTOS not set")
class RealFaces(unittest.TestCase):
    def test_templates_agree_with_the_backend_and_poor_light_never_gives_a_wrong_name(self):
        people = sorted(d for d in Path(PHOTOS).iterdir() if d.is_dir() and len(list(d.iterdir())) > 1)
        chosen = random.Random(1).sample(people, 12)
        files = [sorted(d.iterdir()) for d in chosen]
        script = "const fs=await import('node:fs');const e=await import('./src/face/engine.js');const out=[];for(const f of process.argv.slice(1)){const i=await e.decodeImage(fs.readFileSync(f));const q=(await e.detectFaces(i)).sort((a,b)=>b.width-a.width)[0];out.push(q?Array.from(await e.embedFace(i,q)):null)}console.log(JSON.stringify(out))"
        run = subprocess.run(["node", "--input-type=module", "-e", script, *(str(f[0]) for f in files)], cwd=BACKEND, capture_output=True, text=True)
        vectors = json.loads(run.stdout.strip().splitlines()[-1])
        kept = [(np.array(v, np.float32), f) for v, f in zip(vectors, files) if v]
        self.assertGreater(len(kept), 9)
        matrix = np.array([v for v, _ in kept])

        def largest(img):
            faces = service.engine.detect(img)
            return max(faces, key=lambda f: f[0][2]) if faces else None

        wrong = 0
        for i, (vector, (first, second, *_)) in enumerate(kept):
            img = cv2.imread(str(first))
            self.assertGreater(service.engine.embed(img, largest(img)[1]) @ vector, 0.99, first.name)
            for light in (1.0, 0.35, 0.12):
                dark = cv2.convertScaleAbs(cv2.imread(str(second)), alpha=light)
                face = largest(dark)
                try:
                    wrong += bool(face) and match(service.engine.embed(dark, face[1]), kept, matrix, 0.5, 0.1)[0] != i
                except Refused:
                    pass
        self.assertEqual(wrong, 0)


if __name__ == "__main__":
    unittest.main()
