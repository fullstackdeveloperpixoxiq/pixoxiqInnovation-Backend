# Kiosk face service

Recognises employees for the kiosk's face login on a computer **in the factory network**, so camera
pictures never go over the internet. It is optional: without it the backend recognises faces itself.

```
Tablet (Chrome, www.pixoxiq.com/kiosk)
  |  1. one-time ticket  <------------------------------  Backend (Render)
  |  2. 3 pictures + ticket  -->  Face service (this)       ^      |
  |  3. sealed answer        <--  finds, checks, matches    |      | consent, templates (encrypted),
  |  4. sealed answer  ------------------------------------ +      | Odoo check, session, audit log
                                  Face service  -- templates every 30 s, sealed --> Backend
```

- The tablet cannot read or change the sealed answer (AES-256-GCM, bound to the one-time ticket). The
  backend decides: ticket unused, consent present, employee enabled and active in Odoo, same photo.
- Employees are enrolled by HR in the admin panel (Kiosk Face Login), from the Odoo photo. The template
  is made then, not at sign-in. A missing or poor photo is reported to HR; the limits never change.
- If this computer is off, employees use ID + PIN. Pictures are then **not** sent to the backend instead.
- It records no attendance and never contacts Odoo.

## Install (Windows, once)

Needs 64-bit Python 3.13, Git, and a computer that stays on, with a **fixed IP address** (reserve it in
the router). In PowerShell:

```powershell
git clone https://github.com/fullstackdeveloperpixoxiq/pixoxiqInnovation-Backend.git
cd pixoxiqInnovation-Backend\face-service
py -3.13 -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
copy .env.example .env
.\.venv\Scripts\python -c "import secrets; print(secrets.token_hex(32))"   # the shared key
notepad .env                                                               # paste it as FACE_SERVICE_KEY
.\.venv\Scripts\python make_cert.py 192.168.1.50                           # this computer's IP address
.\.venv\Scripts\python benchmark.py                                        # speed on this computer
```

Allow the tablets through the firewall (PowerShell as administrator; private networks only):

```powershell
New-NetFirewallRule -DisplayName "PIXOXIQ face service" -Direction Inbound -Protocol TCP -LocalPort 8443 -Action Allow -Profile Private
```

## Start

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

`N employee(s) loaded` means it is connected. To start it with Windows: Task Scheduler > Create Task >
trigger "At startup", action `powershell.exe -ExecutionPolicy Bypass -File <folder>\start.ps1`,
"Run whether user is logged on or not".

## Switch it on

Do this last: every tablet uses the service from then on. On the backend (Render > Environment):

```
FACE_SERVICE_URL=https://192.168.1.50:8443
FACE_SERVICE_KEY=<the same key>
```

To go back, delete `FACE_SERVICE_URL` and reload the tablets.

## Android tablet

1. Connect it to the same network as the computer.
2. Copy `certs\tablet-ca.crt` to it. Settings > Security > Encryption & credentials > Install a certificate >
   **CA certificate** (names differ a little per brand; Android asks for a screen lock). Never copy `server.key`.
3. In Chrome open `https://192.168.1.50:8443/health`. It must show `"ready":true` without a warning.
4. Open `https://www.pixoxiq.com/kiosk`. Allow the **camera** and, when Chrome asks, access to devices on
   the **local network**.
5. Sign in. Admin panel > Kiosk Face Login > History shows the time each sign-in took.

The certificate is valid for 2 years and only for the given address. After that, or when the address
changes, run `make_cert.py` again and install the new file.

## Settings

See `.env.example`: detection size, picture size, number of pictures, sync interval. The match limits are
set on the backend (`FACE_MATCH_THRESHOLD`, `FACE_MATCH_MARGIN`, `FACE_LIVENESS_THRESHOLD`).

Hardware acceleration (optional, not tested): replace `onnxruntime` by `onnxruntime-directml` and set
`ONNX_PROVIDER=DmlExecutionProvider`. Compare with `benchmark.py`; these models are small and a CPU is
normally enough. An unavailable provider falls back to the CPU.

## Tests

```powershell
.\.venv\Scripts\python -m pip install -r requirements-dev.txt
.\.venv\Scripts\python -m unittest test_service
```

`FACE_TEST_PHOTOS=<folder>` adds a check on real faces; use a public set such as LFW, not employees.
The backend's side is tested in `test/faceLogin.test.js`.

## Measured

On an Intel Core (12th gen) Windows laptop, **not on the factory computer or the tablet**:

| | |
| --- | --- |
| Three pictures, 640 px: detect 27, liveness 7, templates 28, compare with 1000 people 0.1 | 67 ms |
| Whole sign-in with a simulated camera, browser, backend and service on that one busy laptop (service part 224 to 289 ms) | 0.47 to 0.54 s |
| 8 sign-ins at the same moment, there | 0.7 to 2.7 s |
| LFW, 280 enrolled from one photo, 434 other photos of them | 414 recognised, 20 refused, 0 wrong |
| LFW, 204 strangers | 0 accepted |

LFW are press photos. Factory light, helmets, masks and the tablet's camera will give other numbers.

## Security and privacy

- **Photos and videos of a person:** two small models judge whether each picture shows a live face. They
  stop many prints and screens, **not all**. Face matching alone does not stop them. Where that risk
  matters, turn face login off and use ID + PIN.
- Pictures and templates are only in this computer's memory; nothing is written to disk. Logs hold times,
  never names. Templates leave the backend only for this service, encrypted with the shared key.
- `.env` holds that key: whoever has it can fetch templates and forge sign-ins. Limit who can log in to this
  computer. If it leaks, set a new key in both places.
- Consent withdrawn or an employee disabled: refused by the backend at once, and gone from memory here at
  the next sync (30 seconds). While the backend cannot be reached, templates stay in memory until a restart.
- An employee archived in Odoo is normally caught within seconds of signing in, when Odoo is asked again;
  if Odoo is down, within the backend's grace time (`FACE_ODOO_GRACE_MINUTES`).

## Licences

| Component | Licence |
| --- | --- |
| YuNet (`yunet.onnx`) | MIT |
| SFace (`sface.onnx`) | Apache-2.0 |
| MiniFASNet (`minifasnet_*.onnx`) | Apache-2.0 |
| FastAPI, onnxruntime, pydantic, h11, anyio | MIT |
| Uvicorn, Starlette, NumPy, click, idna, protobuf | BSD (NumPy also bundles MIT, Zlib, 0BSD and CC0 parts) |
| OpenCV (`opencv-python-headless`), flatbuffers | Apache-2.0 (the OpenCV package bundles FFmpeg, LGPL) |
| cryptography | Apache-2.0 or BSD-3-Clause |

These allow commercial use. The model licences cover the files; their authors do not state the terms of
the face pictures they were trained on, so ask a lawyer if that matters to you.
