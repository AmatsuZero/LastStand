#!/usr/bin/env python3
"""从 Hugo 生成的 sitemap.xml 提取 URL，推送到百度搜索资源平台的「普通收录」API。

用法：
    BAIDU_PUSH_TOKEN=你的token uv run --locked python scripts/baidu_push.py --site amatsuzero.github.io
    uv run --locked python scripts/baidu_push.py --site amatsuzero.github.io --dry-run   # 只列出要推送的 URL

token 只从环境变量 BAIDU_PUSH_TOKEN 或 --token 读取，不写入仓库。
"""

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

API = "http://data.zz.baidu.com/urls"
SITEMAP_NS = "http://www.sitemaps.org/schemas/sitemap/0.9"


def read_urls(sitemap, limit=0):
    root = ET.parse(sitemap).getroot()
    if root.tag != f"{{{SITEMAP_NS}}}urlset":
        raise ValueError(f"{sitemap} 不是 URL 集合 sitemap（根节点是 {root.tag}）")
    urls = [loc.text.strip() for loc in root.findall(f"{{{SITEMAP_NS}}}url/{{{SITEMAP_NS}}}loc") if loc.text]
    return urls[:limit] if limit else urls


def push(site, token, urls):
    endpoint = f"{API}?{urllib.parse.urlencode({'site': site, 'token': token})}"
    request = urllib.request.Request(
        endpoint,
        data="\n".join(urls).encode("utf-8"),
        headers={"Content-Type": "text/plain"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sitemap", default="public/sitemap.xml", help="sitemap 路径（默认 public/sitemap.xml）")
    parser.add_argument("--site", default=os.environ.get("BAIDU_SITE"), help="百度站长平台登记的站点，或用 BAIDU_SITE")
    parser.add_argument("--token", default=os.environ.get("BAIDU_PUSH_TOKEN"), help="推送 token，或用 BAIDU_PUSH_TOKEN")
    parser.add_argument("--limit", type=int, default=0, help="最多推送多少条（默认全部）")
    parser.add_argument("--chunk-size", type=int, default=200, help="每批推送条数（默认 200）")
    parser.add_argument("--dry-run", action="store_true", help="只列出 URL，不调用 API")
    args = parser.parse_args()

    if not args.site:
        parser.error("缺少 --site 或环境变量 BAIDU_SITE")
    if not args.dry_run and not args.token:
        parser.error("缺少 --token 或环境变量 BAIDU_PUSH_TOKEN")

    urls = read_urls(args.sitemap, args.limit)
    if not urls:
        parser.error(f"{args.sitemap} 中没有 URL；先跑 hugo 生成 public/")

    if args.dry_run:
        print(f"共 {len(urls)} 条 URL（dry-run，不推送）：")
        for url in urls:
            print(url)
        return

    total = {"success": 0, "remain": None}
    for start in range(0, len(urls), args.chunk_size):
        batch = urls[start : start + args.chunk_size]
        result = push(args.site, args.token, batch)
        if "error" in result:
            print(f"第 {start // args.chunk_size + 1} 批失败：{result}", file=sys.stderr)
            return 1
        total["success"] += result.get("success", 0)
        total["remain"] = result.get("remain")
        print(f"第 {start // args.chunk_size + 1} 批：成功 {result.get('success', 0)} 条，当日剩余 {result.get('remain')} 条")
    print(f"完成：成功推送 {total['success']} / {len(urls)} 条，当日剩余配额 {total['remain']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
