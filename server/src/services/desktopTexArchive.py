"""Read official TeX Live indexes and unpack data only. Never run tlmgr or package code."""
import hashlib
import io
import json
import lzma
import os
import re
import sys
import tarfile
from pathlib import Path

MIB = 1024 * 1024
PACKAGE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9+_.-]{0,99}")
CHECKSUM = re.compile(r"[0-9a-f]{128}")
# Only TeX search trees and data formats. No scripts, native code, configuration
# for the host, installer/post actions, generated formats or executable wrappers.
ROOTS = set("tex bibtex pbibtex makeindex fonts metafont metapost dvips".split())
EXTENSIONS = set((
    "sty cls tex ltx def cfg fd clo lco ldf ini dat txt trsl dfu mld hyp dcl "
    "bst bib bbx cbx dbx lbx bbl ist gst mbs tikz pgf mp mf mps pro enc map "
    "tfm vf otf ttf afm pfb pfm tec cmap fontspec pdf eps png jpg jpeg svg "
    "rtx fdx etx cpx cpa sto mlo tdf csv dict prf 4ht inf xdy"
).split())


def read_xz(filename, max_compressed, max_output, checksum=None):
    file = Path(filename)
    if not 0 < file.stat().st_size <= max_compressed:
        raise ValueError("压缩文件大小超限")
    compressed = file.read_bytes()
    if checksum and hashlib.sha512(compressed).hexdigest() != checksum:
        raise ValueError("宏包 SHA-512 校验失败")
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=128 * MIB)
    data = decoder.decompress(compressed, max_length=max_output + 1)
    if len(data) > max_output or not decoder.eof or decoder.unused_data:
        raise ValueError("压缩数据不完整或展开后超限")
    return data


def safe_path(name):
    parts = name.split("/")
    return (len(name) <= 512 and all(
        part and not part.startswith(".") and not part.endswith((".", " "))
        and not re.search(r'[\x00-\x1f<>:"\\|?*~]', part)
        and not os.path.isreserved(part)
        for part in parts))


def allowed(name):
    return (safe_path(name) and name.partition("/")[0] in ROOTS
            and name.rpartition(".")[2].lower() in EXTENSIONS)


def index(year):
    raw = read_xz("index.xz", 12 * MIB, 64 * MIB)
    sha = Path("index.sha512").read_text("ascii").split()[0]
    if hashlib.sha512(raw).hexdigest() != sha:
        raise ValueError("TeX Live 索引 SHA-512 校验失败")
    records = raw.decode("utf-8").replace("\r\n", "\n").split("\n\n")
    if (not records[0].startswith("name 00texlive.config\n")
            or "depend release/" + year not in records[0].splitlines()):
        raise ValueError("镜像索引与 TeX Live " + year + " 版本不符")
    packages = []
    for record in records[1:]:
        if "\ncategory Package\n" not in record:
            continue
        fields = {}
        deps, files = [], []
        reading = False
        for line in record.splitlines():
            if line.startswith(" "):
                if reading:
                    files.append(line[1:].removeprefix("RELOC/"))
                continue
            key, _, value = line.partition(" ")
            reading = key == "runfiles"
            fields[key] = value
            if key == "depend":
                deps.append(value)
        name = fields.get("name", "")
        if not PACKAGE.fullmatch(name):
            continue
        checksum = fields.get("containerchecksum", "")
        size = int(fields.get("containersize", 0))
        # A relocatable package contains paths relative to the root of a TDS
        # tree. In tlpdb these paths have RELOC/ while the archive omits it.
        ok = (fields.get("relocated") == "1" and "execute" not in fields
              and "postaction" not in fields and "binfiles" not in fields
              and 0 < size <= 64 * MIB and CHECKSUM.fullmatch(checksum)
              and all(PACKAGE.fullmatch(d) and not d.endswith(".ARCH") for d in deps)
              and 0 < len(files) <= 10000 and all(allowed(f) for f in files))
        entry = dict(name=name, revision=int(fields.get("revision", 0)),
                     description=fields.get("shortdesc", "")[:300], dependencies=deps,
                     installable=bool(ok))
        if ok:
            entry.update(size=size, checksum=checksum, files=files)
        packages.append(entry)
    if not packages:
        raise ValueError("TeX Live 镜像索引没有宏包")
    print(json.dumps(packages, ensure_ascii=False, separators=(",", ":")))


def unpack():
    plan = json.loads(Path("plan.json").read_text("utf-8"))
    remaining = 512 * MIB
    for number, package in enumerate(plan):
        name = package["name"]
        filename = Path(str(number) + ".tar.xz")
        if (not PACKAGE.fullmatch(name) or not CHECKSUM.fullmatch(package["checksum"])
                or filename.stat().st_size != package["size"]):
            raise ValueError("宏包大小或索引信息不符")
        data = read_xz(filename, 64 * MIB, min(remaining, 192 * MIB), package["checksum"])
        remaining -= len(data)
        expected = set(package["files"])
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            for item in archive:
                if not safe_path(item.name):
                    raise ValueError("宏包包含不安全的归档路径")
                if item.isdir():
                    continue
                if not item.isfile() or item.issparse() or item.mode & 0o111:
                    raise ValueError("宏包中存在链接或可执行文件")
                if item.name == "tlpkg/tlpobj/" + name + ".tlpobj":
                    continue
                if item.name not in expected or not allowed(item.name):
                    raise ValueError("宏包文件不在索引清单内或类型不受支持")
                expected.remove(item.name)
                target = Path("tree") / item.name
                target.parent.mkdir(parents=True, exist_ok=True)
                # No extractall, no permissions from the archive, never replace
                # another package's file (including Windows case aliases).
                with archive.extractfile(item) as source, target.open("xb") as output:
                    while chunk := source.read(65536):
                        if not output.tell() and chunk.startswith((b"MZ", b"\x7fELF", b"#!")):
                            raise ValueError("不支持安装可执行文件")
                        output.write(chunk)
                    if output.tell() != item.size:
                        raise ValueError("宏包文件不完整")
        if expected:
            raise ValueError("宏包缺少索引声明的文件")
        del data


if __name__ == "__main__":
    try:
        if sys.argv[1] == "index":
            index(sys.argv[2])
        elif sys.argv[1] == "unpack":
            unpack()
        else:
            raise ValueError("不支持的操作")
    except (ValueError, IndexError, OSError, tarfile.TarError, lzma.LZMAError) as error:
        sys.exit(str(error)[:300])
