import argparse
import gzip
import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from common import hash_file, image_id, image_identity, output, release_name, run, save_json, verify_manifest
from nas import ARCHIVE, BUILD_FILES, COMPOSE, SERVICES, check_templates


CHAT = Path(__file__).resolve().parents[2]
ROOT = CHAT.parent.parent
PLATFORM = 'linux/amd64'


def tag(service, release):
    return f'agent-nas/{service}:{release}'


def target_image(reference):
    platform, digest = image_identity(output('docker', 'image', 'inspect', reference))
    if platform != PLATFORM:
        raise ValueError(f'{reference} targets {platform}, expected {PLATFORM}.')
    return image_id(digest)


def build_image(target, reference, source):
    run('docker', 'buildx', 'build', '--platform', PLATFORM, '--load', '--provenance=false',
        '--file', CHAT / 'Dockerfile', '--target', target, '--tag', reference,
        '--label', f'org.opencontainers.image.revision={source}', ROOT)
    return target_image(reference)


def companion_images(manifest):
    previous = json.loads(manifest.read_text())
    previous_release = release_name(previous['release'])
    companions = {}
    for service in SERVICES[1:]:
        reference = tag(service, previous_release)
        companions[service] = reference
    # Docker's OCI store can report a manifest ID while the NAS loader uses
    # the configuration digest. The transferred archive is the authority.
    with tempfile.TemporaryDirectory(prefix='chat-companion-images-') as directory:
        archive = Path(directory) / ARCHIVE
        save_archive(archive, companions.values())
        archived = archive_config_ids(archive)
    for service, reference in companions.items():
        if archived.get(reference) != image_id(previous['imageIds'][service]):
            raise ValueError(f'The local image {reference} differs from its recorded image ID.')
    return companions


def save_archive(path, references):
    with subprocess.Popen(['docker', 'image', 'save', *references], stdout=subprocess.PIPE) as process:
        with gzip.open(path, 'wb', compresslevel=3) as archive:
            shutil.copyfileobj(process.stdout, archive, length=1024 * 1024)
        if process.wait():
            raise ValueError('Docker could not export the NAS images.')

def archive_config_ids(path):
    result = {}
    with tarfile.open(path, 'r:gz') as archive:
        manifest = json.load(archive.extractfile('manifest.json'))
        for image in manifest:
            # Some Docker save formats leave repository tags to the OCI index.
            tags = image.get('RepoTags') or []
            if not tags:
                continue
            config = archive.extractfile(image['Config']).read()
            parsed = json.loads(config)
            if (parsed['os'], parsed['architecture']) != ('linux', 'amd64'):
                raise ValueError('The NAS archive includes a non-amd64 image.')
            digest = 'sha256:' + hashlib.sha256(config).hexdigest()
            for reference in tags:
                if reference in result:
                    raise ValueError(f'The NAS archive includes duplicate image {reference}.')
                result[reference] = digest
    return result


def check_context(root=ROOT):
    """Check the explicit shared-source allowlist before spending time on cross-builds."""
    chat = root / "services/chat"
    required = set()
    for package in (root / "packages/ui", root / "packages/contracts"):
        manifest = package / "package.json"
        required.add(manifest)
        required.update(package / file for file in json.loads(manifest.read_text())["exports"].values())
    required.update(chat / "executor" / file for file in (
        "client.mjs", "client.d.mts", "broker-target.mjs", "broker-target.d.mts"))
    rules = (chat / "Dockerfile.dockerignore").read_text().splitlines()
    for path in sorted(required):
        relative = path.relative_to(root).as_posix()
        if not path.is_file() or path.is_symlink() or "!" + relative not in rules:
            raise ValueError(f"Missing source or explicit Docker allowlist entry: {relative}")
    for pattern in ("packages/runtime/*.mjs", "packages/runtime/*.d.mts", "packages/runtime/adapters/*.mjs"):
        if "!" + pattern not in rules or not any(root.glob(pattern)):
            raise ValueError(f"Missing shared runtime sources or Docker allowlist entry: {pattern}")
    build_stage = (chat / "Dockerfile").read_text().split("RUN npm run build:host --workspace agent-chat")[0]
    if "COPY packages/runtime/ ./packages/runtime/" not in build_stage.splitlines():
        raise ValueError("Chat build stage must copy the shared Fairy runtime.")
    if "COPY packages/ui/ ./packages/ui/" not in build_stage.splitlines():
        raise ValueError("Chat build stage must copy the allowed packages/ui directory.")
    copied = set()
    for line in build_stage.splitlines():
        parts = line.split()
        if parts[:1] == ["COPY"] and parts[-1] == "./packages/contracts/":
            copied.update(parts[1:-1])
    for path in required:
        if path.parent == root / "packages/contracts" and path.relative_to(root).as_posix() not in copied:
            raise ValueError(f"Chat build stage must copy the shared contract: {path.name}")


