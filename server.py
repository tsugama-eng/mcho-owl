#!/usr/bin/env python3
from http.server import HTTPServer, SimpleHTTPRequestHandler

class CoServerHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # マルチスレッドWasm（SharedArrayBuffer）に必要なヘッダーを追加
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()

if __name__ == "__main__":
    print("🚀 COOP/COEP対応サーバーをポート8000で起動中...")
    HTTPServer(("localhost", 8000), CoServerHandler).serve_forever()
