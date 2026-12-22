"""Manage one project's wheels without executing installation hooks or importing them."""
import hashlib
import importlib.metadata
import json
import os
import re
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import defaultdict, deque
from email.parser import BytesParser
from pathlib import Path

from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet
from packaging.tags import sys_tags
from packaging.utils import canonicalize_name, parse_wheel_filename
from packaging.version import InvalidVersion, Version


MIB = 1024 * 1024
MANIFEST = ".corelatex-python.json"
TAGS = {tag: rank for rank, tag in enumerate(sys_tags())}
PYTHON = ".".join(map(str, sys.version_info[:3]))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("不允许 PyPI 下载重定向")


# Do not consult per-user proxy settings, netrc, pip.ini or an alternate index.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def fetch(url, limit, output=None):
    with opener.open(url, timeout=35) as response:
        if response.status != 200 or response.geturl() != url:
            raise ValueError("PyPI 返回了非预期地址")
        if output is None:
            data = response.read(limit + 1)
            if len(data) > limit:
                raise ValueError("PyPI 索引大小超限")
            return json.loads(data)
        digest = hashlib.sha256()
        with output.open("xb") as file:
            while part := response.read(65536):
                if file.tell() + len(part) > limit:
                    raise ValueError("wheel 下载超过索引大小")
                digest.update(part)
                file.write(part)
            if file.tell() != limit:
                raise ValueError("wheel 下载不完整")
        return digest.hexdigest()


def bundled():
    site = Path(sys.executable).parent / "Lib" / "site-packages"
    return {canonicalize_name(d.name): dict(version=d.version, dependencies=[], bundled=True)
            for d in importlib.metadata.distributions(path=[str(site)])}


def checked_path(filename):
    parts = filename.split("/")
    if (len(filename) > 512 or "\\" in filename or "\0" in filename or
            any(not part or part in (".", "..") or part.endswith((".", " "))
                or os.path.isreserved(part) for part in parts)):
        raise ValueError("wheel 包含无效路径")
    return Path(*parts)


def load(tree):
    entries = bundled()
    manifest = tree / MANIFEST
    if manifest.exists():
        for name, info in json.loads(manifest.read_text("utf-8")).items():
            if name in entries or canonicalize_name(name, validate=True) != name or info.get("bundled"):
                raise ValueError("项目 Python 依赖清单无效")
            entries[name] = info
    return entries


def dependents(entries, name):
    return sorted(key for key, entry in entries.items()
                  if key != name and name in entry["dependencies"])


def installed(entries):
    return [dict(name=name, version=entry["version"], managed=not entry.get("bundled"),
                 bundled=bool(entry.get("bundled")), requiredBy=dependents(entries, name))
            for name, entry in sorted(entries.items(), key=lambda e: (bool(e[1].get("bundled")), e[0]))]


def choose(name, constraints):
    metadata = fetch("https://pypi.org/pypi/" + name + "/json", 32 * MIB)
    candidates = {}
    available = False
    # A release can include a source distribution only. Never invoke a build
    # backend to satisfy an otherwise valid request for such a version.
    for release, files in metadata["releases"].items():
        try:
            version = Version(release)
        except InvalidVersion:
            continue
        if not all(version in spec for spec in constraints):
            continue
        if version.is_prerelease and not any(spec.prereleases for spec in constraints):
            continue
        available = True
        for file in files:
            if file.get("yanked") or file.get("packagetype") != "bdist_wheel":
                continue
            try:
                wheel_name, wheel_version, _, tags = parse_wheel_filename(file["filename"])
                if (wheel_name != name or wheel_version != version
                        or PYTHON not in SpecifierSet(file.get("requires_python") or "")):
                    continue
                rank = min((TAGS[tag] for tag in tags if tag in TAGS), default=None)
                if rank is not None and (version not in candidates or rank < candidates[version][0]):
                    candidates[version] = (rank, file)
            except ValueError:
                continue
    request = name + ",".join(str(spec) for spec in constraints if spec)
    if not available:
        raise ValueError("PyPI 没有满足 " + request + " 的版本，请检查版本号和依赖约束")
    if not candidates:
        raise ValueError(request + " 没有适配内置 Python 3.13 Windows x64 的 wheel，桌面版不从源码构建")
    latest = max(candidates)
    return latest, candidates[latest][1]