def shared_sources(action):
    run('node', 'tools/shared.mjs', action, 'chat', cwd=ROOT.parent)


def dirty_sources():
    shared = json.loads(output('node', 'tools/shared.mjs', 'inputs', 'chat', cwd=ROOT.parent))
    return output('git', '-C', ROOT.parent, 'status', '--porcelain', '--', ROOT.name, *shared)


def build(release, target, reuse):
    release = release_name(release)
    if target.exists():
        raise ValueError('Choose a new bundle output directory.')
    source = output('git', '-C', ROOT, 'rev-parse', 'HEAD')
    if dirty_sources():
        raise ValueError('Commit the Chat release sources before building a NAS bundle.')
    shared_sources('sync')
    check_context()
    companions = companion_images(reuse) if reuse else {}
    for service in SERVICES:
        reference = tag(service, release)
        if service in companions:
            run('docker', 'image', 'tag', companions[service], reference)
            target_image(reference)
        else:
            build_target = 'documents-relay' if service == 'documents' else service
            build_image(build_target, reference, source)
    # Git status covers the canonical packages but not their ignored Docker inputs.
    shared_sources('check')
    if output('git', '-C', ROOT, 'rev-parse', 'HEAD') != source or dirty_sources():
        raise ValueError('The release source changed while building the images.')

    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.chat-nas-', dir=target.parent) as stage:
        bundle = Path(stage) / 'bundle'
        bundle.mkdir(mode=0o700)
        for name in COMPOSE:
            shutil.copyfile(CHAT / name, bundle / name)
        save_archive(bundle / ARCHIVE, [tag(service, release) for service in SERVICES])
        archived = archive_config_ids(bundle / ARCHIVE)
        images = {service: archived[tag(service, release)] for service in SERVICES}
        save_json(bundle / 'nas.json', {'release': release, 'imageIds': images})
        save_json(bundle / 'build.json', {
            'sourceCommit': source,
            'platform': PLATFORM,
        })
        (bundle / 'SHA256SUMS').write_text(''.join(f'{hash_file(bundle / name)}  {name}\n' for name in BUILD_FILES))
        bundle.rename(target)
    print(f'Prepared {PLATFORM} Chat release {release} at {target}')


def check(bundle):
    verify_manifest(bundle, BUILD_FILES)
    check_templates(bundle)
    config = json.loads((bundle / 'nas.json').read_text())
    if set(config['imageIds']) != set(SERVICES):
        raise ValueError('NAS archive must contain the three Chat images.')
    release = release_name(config['release'])
    for service in SERVICES:
        print(tag(service, release), image_id(config['imageIds'][service]))


def main():
    parser = argparse.ArgumentParser(description='Build or verify an off-NAS Chat image bundle.')
    modes = parser.add_subparsers(dest='mode', required=True)
    make = modes.add_parser('build')
    make.add_argument('release')
    make.add_argument('output', type=Path)
    make.add_argument('--reuse-companions', type=Path, metavar='PRIOR_NAS_JSON',
                      help='retag verified local sandbox and documents relay images')
    verify = modes.add_parser('check')
    verify.add_argument('bundle', type=Path)
    modes.add_parser('image-identity', help='read a Docker image inspection from standard input')
    modes.add_parser('check-context', help='check Docker inputs without building or publishing')
    args = parser.parse_args()
    if args.mode == 'build':
        build(args.release, args.output.absolute(), args.reuse_companions)
    elif args.mode == 'check':
        check(args.bundle)
    elif args.mode == 'check-context':
        shared_sources('check')
        check_context()
        print('Chat Docker shared sources: OK')
    else:
        print(*image_identity(sys.stdin.read()))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f'NAS bundle failed: {error}')
