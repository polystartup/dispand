#!/usr/bin/env python3
"""Reads and writes a Tart VM's disk as Tart stores it in an OCI registry, so the image is built on Linux.

Tart pushes a VM as a manifest whose layers are its config.json, its disk cut in 512 MiB parts, each
compressed in Apple's LZ4 framing (a "bv41" header per 64 KiB block, "bv4-" for a block kept as is,
"bv4$" at the end), and its nvram.bin. Moving the blobs is `oras`'s job; this does the disk.

  tart-oci.py unpack <manifest.json> <blobs dir> <disk.img>   the disk from a pulled image's blobs
  tart-oci.py pack <disk.img> <out dir>                        the disk's layers into <out dir>, with
                                                               annotations.json for `oras push`
  tart-oci.py selftest                                         round-trips a small disk
"""

import hashlib
import json
import os
import struct
import sys

import lz4.block

DISK = "application/vnd.cirruslabs.tart.disk.v2"
PART = 512 << 20  # Tart's part size
BLOCK = 64 << 10  # Apple's LZ4 block size


class Sparse:
    """Writes a disk, seeking over zero blocks: unpacked, it takes the room of its data only."""

    def __init__(self, f):
        self.f = f

    def write(self, data):
        if data.count(0) == len(data):
            self.f.seek(len(data), 1)
        else:
            self.f.write(data)


def decode(src, out):
    prev = b""  # a block may refer back into the one before it
    while True:
        magic = src.read(4)
        if magic == b"bv4$":
            return
        if magic == b"bv41":
            size, enc = struct.unpack("<II", src.read(8))
            prev = lz4.block.decompress(src.read(enc), uncompressed_size=size, dict=prev)
        elif magic == b"bv4-":
            (size,) = struct.unpack("<I", src.read(4))
            prev = src.read(size)
        else:
            raise ValueError(f"not Apple LZ4: {magic!r}")
        out.write(prev)


def encode(data):
    out = bytearray()
    for i in range(0, len(data), BLOCK):
        raw = data[i : i + BLOCK]
        enc = lz4.block.compress(raw, store_size=False, dict=data[max(0, i - BLOCK) : i])
        out += b"bv41" + struct.pack("<II", len(raw), len(enc)) + enc if len(enc) < len(raw) else b"bv4-" + struct.pack("<I", len(raw)) + raw
    return bytes(out + b"bv4$")


def unpack(manifest, blobs, disk):
    layers = [l for l in json.load(open(manifest))["layers"] if l["mediaType"] == DISK]
    with open(disk, "wb") as out:
        for layer in layers:
            with open(os.path.join(blobs, layer["digest"].replace("sha256:", "")), "rb") as src:
                decode(src, Sparse(out))
        out.truncate()


def pack(disk, outdir):
    os.makedirs(outdir, exist_ok=True)
    annotations = {"$manifest": {"org.cirruslabs.tart.uncompressed-disk-size": str(os.path.getsize(disk))}}
    names = []
    with open(disk, "rb") as src:
        while data := src.read(PART):
            name = f"disk.{len(names):03d}"
            with open(os.path.join(outdir, name), "wb") as f:
                f.write(encode(data))
            annotations[name] = {
                "org.cirruslabs.tart.uncompressed-size": str(len(data)),
                "org.cirruslabs.tart.uncompressed-content-digest": "sha256:" + hashlib.sha256(data).hexdigest(),
            }
            names.append(name)
    json.dump(annotations, open(os.path.join(outdir, "annotations.json"), "w"))
    print("\n".join(names))


def selftest():
    import tempfile

    global PART
    PART = 3 * BLOCK + 5  # several parts, a short last block in each
    with tempfile.TemporaryDirectory() as d:
        disk = os.path.join(d, "disk.img")
        data = os.urandom(BLOCK) + bytes(2 * BLOCK) + b"tart" * 30000 + os.urandom(7)
        open(disk, "wb").write(data)
        pack(disk, os.path.join(d, "out"))
        names = sorted(n for n in os.listdir(os.path.join(d, "out")) if n.startswith("disk."))
        layers = [{"mediaType": DISK, "digest": n} for n in names]
        json.dump({"layers": layers}, open(os.path.join(d, "m.json"), "w"))
        unpack(os.path.join(d, "m.json"), os.path.join(d, "out"), os.path.join(d, "back.img"))
        assert open(os.path.join(d, "back.img"), "rb").read() == data, "round trip"
        ann = json.load(open(os.path.join(d, "out", "annotations.json")))
        assert ann["$manifest"]["org.cirruslabs.tart.uncompressed-disk-size"] == str(len(data))
        assert ann["disk.000"]["org.cirruslabs.tart.uncompressed-size"] == str(PART)
    print("ok")


if __name__ == "__main__":
    {"unpack": unpack, "pack": pack, "selftest": selftest}[sys.argv[1]](*sys.argv[2:])
