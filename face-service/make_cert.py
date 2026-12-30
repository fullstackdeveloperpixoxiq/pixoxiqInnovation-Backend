"""Creates the HTTPS certificate of this computer:  python make_cert.py 192.168.1.50 [name ...]

certs/tablet-ca.crt goes on the tablets. Its private key is never saved, and it is only valid for
the addresses given here, so it cannot be misused for other websites."""
import ipaddress
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

if len(sys.argv) < 2:
    sys.exit(__doc__)
addresses, networks = [], []
for value in sys.argv[1:]:
    try:
        ip = ipaddress.ip_address(value)
        addresses.append(x509.IPAddress(ip))
        networks.append(x509.IPAddress(ipaddress.ip_network(ip)))
    except ValueError:
        addresses.append(x509.DNSName(value))
        networks.append(x509.DNSName(value))

now = datetime.now(timezone.utc)
name = lambda text: x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, text)])
usage = lambda **on: x509.KeyUsage(**{k: on.get(k, False) for k in ("digital_signature", "content_commitment", "key_encipherment", "data_encipherment", "key_agreement", "key_cert_sign", "crl_sign", "encipher_only", "decipher_only")})
ca_key, key = ec.generate_private_key(ec.SECP256R1()), ec.generate_private_key(ec.SECP256R1())


def certificate(subject, public_key, days):
    return (
        x509.CertificateBuilder().subject_name(name(subject)).issuer_name(name("PIXOXIQ kiosk face service CA")).public_key(public_key)
        .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=days))
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(public_key), False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), False)
    )


ca = (
    certificate("PIXOXIQ kiosk face service CA", ca_key.public_key(), 730)
    .add_extension(x509.BasicConstraints(ca=True, path_length=0), True)
    .add_extension(usage(key_cert_sign=True, crl_sign=True), True)
    .add_extension(x509.NameConstraints(permitted_subtrees=networks, excluded_subtrees=None), True)
    .sign(ca_key, hashes.SHA256())
)
cert = (
    certificate("PIXOXIQ kiosk face service", key.public_key(), 729)
    .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
    .add_extension(usage(digital_signature=True), True)
    .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
    .add_extension(x509.SubjectAlternativeName(addresses), False)
    .sign(ca_key, hashes.SHA256())
)
folder = Path(__file__).resolve().parent / "certs"
folder.mkdir(exist_ok=True)
pem = serialization.Encoding.PEM
(folder / "server.key").write_bytes(key.private_bytes(pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
(folder / "server.crt").write_bytes(cert.public_bytes(pem))
(folder / "tablet-ca.crt").write_bytes(ca.public_bytes(pem))
print(f"Created in {folder}, valid until {now + timedelta(days=729):%d %b %Y}. Install tablet-ca.crt on each tablet.")
