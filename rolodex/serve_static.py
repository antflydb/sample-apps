"""Serve a Standup Rolodex build with the isolation headers its GPU runtime needs."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC_HEADERS = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-cache',
}


class StaticHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript', '.wasm': 'application/wasm'}

    def end_headers(self):
        for name, value in STATIC_HEADERS.items():
            self.send_header(name, value)
        super().end_headers()


class Server(ThreadingHTTPServer):
    # The Antfly runtime fetches about a hundred shader files at once. The default
    # backlog of 5 resets some of those connections, and the runtime then falls back to CPU.
    request_queue_size = 256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=HERE/'dist')
    parser.add_argument('--bind', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8767)
    args = parser.parse_args()
    directory = args.directory.resolve()
    if not directory.is_dir():
        parser.error(f'Static directory does not exist: {directory}. Run build_static.py first.')
    handler = partial(StaticHandler, directory=str(directory))
    with Server((args.bind, args.port), handler) as server:
        print(f'Standup Rolodex: http://{server.server_address[0]}:{server.server_port}/ ({directory})', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