def acquire(name, version, file, budget):
    url = urllib.parse.urlsplit(file["url"])
    digest = file["digests"]["sha256"]
    if (url.scheme != "https" or url.netloc != "files.pythonhosted.org" or url.query or url.fragment
            or not url.path.startswith("/packages/") or not re.fullmatch("[0-9a-f]{64}", digest)
            or urllib.parse.unquote(url.path.rpartition("/")[2]) != file["filename"]):
        raise ValueError("PyPI wheel 下载地址或摘要无效")
    size = file["size"]
    if not 0 < size <= 256 * MIB or size > budget["bytes"]:
        raise ValueError("wheel 下载大小超限，单包最多 256 MB，单次最多 512 MB")
    budget["bytes"] -= size
    wheel = Path(digest + ".whl")
    if fetch(file["url"], size, wheel) != digest:
        raise ValueError(name + " 的 SHA-256 校验失败")
    with zipfile.ZipFile(wheel) as archive:
        infos = [item for item in archive.infolist()
                 if item.filename.endswith(".dist-info/METADATA") and item.filename.count("/") == 1]
        if len(infos) != 1 or infos[0].file_size > 2 * MIB:
            raise ValueError("wheel 的 METADATA 记录无效")
        info = BytesParser().parsebytes(archive.read(infos[0]))
        if (canonicalize_name(info["Name"]) != name or Version(info["Version"]) != version
                or PYTHON not in SpecifierSet(info.get("Requires-Python", ""))):
            raise ValueError("wheel 与请求的包名、版本或 Python 环境不符")
        return wheel, dict(version=str(version), dependencies=[],
                           requirements=info.get_all("Requires-Dist", []), files=[])


def resolve(names, entries):
    # Resolve all direct pins first. Requirements from wheels are data; no
    # setup.py, build backend, entry point, project path or extra index is used.
    queue = deque(Requirement(value) for value in names)
    constraints = defaultdict(list)
    extras = defaultdict(set)
    expanded = set()
    selected = {}
    budget = {"bytes": 512 * MIB}
    while True:
        while queue:
            requirement = queue.popleft()
            if requirement.url:
                raise ValueError("不支持通过外部网址安装依赖")
            name = canonicalize_name(requirement.name, validate=True)
            constraints[name].append(requirement.specifier)
            extras[name].update(requirement.extras)
            if name in entries:
                if Version(entries[name]["version"]) not in requirement.specifier:
                    origin = "内置包 " if entries[name].get("bundled") else "项目包 "
                    if name in selected:
                        origin = "待安装的包 "
                    raise ValueError(origin + name + " 已有版本 " + entries[name]["version"]
                                     + "，与所需版本 " + str(requirement.specifier) + " 冲突")
                if not requirement.extras:
                    continue
                if entries[name].get("bundled"):
                    raise ValueError("内置依赖不支持额外组件 " + name)
        missing = next((name for name in constraints if name not in entries), None)
        if missing:
            if len(selected) >= 60:
                raise ValueError("依赖超过单次 60 个包的上限")
            candidate = choose(missing, constraints[missing])
            selected[missing], entries[missing] = acquire(missing, *candidate, budget)
        for name in list(constraints):
            if name not in entries or entries[name].get("bundled"):
                continue
            info = entries[name]
            for extra in {""} | extras[name]:
                if (name, extra) in expanded:
                    continue
                expanded.add((name, extra))
                for text in info["requirements"]:
                    dep = Requirement(text)
                    if dep.marker and not dep.marker.evaluate({"extra": extra}):
                        continue
                    dep_name = canonicalize_name(dep.name)
                    if dep_name != name and dep_name not in info["dependencies"]:
                        info["dependencies"].append(dep_name)
                    queue.append(dep)
        if not queue and not missing:
            break
    return selected


