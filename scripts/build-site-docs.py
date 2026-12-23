"""Generate the static reference pages with local Pandoc: python3 scripts/build-site-docs.py."""
from html import escape
from pathlib import Path
import re
import subprocess
from urllib.parse import urljoin, urlsplit

DOCS = Path(__file__).resolve().parents[1] / "docs"
OUT = DOCS / "self-host/docs"
SOURCE = "https://github.com/hoagsmedia/route-crafter/blob/main/docs/"
GUIDES = {
    "FEATURES": "Features and limits",
    "API": "API reference",
    "ARCHITECTURE": "Architecture",
    "CONFIGURATION": "Server configuration",
    "PRIVACY": "Data and privacy",
    "IOS": "iPhone and Apple Watch setup",
    "CALCULATIONS": "How the numbers are calculated",
}


def write_page(filename, title, content, source=None):
    source_link = f'<p class="source"><a href="{SOURCE}{source}.md">View source on GitHub</a></p>' if source else ""
    (OUT / filename).write_text(f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)} · Route Crafter</title>
<link rel="icon" href="../../assets/favicon.svg"><link rel="stylesheet" href="guide.css">
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header><nav aria-label="Project"><a class="brand" href="../../"><img src="../../assets/favicon.svg" alt="" width="32" height="32">Route Crafter</a><a href="../">Self-host</a><a href="./">Docs</a></nav></header>
<main tabindex="-1" id="content"><article>{content}{source_link}</article></main>
</body></html>
""", encoding="utf-8")


def diagram(graph):
    # The project maintains an overview SVG. Keep the detailed graph available below it.
    if 'subgraph Devices[' in graph:
        preview = '<img class="diagram" src="../../diagrams/architecture-light.svg" alt="Route Crafter devices, server, optional services and map data providers">'
    else:
        # Render the pipeline's named stages in source order, with their node descriptions.
        stages = re.findall(r'subgraph \w+\["([^"]+)"\](.*?)\n  end', graph, re.S)
        items = []
        for title, body in stages:
            labels = re.findall(r'\[\(?"([^"]+)"\)?\]', body)
            detail = " → ".join(label.replace("<br/>", " · ") for label in labels)
            items.append(f"<li><strong>{escape(title)}</strong><br>{escape(detail)}</li>")
        preview = '<ol class="pipeline">' + "".join(items) + "</ol>"
    return f'\n{preview}\n\n<details><summary>Diagram source</summary><pre><code>{escape(graph)}</code></pre></details>\n'


def guide_link(match):
    href = match[1]
    target = urlsplit(href)
    if target.scheme or not target.path:
        return match[0]
    name = Path(target.path).stem
    if target.path == name + ".md" and name in GUIDES:
        return 'href="' + name.lower() + '.html' + ('#' + target.fragment if target.fragment else '') + '"'
    return f'href="{urljoin(SOURCE, href)}"'


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for name, title in GUIDES.items():
        markdown = (DOCS / f"{name}.md").read_text(encoding="utf-8")
        diagrams = []
        def placeholder(match):
            diagrams.append(diagram(match[1]))
            return f"<!-- diagram-{len(diagrams)} -->"
        markdown = re.sub(r'```mermaid\n(.*?)\n```', placeholder, markdown, flags=re.S)
        html = subprocess.run(["pandoc", "--from=gfm", "--to=html5", "--wrap=none"],
                              input=markdown, capture_output=True, text=True, check=True).stdout
        for i, rendered in enumerate(diagrams, 1):
            html = html.replace(f"<!-- diagram-{i} -->", rendered)
        # Pictures beside the Markdown files live two folders up from these pages, which are light only.
        html = re.sub(r'<source media="\(prefers-color-scheme: dark\)"[^>]*>\s*', "", html).replace('src="diagrams/', 'src="../../diagrams/')
        html = html.replace("<picture>", '<div class="table-scroll" role="region" aria-label="Diagram" tabindex="0"><picture>').replace("</picture>", "</picture></div>")
        # Wide tables scroll sideways inside their own box instead of squeezing the words in each cell.
        html = html.replace("<table>", '<div class="table-scroll" role="region" aria-label="Table" tabindex="0"><table>').replace("</table>", "</table></div>")
        write_page(name.lower() + ".html", title, re.sub(r'href="([^"]+)"', guide_link, html), name)
    links = "".join(f'<li><a href="{name.lower()}.html">{title}</a></li>\n' for name, title in GUIDES.items())
    write_page("index.html", "Documentation", f'<h1>Documentation</h1><ul class="guides">{links}</ul>')


if __name__ == "__main__":
    main()
