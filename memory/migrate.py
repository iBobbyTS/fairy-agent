"""One-shot, offline retirement of superseded Fairy Memory files (not part of the service)."""
import argparse
from contextlib import closing, ExitStack
import hashlib
from pathlib import Path
import sqlite3
import stat


LEGACY = {
    "memory.sqlite3": {"memories", "deleted_memory_sources"},
    "memory.sqlite3.dreams": {"spaces", "facts", "pending", "receipts"},
    "memory.sqlite3.topics": {"spaces", "facts", "pending", "receipts"},
}


DREAM_TABLES = {"spaces", "receipts", "routes", "pending", "facts", "sources", "edges", "changes",
                "superseded", "retired_values", "blocked", "document_vectors", "vector_owners", "fact_vectors"}


def inventory(directory):
    """Read metadata only. Never follow links or guess what an unfamiliar DB contains."""
    if not directory.is_absolute() or directory.resolve(strict=True) != directory or not directory.is_dir():
        raise ValueError("use the absolute physical path of the stopped Memory data volume")
    result = {}
    for name, required in LEGACY.items():
        path = directory / name
        for suffix in ("", "-wal", "-shm", "-journal"):
            file = directory / (name + suffix)
            try:
                info = file.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or file.resolve() != file:
                raise ValueError(f"unsafe file: {file}")
            if suffix and path not in result:
                raise ValueError(f"orphan SQLite sidecar: {file}")
            if not suffix:
                with closing(sqlite3.connect(file.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
                    allowed = required if name == "memory.sqlite3" else DREAM_TABLES
                    user_tables = {t for t in tables if not t.startswith("sqlite_")}
                    if not required <= user_tables <= allowed:
                        raise ValueError(f"not an old Fairy Memory store: {file}")
            result[file] = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
    return result


def retire(directory, apply=None):
    files = inventory(directory)
    if not files:
        print("No legacy Memory files found.")
        return
    for path, (_, _, size, _) in files.items():
        print(f"{size} bytes  {path}")
    plan = hashlib.sha256(repr(list(files.items())).encode()).hexdigest()
    if apply is None:
        print(f"Dry run. Stop all writers; confirm the paths and backup, then repeat with --apply {plan}")
        return plan
    if apply != plan:
        raise ValueError("inventory changed; preview again")
    # Run in the same Linux mount as the stopped service, not over a file share.
    import fcntl
    with ExitStack() as stack:
        for path, expected in files.items():
            handle = stack.enter_context(path.open("r+b"))
            fcntl.lockf(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            info = path.lstat()
            if (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns) != expected or info.st_nlink != 1:
                raise ValueError(f"file changed: {path}")
        # Sidecars first, so a partial removal remains identifiable on a fresh preview.
        for path in reversed(files):
            path.unlink()
    print("Retired listed files. No current Dream database or conversation files were selected.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="absolute path to stopped Memory volume")
    parser.add_argument("--apply", metavar="PREVIEW_DIGEST")
    args = parser.parse_args()
    try:
        retire(args.directory, args.apply)
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.error(str(exc))
