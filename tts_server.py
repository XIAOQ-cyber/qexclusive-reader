#!/usr/bin/env python3
"""本地神经语音服务：Piper + ONNX，跑在 127.0.0.1:3011"""
import io
import os
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from piper import PiperVoice

BASE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(BASE, 'voices', 'en_US-amy-medium.onnx')
PORT = int(os.environ.get('TTS_PORT', '3011'))

voice = PiperVoice.load(MODEL)
cache = {}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_GET(self):
        q = parse_qs(urlparse(self.path).query)
        text = (q.get('text', [''])[0] or '')[:500].strip()
        if not text:
            self.send_response(400)
            self.send_header('content-length', '0')
            self.end_headers()
            return
        data = cache.get(text)
        if data is None:
            buf = io.BytesIO()
            with wave.open(buf, 'wb') as w:
                voice.synthesize_wav(text, w)
            data = buf.getvalue()
            if len(cache) > 80:
                cache.clear()
            cache[text] = data
        self.send_response(200)
        self.send_header('content-type', 'audio/wav')
        self.send_header('content-length', str(len(data)))
        self.send_header('cache-control', 'public, max-age=86400')
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    print(f'piper tts on 127.0.0.1:{PORT}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
