"""打包个人演练和可选的 macOS 值守工作台，只收录运行文件与交付手册。"""
import argparse
import json
from pathlib import Path
import tempfile
import zipfile
from markdown_it import MarkdownIt

root = Path(__file__).resolve().parents[1]
name = "yunxun-internal-test"
skill = root / "training" / name
parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
parser.add_argument("--macos", type=Path)
parser.add_argument("--runtime", type=Path, default=root, help="macOS 包对应的已构建运行版本")
args = parser.parse_args()
if not (root / "out/index.html").is_file() or not (root / "node_modules/.pnpm").is_dir():
    raise SystemExit("请先安装项目依赖并构建前端。")

def licenses():
    modules = root / "node_modules/.pnpm"
    packages = {}
    for store in modules.glob("*/node_modules"):
        for entry in store.iterdir():
            if entry.is_symlink() or not entry.is_dir():
                continue
            for package in entry.iterdir() if entry.name.startswith("@") else [entry]:
                manifest = package / "package.json"
                if package.is_symlink() or not manifest.is_file():
                    continue
                info = json.loads(manifest.read_text())
                packages[(info["name"], info["version"])] = package
    for (pkg, version), directory in sorted(packages.items()):
        for item in sorted(directory.iterdir()):
            if item.is_file() and not item.is_symlink() and item.name.lower().startswith(("license", "licence", "notice", "copying")):
                yield item, "licenses/" + pkg + "-" + version + "/" + item.name

def runtime_files(source, full):
    for filename in ["package.json", "LICENSE.boardui"]:
        yield source / filename, filename
    yield root / "LICENSE", "LICENSE"
    patterns = ["server/*.ts", "src/domain/*.ts", "out/**/*"]
    if full:
        patterns += ["server/*.py", "server/lab/*.mjs", "scripts/sample_docker_host.py",
                     "scripts/sample_nginx_domains.py", "integrations.example.json"]
    for pattern in patterns:
        for path in sorted(source.glob(pattern)):
            relative = path.relative_to(source)
            if path.is_file() and not path.is_symlink() and not any(part.startswith(".") for part in relative.parts):
                yield path, relative.as_posix()

def guide_pages(guides):
    markdown = MarkdownIt("commonmark", {"html": False}).enable("table")
    style = """*{box-sizing:border-box}body{margin:0 auto;max-width:1120px;padding:18px clamp(16px,4vw,52px) 72px;
font:16px/1.7 system-ui,'PingFang SC',sans-serif;color:#192e29;background:#fff}nav{display:flex;gap:10px 20px;flex-wrap:wrap;
padding:5px 0 14px;border-bottom:1px solid #cfdcd5}a{color:#246450}h1,h2{line-height:1.3}h1{font-size:clamp(26px,4vw,38px)}
h2{margin-top:2em;font-size:23px}p,li,td{overflow-wrap:anywhere}.table{overflow-x:auto;margin:1em 0}table{width:100%;
border-collapse:collapse}th,td{min-width:9em;text-align:left;vertical-align:top;border:1px solid #cfdcd5;padding:8px 12px}
th,pre{background:#f0f5f2}pre{padding:12px;overflow:auto;border-radius:5px}code{font-size:.92em}
blockquote{border-left:3px solid #438869;margin:16px 0;padding:1px 16px}li+li{margin-top:5px}"""
    pages = []
    for (path, _), slug in zip(guides, ["guide", "features"]):
        source = path.read_text(encoding="utf-8")
        content = markdown.render(source).replace("<table>", '<div class="table"><table>').replace("</table>", "</table></div>")
        title = path.stem
        page = f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>云巡 · {title}</title><style>{style}</style></head>
<body><nav aria-label="内测资料"><a href="/#view=alerts&amp;mode=demo">进入内测演练</a><a href="/guide.html">安装使用手册</a>
<a href="/features.html">功能与闭环清单</a><a href="/{slug}.md">读取 Markdown</a></nav><main>{content}</main></body></html>"""
        pages.extend([(f"app/out/{slug}.html", page), (f"app/out/{slug}.md", source)])
    return pages

def write_package(output, folder, entries, pages=()):
    if not any(target.endswith("out/index.html") for _, target in entries):
        raise SystemExit("预构建界面缺失。")
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as handle:
        draft = Path(handle.name)
    try:
        with zipfile.ZipFile(draft, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for item, target in entries:
                archive.write(item, folder + "/" + target)
            for target, content in pages:
                archive.writestr(folder + "/" + target, content)
        draft.replace(output)
    finally:
        draft.unlink(missing_ok=True)
    print(output)

guides = [(skill / title, title) for title in ["安装使用手册.md", "功能与闭环清单.md"]]
notices = list(licenses())
practice = [(skill / file, file) for file in ["SKILL.md", "scripts/start.mjs", "scripts/session.mjs",
                                              "scripts/share.mjs", "scripts/practice.mjs"]]
practice.extend((item, "app/" + target) for item, target in runtime_files(root, False))
write_package(args.output, name, practice + guides + notices, guide_pages(guides))
if args.macos:
    runtime = args.runtime.resolve()
    extras = ["README.md", "integrations.ssh.example.json", "scripts/install_local.py", "scripts/prepare_lab.py"]
    full = list(runtime_files(runtime, True)) + [(root / file, file) for file in extras]
    write_package(args.macos, "yunxun-workbench-macos", full + guides + notices)
