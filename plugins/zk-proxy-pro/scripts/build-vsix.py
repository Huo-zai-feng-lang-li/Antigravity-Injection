#!/usr/bin/env python3
"""把当前插件目录打成 dist/zk-proxy-pro-<version>.vsix。

不依赖 node/vsce：本机没有 node_modules 时也能出可安装包。
打包排除规则与 .vscodeignore 对齐，并额外排除运行时状态（选中态、注入缓存、
模式开关），保证「本地构建 = CI 构建」以及包内不带个人运行痕迹。

用法:
    python scripts/build-vsix.py            # 输出到 dist/
    python scripts/build-vsix.py --out DIR  # 指定输出目录
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import zipfile
from xml.sax.saxutils import escape

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {"dist", "node_modules", ".git", "_agcap", ".vscode"}
SKIP_FILES = {
    ".vscodeignore", ".vsixmanifest", "__metadata",
    "_lastinject.json", "_injectsbykind.json", "_origin_mode.txt",
    "_model_unlock_enabled",
}
SKIP_EXT = {".log"}

# 文件名映射：仓库里大写，vsix 内统一小写（与历史包一致）
RENAME = {"README.md": "readme.md", "CHANGELOG.md": "changelog.md"}

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension=".cjs" ContentType="application/octet-stream"/>'
    '<Default Extension=".js" ContentType="application/javascript"/>'
    '<Default Extension=".json" ContentType="application/json"/>'
    '<Default Extension=".md" ContentType="text/markdown"/>'
    '<Default Extension=".png" ContentType="image/png"/>'
    '<Default Extension=".ps1" ContentType="application/octet-stream"/>'
    '<Default Extension=".svg" ContentType="image/svg+xml"/>'
    '<Default Extension=".txt" ContentType="text/plain"/>'
    '<Default Extension=".vsixmanifest" ContentType="text/xml"/>'
    "</Types>"
)


def collect_files(root: str) -> list[str]:
    """列出应打进 vsix 的相对路径（POSIX 分隔符）。"""
    picked = []
    for cur, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if name in SKIP_FILES or os.path.splitext(name)[1] in SKIP_EXT:
                continue
            rel = os.path.relpath(os.path.join(cur, name), root).replace(os.sep, "/")
            picked.append(rel)
    return sorted(picked)


def build_manifest(pkg: dict) -> str:
    """按 package.json 生成 vsix 清单，避免手写版本号漂移。"""
    links = pkg.get("repository", {}).get("url", "") or pkg.get("homepage", "")
    return f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{escape(pkg['name'])}" Version="{escape(pkg['version'])}" Publisher="{escape(pkg['publisher'])}" />
    <DisplayName>{escape(pkg.get('displayName', pkg['name']))}</DisplayName>
    <Description xml:space="preserve">{escape(pkg.get('description', ''))}</Description>
    <Tags>{escape(','.join(pkg.get('keywords', [])))}</Tags>
    <Categories>{escape(','.join(pkg.get('categories', [])))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{escape(pkg.get('engines', {}).get('vscode', '*'))}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="{escape(links)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="{escape(links)}" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free" />
    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/changelog.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
'''


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(ROOT, "dist"))
    args = parser.parse_args()

    pkg = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))
    pkg.pop("__metadata", None)
    version = pkg["version"]

    files = collect_files(ROOT)
    os.makedirs(args.out, exist_ok=True)
    target = os.path.join(args.out, f"{pkg['name']}-{version}.vsix")

    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("extension.vsixmanifest", build_manifest(pkg))
        zf.writestr("[Content_Types].xml", CONTENT_TYPES)
        for rel in files:
            if rel == "package.json":  # 由下面的干净副本单独写入
                continue
            arc = "extension/" + RENAME.get(rel, rel)
            zf.write(os.path.join(ROOT, rel), arc)
        # package.json 里可能带 __metadata（本地安装残留），包内必须是干净的
        zf.writestr("extension/package.json",
                    json.dumps(pkg, ensure_ascii=False, indent=2) + "\n")

    size = os.path.getsize(target)
    print(f"built {target}")
    print(f"version={version} files={len(files)} size={size} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
