"""Build the private Android runtime. Only copy pinned regular files from packages."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import zipfile

files = {
    "nodejs-lts": "bin/node",
    "git": "bin/git libexec/git-core/git-remote-http",
    "libc++": "lib/libc++_shared.so",
    "libicu": "lib/libicudata.so.79.1 lib/libicui18n.so.79.1 lib/libicuuc.so.79.1",
    "openssl": "lib/libcrypto.so.4 lib/libssl.so.4",
    "c-ares": "lib/libcares.so",
    "libsqlite": "lib/libsqlite3.so.3.55.0",
    "zlib": "lib/libz.so.1.4",
    "pcre2": "lib/libpcre2-8.so",
    "libiconv": "lib/libiconv.so",
    "libcurl": "lib/libcurl.so",
    "libnghttp2": "lib/libnghttp2.so",
    "libnghttp3": "lib/libnghttp3.so",
    "libngtcp2": "lib/libngtcp2.so lib/libngtcp2_crypto_ossl.so",
    "libssh2": "lib/libssh2.so",
    "zstd": "lib/libzstd.so.1.6.0",
    "ca-certificates": "etc/tls/cert.pem",
}
versions = {".so.79.1": ".so.79", ".so.3.55.0": ".so", ".so.1.4": ".so.1", ".so.1.6.0": ".so.1"}
lock = Path(__file__).with_name("runtime-lock.json")
cache = Path(sys.argv[1])
cache.mkdir(parents=True, exist_ok=True)


def package(arch, name, url, sha):
    path = cache / f"{arch}-{name}.deb"
    if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != sha:
        subprocess.run(["curl.exe", "-fsSL", "--retry", "3", "--max-time", "180",
                        "https://packages.termux.dev/apt/termux-main/" + url, "-o", str(path)], check=True)
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != sha:
        raise ValueError(f"Hash mismatch for {name}")
    start = data.index(b"data.tar.") + 60
    return tarfile.open(fileobj=io.BytesIO(data[start:]), mode="r|*")


def build(apk, arch, abi, packages):
    mapping = {}
    for name, url, sha in packages:
        expected = set(files[name].split())
        with package(arch, name, url, sha) as archive:
            for entry in archive:
                if not entry.isfile():
                    continue
                path = entry.name.partition("/usr/")[2]
                if path.startswith("share/doc/") and path.endswith(("/LICENSE", "/copyright")):
                    apk.writestr(f"assets/licenses/{abi}/{name}-{Path(path).parent.name}.txt",
                                 archive.extractfile(entry).read())
                if path not in expected:
                    continue
                expected.remove(path)
                data = archive.extractfile(entry).read()
                if path.endswith("cert.pem"):
                    if "assets/engine/cert.pem" not in apk.namelist():
                        apk.writestr("assets/engine/cert.pem", data)
                    continue
                alias = Path(path).name
                for suffix, version in versions.items():
                    alias = alias.replace(suffix, version)
                if data[:4] != b"\x7fELF":
                    raise ValueError(path)
                mapping[alias] = "libtr_" + alias.replace("+", "p").replace(".", "_") + ".so"
                apk.writestr(f"lib/{abi}/{mapping[alias]}", data)
        if expected:
            raise ValueError(f"{arch} missing {expected}")
    mapping["git-remote-https"] = mapping["git-remote-http"]
    return json.dumps(mapping, sort_keys=True)


# Write all ZIP headers consistently before zipalign, preserving stored resources.
Path("unsigned.apk").rename("resources.apk")
with zipfile.ZipFile("unsigned.apk", "w", zipfile.ZIP_DEFLATED, compresslevel=2) as apk:
    with zipfile.ZipFile("resources.apk") as resources:
        for asset in resources.infolist():
            apk.writestr(asset.filename, resources.read(asset), compress_type=asset.compress_type)
    apk.write("classes.dex")
    with package("all", "termux-licenses", "pool/main/t/termux-licenses/termux-licenses_2.2_all.deb",
                 "a3265cd1cf7d04754f2fb683eaf5b21918263792fd714457127900c1d6d9bcd9") as licenses:
        for item in licenses:
            if item.isfile():
                apk.writestr("assets/licenses/common/" + Path(item.name).name + ".txt",
                             licenses.extractfile(item).read())
    mappings = {build(apk, arch, {"aarch64": "arm64-v8a", "x86_64": "x86_64"}[arch], packages)
                for arch, packages in json.loads(lock.read_text()).items()}
    if len(mappings) != 1:
        raise ValueError("Inconsistent ABI mappings")
    apk.writestr("assets/engine/runtime.json", mappings.pop())
    apk.write(lock, "assets/licenses/runtime-lock.json")
