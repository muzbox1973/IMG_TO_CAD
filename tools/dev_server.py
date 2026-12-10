"""로컬 개발용 정적 서버 (캐시 비활성화). 사용: python tools/dev_server.py [port]"""
import http.server
import os
import sys

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))


class NoCache(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 5317
http.server.ThreadingHTTPServer(("127.0.0.1", port), NoCache).serve_forever()
