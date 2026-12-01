"""生成团队版可分发 ZIP。收录预构建应用、使用手册和依赖许可。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument("directory",type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
target = args.directory.resolve()
target.mkdir(parents=True,exist_ok=True)
files = {key:root/key for key in ("package.json","LICENSE","LICENSE.boardui","README.md","integrations.example.json","integrations.ssh.example.json","scripts/install_team.py","scripts/install_local.py","scripts/sample_docker_host.py","scripts/sample_nginx_domains.py","scripts/prepare_lab.py")}
for pattern in ("server/*.ts","server/*.py","server/*.ps1","server/*.mjs","server/lab/*.mjs","server/team-docs/*.md","src/domain/*.ts","out/**/*"):
    for p in root.glob(pattern):
        if p.is_file() and not p.is_symlink() and not any(s.startswith(".") for s in p.relative_to(root).parts):
            files[p.relative_to(root).as_posix()] = p
for path in (root/"node_modules/.pnpm").glob("*/node_modules/*"):
    for pkg in path.iterdir() if path.name.startswith("@") and path.is_dir() and not path.is_symlink() else [path]:
        manifest=pkg/"package.json"
        if pkg.is_symlink() or not manifest.is_file(): continue
        meta=json.loads(manifest.read_text())
        for item in pkg.iterdir():
            if item.is_file() and not item.is_symlink() and item.name.lower().startswith(("license","licence","notice","copying")):
                files["licenses/"+meta["name"]+"-"+meta["version"]+"/"+item.name]=item
if "out/member.html" not in files or not any(s.startswith("licenses/") for s in files):
    raise SystemExit("请先安装依赖并构建。")
docs={"安装使用手册.md":"guide.md","功能与闭环清单.md":"features.md"}
for name,source in docs.items():
    files[name]=root/"server/team-docs"/source
    shutil.copyfile(files[name],target/name)
archive=target/"yunxun-team-macos.zip"
with tempfile.NamedTemporaryFile(dir=target,delete=False) as tmp: temp=Path(tmp.name)
try:
    with zipfile.ZipFile(temp,"w",compression=zipfile.ZIP_DEFLATED) as z:
        for name in sorted(files): z.write(files[name],"yunxun-team-macos/"+name)
    with zipfile.ZipFile(temp) as z:
        if z.testzip(): raise ValueError("ZIP 校验失败")
    os.replace(temp,archive)
finally: temp.unlink(missing_ok=True)
(target/"SHA256SUMS.txt").write_text(hashlib.sha256(archive.read_bytes()).hexdigest()+"  "+archive.name+"\n")
print(archive)
