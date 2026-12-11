#!/usr/bin/env python3
"""Vendor Antfly's browser inference runtime from a checkout that has already built it.

Reads, and never builds: ts/packages/web/dist (the @antfly/web client and runtime
assets) and zig/zig-out/antfly-extraction-{cpu,webgpu}.wasm. Writes
vendor/antfly-web-runtime.tar.gz and vendor/antfly-runtime-provenance.json."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile

HERE = Path(__file__).resolve().parent
ARCHIVE = 'antfly-web-runtime.tar.gz'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkout', type=Path, help='Antfly checkout with the web package and both inference WASM profiles built')
    checkout = parser.parse_args().checkout.resolve()
    git = lambda *args: subprocess.run(['git', '-C', checkout, *args], check=True, capture_output=True, text=True).stdout.strip()
    if git('status', '--porcelain', '--untracked-files=no'):
        raise SystemExit(f'{checkout} has uncommitted changes; the build would not match its commit.')
    web = checkout/'ts/packages/web/dist'
    files = {}  # archive path -> source
    for source in sorted(web.glob('*.js')):
        files[f'client/{source.name}'] = source
    for source in sorted((web/'runtime-assets').rglob('*')):
        if source.is_file():
            files[f'runtime/{source.relative_to(web/"runtime-assets").as_posix()}'] = source
    binaries = [checkout/'zig/zig-out'/f'antfly-extraction-{backend}.wasm' for backend in ('cpu', 'webgpu')]
    for source in binaries:
        files[f'runtime/{source.name}'] = source
    files['licenses/LICENSE'] = checkout/'LICENSE'
    files['licenses/LICENSES/Apache-2.0.txt'] = checkout/'LICENSES/Apache-2.0.txt'
    for source in sorted((checkout/'LICENSES/third-party').iterdir()):
        files[f'licenses/LICENSES/third-party/{source.name}'] = source
    # A binary older than its sources was built from something else.
    built = min(source.stat().st_mtime for source in binaries)
    newer = [path for root in ('zig/pkg/inference/src', 'zig/pkg/inference/web', 'zig/lib') for path in (checkout/root).rglob('*')
             if path.suffix in ('.zig', '.js', '.wgsl') and path.stat().st_mtime > built]
    if newer:
        raise SystemExit(f'Sources are newer than the WASM binaries (e.g. {newer[0]}). Rebuild in the checkout first.')

    runtime = json.loads((web/'runtime-assets/runtime-manifest.json').read_text())
    sha = lambda data: hashlib.sha256(data).hexdigest()
    listed = [{'path': path, 'sha256': sha(source.read_bytes()), 'size_bytes': source.stat().st_size} for path, source in files.items()]
    revision = git('rev-parse', 'HEAD')
    manifest = {'manifestVersion': 1, 'package': '@antfly/web',
                'source': {'repository': 'https://github.com/antflydb/antfly', 'revision': revision, 'sourceFingerprint': runtime['sourceFingerprint']},
                'files': listed}
    archive = HERE/'vendor'/ARCHIVE
    with tarfile.open(archive, 'w:gz') as tar:
        def add(path, data):
            info = tarfile.TarInfo(path); info.size = len(data); info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))
        for path, source in files.items():
            add(path, source.read_bytes())
        add('package-manifest.json', (json.dumps(manifest, indent=2) + '\n').encode())
    by_path = {entry['path']: entry['sha256'] for entry in listed}
    provenance = {
        'package': '@antfly/web', 'clientVersion': runtime['clientVersion'], 'archive': ARCHIVE, 'archiveSha256': sha(archive.read_bytes()),
        'runtimeId': runtime['runtimeId'], 'sourceFingerprint': runtime['sourceFingerprint'], 'zigVersion': runtime['zigVersion'],
        'source': 'https://github.com/antflydb/antfly', 'revision': revision, 'branch': git('rev-parse', '--abbrev-ref', 'HEAD'),
        'cpuWasmSha256': by_path['runtime/antfly-extraction-cpu.wasm'], 'webgpuWasmSha256': by_path['runtime/antfly-extraction-webgpu.wasm'],
        'provenance': 'Client, runtime JavaScript, shaders and both WASM profiles copied unmodified from a local build of that revision by vendor_antfly_runtime.py. Not a release.',
        'license': 'Apache-2.0; bundled dependency notices are in archive licenses/',
    }
    (HERE/'vendor/antfly-runtime-provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
    print(f"{archive.name}: {len(files)} files, {archive.stat().st_size / 2**20:.1f} MiB, Antfly {revision[:10]}, runtime {runtime['runtimeId'][:16]}")


if __name__ == '__main__':
    main()
