# Builds site/index.html from src/index.src.html with the engine's config and the dry-run data baked in.
# Run: python3 build.py
import json, pathlib
root = pathlib.Path(__file__).parent
REPO = "buzzlightyear163/defib"
SITE = {"x": ""}  # X profile URL, e.g. "https://x.com/..."

cfg = json.loads((root / "engine/config.json").read_text())
config = {
    "mint": cfg.get("mint", ""),
    "wallet": cfg.get("wallet", ""),
    "rules": cfg["rules"],
    "repo": REPO,
    "state": f"https://raw.githubusercontent.com/{REPO}/data/state.json",
    "x": SITE["x"],
}
dry = json.loads((root / "data/dryrun.json").read_text())
src = (root / "src/index.src.html").read_text()
out = src.replace("/*CONFIG*/{}/*END*/", json.dumps(config, separators=(",", ":")))
out = out.replace("/*DRY*/{}/*END*/", json.dumps(dry, separators=(",", ":"), ensure_ascii=False))
assert "/*CONFIG*/" not in out and "/*DRY*/" not in out
(root / "site/index.html").write_text(out)
print("built site/index.html", len(out), "bytes", "live" if config["mint"] else "pre-launch (dry run)")
