# Minimal GLB reader (numpy only): JSON header + accessors as arrays. Shared by build.py and verify.py.
import json
import struct

import numpy as np

_DT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_NC = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


class Glb:
    def __init__(self, path):
        with open(path, "rb") as f:
            data = f.read()
        magic, _version, _length = struct.unpack_from("<4sII", data, 0)
        if magic != b"glTF":
            raise ValueError(path + ": not a GLB")
        n, _kind = struct.unpack_from("<I4s", data, 12)
        self.json = json.loads(data[20:20 + n])
        off = 20 + n
        m, _kind = struct.unpack_from("<I4s", data, off)
        self.bin = data[off + 8:off + 8 + m]
        self.size = len(data)

    def accessor(self, index):
        a = self.json["accessors"][index]
        view = self.json["bufferViews"][a["bufferView"]]
        dt = np.dtype(_DT[a["componentType"]])
        nc = _NC[a["type"]]
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = view.get("byteStride", 0)
        if stride and stride != dt.itemsize * nc:
            raw = np.frombuffer(self.bin, dtype=np.uint8, count=stride * a["count"], offset=start)
            raw = raw.reshape(a["count"], stride)[:, :dt.itemsize * nc].copy()
            out = raw.view(dt).reshape(a["count"], nc)
        else:
            out = np.frombuffer(self.bin, dtype=dt, count=a["count"] * nc, offset=start).reshape(a["count"], nc)
        if a.get("normalized"):
            out = out.astype(np.float64) / np.iinfo(dt).max
        return out
