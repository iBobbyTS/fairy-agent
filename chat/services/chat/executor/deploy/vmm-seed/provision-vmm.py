#!/usr/bin/env python3
"""Import a prepared image and configure a fresh DSM VMM guest."""

import argparse
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import time
import uuid

GUEST = "SYNO.Virtualization.API.Guest"
IMAGE = GUEST + ".Image"
POOL_DEFAULTS = Path(__file__).resolve().parent.parent / "vmm-pool.defaults.json"


def api(name, method, **params):
    options = [f"{key}={json.dumps(value, separators=(',', ':'))}" for key, value in params.items()]
    result = subprocess.run(
        ["sudo", "-n", "/usr/syno/bin/synowebapi", "--exec",
         f"api={name}", f"method={method}", "version=1", *options],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=35,
    )
    reply = json.loads(result.stdout)
    if not reply.get("success"):
        raise ValueError(f"{name} {method} failed: {reply.get('error')}")
    return reply.get("data", {})


def finish(task_id, required):
    expires = time.monotonic() + 600
    while time.monotonic() < expires:
        state = api("SYNO.Virtualization.API.Task.Info", "get", task_id=task_id)
        if state.get("finish"):
            result = state.get("task_info", {}).get(required)
            if not result:
                raise ValueError("DSM finished the import or creation without a resource ID.")
            return str(uuid.UUID(result))
        time.sleep(3)
    raise TimeoutError("DSM did not finish the import or creation within 10 minutes.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--share-image", required=True, help="File Station path such as /docker/release/disk.vmdk")
    parser.add_argument("--image-name", required=True)
    parser.add_argument("--guest-name", default="agent-executor")
    parser.add_argument("--storage-id", type=uuid.UUID, required=True)
    parser.add_argument("--network-id", type=uuid.UUID, required=True)
    parser.add_argument("--cpus", type=int, default=2)
    parser.add_argument("--pool-config", type=Path, default=POOL_DEFAULTS,
                        help="Read vmMemoryMiB from this pool configuration.")
    parser.add_argument("--memory-mib", type=int, help="Override the pool memory setting for this guest.")
    parser.add_argument("--pool-member", action="store_true", help="Turn off DSM autostart for a dedicated execution guest.")
    args = parser.parse_args()
    if args.memory_mib is None:
        try:
            settings = json.loads(args.pool_config.read_text())
            if "policy" in settings:
                settings = {**json.loads(POOL_DEFAULTS.read_text()), **settings["policy"]}
            args.memory_mib = settings["vmMemoryMiB"]
        except (KeyError, OSError, TypeError, ValueError):
            parser.error("Cannot read vmMemoryMiB from the pool configuration.")
    if any(not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}", name)
           for name in (args.guest_name, args.image_name)):
        parser.error("Use simple VMM object names.")
    path = PurePosixPath(args.share_image)
    if not path.is_absolute() or len(path.parts) < 3 or ".." in path.parts or path.suffix != ".vmdk":
        parser.error("Specify a VMDK path in a NAS share.")
    if (not 1 <= args.cpus <= 8 or type(args.memory_mib) is not int
            or not 2048 <= args.memory_mib <= 32768):
        parser.error("Guest resources are out of bounds.")
    storage = str(args.storage_id)
    network = str(args.network_id)
    description = "Agent Chat executor; seeded disk " + args.image_name
    matches = [guest for guest in api(GUEST, "list").get("guests", [])
               if guest.get("guest_name") == args.guest_name]
    if matches:
        guest = api(GUEST, "get", guest_name=args.guest_name)
        if guest.get("description") != description:
            raise ValueError("A guest with the requested name belongs to another deployment.")
        guest_id = str(uuid.UUID(guest["guest_id"]))
        if guest.get("status") != "shutdown":
            print(json.dumps({"guest_id": guest_id, "status": guest["status"]}))
            return
    else:
        images = [image for image in api(IMAGE, "list").get("images", [])
                  if image.get("image_name") == args.image_name]
        if images:
            image, = images
            if image.get("type") != "disk" or not any(
                item.get("status") == "online" and item.get("storage_id") == storage
                for item in image.get("storages", [])
            ):
                raise ValueError("The named image is unavailable on the selected storage.")
            image_id = str(uuid.UUID(image["image_id"]))
        else:
            job = api(IMAGE, "create", type="disk", ds_file_path=str(path), image_name=args.image_name,
                      storage_ids=[storage])
            image_id = finish(job["task_id"], "image_id")
        job = api(GUEST, "create", storage_id=storage, guest_name=args.guest_name,
                  vdisks=[{"create_type": 1, "image_id": image_id, "controller": 1}],
                  vnics=[{"network_id": network, "model": 1}])
        guest_id = finish(job["task_id"], "guest_id")
    api(GUEST, "set", guest_id=guest_id, vcpu_num=args.cpus, vram_size=args.memory_mib,
        description=description, **({"autorun": 0} if args.pool_member else {}))
    guest = api(GUEST, "get", guest_id=guest_id)
    if (guest.get("vcpu_num") != args.cpus or guest.get("vram_size") != args.memory_mib
            or guest.get("status") != "shutdown" or (args.pool_member and guest.get("autorun") != 0)):
        raise ValueError("The stopped guest configuration did not match the request.")
    # The public create API defaults to E1000 even when a model is supplied.
    # Use the installed management interface's explicit NIC edit for cloud kernels.
    settings = api("SYNO.Virtualization.Guest", "get_setting", guest_id=guest_id)
    adapters = settings.get("vnics", [])
    if len(adapters) != 1 or adapters[0].get("network_id") != network:
        raise ValueError("Expected the deployment's single NIC on the selected network.")
    nic = adapters[0]
    if nic.get("vnic_type") != 1:
        api("SYNO.Virtualization.Guest", "set", guest_id=guest_id,
            vnics_edit=[{"vnic_id": str(uuid.UUID(nic["vnic_id"])), "network_id": network,
                         "vnic_type": 1, "prefer_sriov": False, "type": "edit"}])
    settings = api("SYNO.Virtualization.Guest", "get_setting", guest_id=guest_id)
    adapters = settings.get("vnics", [])
    if len(adapters) != 1 or adapters[0].get("vnic_type") != 1 or adapters[0].get("network_id") != network:
        raise ValueError("The stopped guest does not have the configured VirtIO NIC.")
    print(json.dumps({"guest_id": guest_id, "status": guest["status"],
                      "vcpu": guest["vcpu_num"], "memoryMiB": guest["vram_size"], "nic": "virtio"}))


if __name__ == "__main__":
    main()
