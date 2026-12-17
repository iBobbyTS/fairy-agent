import argparse
import json
import shutil
import sys
from pathlib import Path

from common import hash_file
from guest import SOURCE, TLS as SERVER_TLS, read_release
from nas import COMPOSE, TLS_FILES as CLIENT_TLS


def copy_files(target, entries):
    if target.exists():
        raise ValueError("Create the bundle in a new directory.")
    for source, name in entries:
        if not source.is_file() or source.is_symlink():
            raise ValueError(f"Missing bundle source for {name}.")
    target.mkdir(mode=0o700, parents=True)
    for source, name in entries:
        dest = target / name
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        dest.chmod(0o600)


def assemble():
    parser = argparse.ArgumentParser()
    modes = parser.add_subparsers(dest="mode", required=True)
    guest = modes.add_parser("guest")
    guest.add_argument("target", type=Path)
    guest.add_argument("config", type=Path)
    guest.add_argument("node_tar", type=Path)
    guest.add_argument("docker_tar", type=Path)
    guest.add_argument("task_tar", type=Path)
    guest.add_argument("tls", type=Path)
    guest.add_argument("--node-sha256", required=True)
    guest.add_argument("--docker-sha256", required=True)
    guest.add_argument("--documents-image", type=Path, help="docker image save archive of the offline parser")
    nas = modes.add_parser("nas")
    nas.add_argument("target", type=Path)
    nas.add_argument("config", type=Path)
    nas.add_argument("--tls", type=Path)
    args = parser.parse_args()
    executor = Path(__file__).resolve().parent.parent
    if args.mode == "guest":
        if hash_file(args.node_tar) != args.node_sha256 or hash_file(args.docker_tar) != args.docker_sha256:
            raise ValueError("Runtime archive does not match the approved digest.")
        entries = [(args.config, "release.json"), (args.node_tar, "node.tar.xz"),
                   (args.docker_tar, "docker.tgz"), (args.task_tar, "task.tar.gz")]
        if ("documentsImageId" in json.loads(args.config.read_text())) != bool(args.documents_image):
            raise ValueError("Provide --documents-image exactly when documentsImageId is configured.")
        if args.documents_image:
            entries.append((args.documents_image, "documents.tar.gz"))
        entries += [(executor / name, f"executor/{name}") for name in SOURCE]
        entries += [(args.tls / name, f"tls/{name}") for name in SERVER_TLS]
        copy_files(args.target, entries)
        read_release(args.target)
        checksum = args.target / "SHA256SUMS"
        checksum.write_text("".join(f"{hash_file(args.target / path)}  {path}\n" for _, path in entries))
        checksum.chmod(0o600)
    else:
        data = json.loads(args.config.read_text())
        if bool(data.get("vmmUrl")) != bool(args.tls):
            raise ValueError("Provide client TLS exactly when configuring a VMM origin.")
        entries = [(args.config, "nas.json")]
        entries += [(executor.parent / name, name) for name in COMPOSE]
        if args.tls:
            entries += [(args.tls / name, f"tls/{name}") for name in CLIENT_TLS]
        copy_files(args.target, entries)
    print(f"Prepared {args.mode} bundle in {args.target}")


if __name__ == "__main__":
    try:
        assemble()
    except (ValueError, OSError, KeyError) as error:
        sys.exit(str(error))