def unpack(tree, name, wheel, info, budget):
    with zipfile.ZipFile(wheel) as archive:
        for item in archive.infolist():
            if item.is_dir():
                continue
            mode = item.external_attr >> 16
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG) or item.orig_filename != item.filename:
                raise ValueError("wheel 中不能包含链接或特殊文件")
            relative = checked_path(item.filename)
            parts = relative.parts
            if parts[0].endswith(".data"):
                if len(parts) < 3 or parts[1] not in ("purelib", "platlib"):
                    continue  # never materialize scripts, headers or external data
                relative = Path(*parts[2:])
            if (relative.suffix.lower() in (".pth", ".exe", ".bat", ".ps1", ".cmd", ".pyc")
                    or relative.name.lower() in ("sitecustomize.py", "usercustomize.py", MANIFEST)):
                continue
            budget["bytes"] -= item.file_size
            budget["count"] -= 1
            if budget["bytes"] < 0 or budget["count"] < 0:
                raise ValueError("该项目 Python 依赖超过 1 GB 或 60000 个文件")
            dest = tree / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists():
                raise ValueError("项目依赖文件冲突，无法安装 " + name)
            with archive.open(item) as source, dest.open("xb") as output:
                while chunk := source.read(65536):
                    output.write(chunk)
                if output.tell() != item.file_size:
                    raise ValueError("wheel 内容不完整")
            info["files"].append(relative.as_posix())


def main(action, names):
    tree = Path("site-packages" if action == "list" else "tree")
    entries = load(tree)
    if action == "list":
        return dict(installed=installed(entries))
    if action == "remove":
        name = canonicalize_name(names[0], validate=True)
        if name not in entries:
            return dict(changed=False, output="该项目未安装 " + name)
        if entries[name].get("bundled"):
            raise ValueError("不能卸载内置包 " + name)
        needed = dependents(entries, name)
        if needed:
            raise ValueError(name + " 被以下包依赖，" + ", ".join(needed))
        folders = set()
        for file in entries.pop(name)["files"]:
            target = tree / checked_path(file)
            target.unlink()
            for directory in target.parents:
                if directory == tree:
                    break
                folders.add(directory)
        # An empty package directory would still import as a namespace. Keep
        # shared namespaces only when another distribution has files in them.
        for directory in sorted(folders, key=lambda p: len(p.parts), reverse=True):
            if not any(directory.iterdir()):
                directory.rmdir()
        message = "已从项目移除 " + name
    elif action == "install":
        selected = resolve(names, entries)
        if not selected:
            return dict(changed=False, output="所选 Python 包已安装")
        budget = {"bytes": 1024 * MIB, "count": 60000}
        for file in tree.rglob("*"):
            if file.is_file():
                budget["bytes"] -= file.stat().st_size
                budget["count"] -= 1
        for name, wheel in selected.items():
            unpack(tree, name, wheel, entries[name], budget)
        message = "已安装 " + ", ".join(name + "==" + entries[name]["version"] for name in selected)
    else:
        raise ValueError("无效的 Python 包管理操作")
    (tree / MANIFEST).write_text(json.dumps({k: v for k, v in entries.items() if not v.get("bundled")}), "utf-8")
    return dict(changed=True, output=message)


if __name__ == "__main__":
    try:
        print(json.dumps(main(sys.argv[1], sys.argv[2:]), ensure_ascii=False))
    except urllib.error.HTTPError as error:
        sys.exit("PyPI 暂无此包或版本" if error.code == 404 else "PyPI 请求失败，HTTP " + str(error.code))
    except (urllib.error.URLError, TimeoutError):
        sys.exit("无法连接 PyPI，请检查网络后重试")
    except (ValueError, OSError, KeyError, zipfile.BadZipFile) as error:
        sys.exit(str(error)[:300])
