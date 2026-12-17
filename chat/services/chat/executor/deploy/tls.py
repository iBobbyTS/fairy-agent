import argparse
import re
import shutil
import sys
import tempfile
from pathlib import Path

from common import atomic, output, run, save_json
from guest import private_ip


def generate():
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("listen_ip")
    parser.add_argument("--dns")
    args = parser.parse_args()
    address = private_ip(args.listen_ip)
    if args.dns is not None and not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?", args.dns):
        raise ValueError("Invalid server DNS name.")
    if args.target.exists():
        raise ValueError("Use a new output directory for first-time TLS material.")
    args.target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tls-setup-", dir=args.target.parent) as temp:
        stage = Path(temp) / "tls"
        ca, server, client = (stage / name for name in ("private-ca", "server", "chat"))
        for directory in (ca, server, client):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        run("openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-out", ca / "ca.key")
        (ca / "ca.key").chmod(0o600)
        ca_conf = ca / "ca.cnf"
        atomic(ca_conf, b"[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\n"
                        b"basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
                        b"subjectKeyIdentifier=hash\n")
        run("openssl", "req", "-x509", "-new", "-sha256", "-days", "1825",
            "-key", ca / "ca.key", "-subj", "/CN=Chat Executor Private CA", "-config", ca_conf, "-out", ca / "ca.pem")
        for directory, name, purpose in ((server, "server", "serverAuth"), (client, "chat", "clientAuth")):
            key = directory / f"{name}.key"
            req = directory / f"{name}.csr"
            leaf = directory / f"{name}.pem"
            extensions = ("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                          f"extendedKeyUsage={purpose}\nsubjectKeyIdentifier=hash\n"
                          "authorityKeyIdentifier=keyid,issuer\n")
            if purpose == "serverAuth":
                extensions += "subjectAltName=IP:" + address
                if args.dns:
                    extensions += ",DNS:" + args.dns
                extensions += "\n"
            ext = directory / "leaf.ext"
            atomic(ext, extensions.encode())
            run("openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-out", key)
            key.chmod(0o600)
            run("openssl", "req", "-new", "-sha256", "-key", key, "-subj", f"/CN=Chat Executor {name}", "-out", req)
            run("openssl", "x509", "-req", "-sha256", "-days", "397", "-in", req,
                "-CA", ca / "ca.pem", "-CAkey", ca / "ca.key", "-CAcreateserial", "-extfile", ext, "-out", leaf)
            run("openssl", "verify", "-purpose", "sslserver" if name == "server" else "sslclient",
                "-CAfile", ca / "ca.pem", leaf)
            shutil.copyfile(ca / "ca.pem", directory / "ca.pem")
            for path in directory.iterdir():
                path.chmod(0o600)
            req.unlink()
            ext.unlink()
        pin = output("openssl", "x509", "-noout", "-fingerprint", "-sha256", "-in", client / "chat.pem").split("=", 1)[1]
        save_json(stage / "tls-endpoint.json", {"listenHost": address, "clientFingerprint256": pin})
        ca_conf.unlink()
        stage.rename(args.target)
    print(f"Created TLS material in {args.target}. Keep private-ca on the authorized operator machine.")


if __name__ == "__main__":
    try:
        generate()
    except (ValueError, OSError, IndexError) as error:
        sys.exit(str(error))
