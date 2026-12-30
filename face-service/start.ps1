# Starts the face service. First time: see README.md
Set-Location $PSScriptRoot
if (-not (Test-Path .\certs\server.crt)) { throw 'No certificate yet. Run: .\.venv\Scripts\python make_cert.py <IP address of this computer>' }
$port = 8443
if (Test-Path .\.env) { $line = Select-String -Path .\.env -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1; if ($line) { $port = $line.Matches[0].Groups[1].Value } }
& .\.venv\Scripts\python -m uvicorn app:app --host 0.0.0.0 --port $port --ssl-certfile certs\server.crt --ssl-keyfile certs\server.key --no-access-log --no-server-header
