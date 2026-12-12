"""Build Standup Rolodex as a static site. Nothing runs on a server: Antfly, the
rolodex and the models all run in the browser tab."""
import argparse
import gzip
import json
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from build_entries import build as build_entries  # noqa: E402


def assemble(out):
    for source in (HERE/'static').iterdir():
        if source.is_file():
            shutil.copy2(source, out/source.name)
    # The Antfly database: the engine and its JavaScript binding.
    database = out/'db'
    database.mkdir(exist_ok=True)
    for name in ('antfly_embedded_wasm_client.mjs', 'LICENSE', 'THIRD_PARTY_NOTICES.md'):
        shutil.copy2(HERE/'vendor/antfly-db'/name, database/name)
    with gzip.open(HERE/'vendor/antfly-db/antfly.wasm.gz') as packed, open(database/'antfly.wasm', 'wb') as wasm:
        shutil.copyfileobj(packed, wasm)
    # The rolodex itself. The page loads these entries into Antfly on startup.
    entries = build_entries()
    (out/'entries.json').write_text(json.dumps(entries, ensure_ascii=False, separators=(',', ':')) + '\n')
    models = json.loads((out/'antfly-models.json').read_text())
    for model in models:
        for f in model['files']:
            if (out/f['url']).stat().st_size != f['bytes']:
                raise ValueError(f"Model file size mismatch: {f['url']}")
    (out/'models.json').write_text(json.dumps(models, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(f'Rolodex: {len(entries)} entries')
    print('Models: ' + ', '.join(f"{m['label']} ({sum(f['bytes'] for f in m['files'])/2**20:.1f} MiB)" for m in models))
    print(f'Static site: {out}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=HERE/'dist')
    parser.add_argument('--assemble-only', action='store_true', help='reuse the model packages already in --out; refresh the page and the rolodex')
    args = parser.parse_args()
    out = args.out.resolve()
    if out == HERE or out in HERE.parents:
        parser.error('--out must be a directory of its own')
    out.mkdir(parents=True, exist_ok=True)
    if not args.assemble_only:
        subprocess.run(['node', HERE/'build_static_models.mjs', out], check=True)
    assemble(out)


if __name__ == '__main__':
    main()
