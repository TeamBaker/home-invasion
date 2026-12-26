#!/usr/bin/env python3
"""Static server for HOME INVASION + scan upload.

GET/HEAD behave exactly like `python3 -m http.server` (serves the current directory).
POST /upload: JSON body (<= MAX_BYTES) is written to scans/scan-<UTC timestamp>.json.

Usage: python3 server.py [port]   (default 8091)
"""
import json
import os
import re
import sys
import threading
from datetime import datetime, timezone
from urllib.parse import parse_qs
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

MAX_BYTES = 64 * 1024 * 1024
SCAN_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'scans')
DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')   # gitignored: pairing data stays local
COMPUTERS_FILE = os.path.join(DATA_DIR, 'computers.json')
MAX_COMPUTERS = 64
MAX_COMPUTER_BODY = 4096
CODE_RE = re.compile(r'^[0-9]{6}\Z')
_computers_lock = threading.Lock()


def load_computers():
    try:
        with open(COMPUTERS_FILE, 'r', encoding='utf-8') as f:
            lst = json.load(f)
    except (OSError, ValueError):
        return []
    if not isinstance(lst, list):
        return []
    return [c for c in lst if isinstance(c, dict) and isinstance(c.get('code'), str)
            and CODE_RE.match(c['code']) and isinstance(c.get('server'), int)]


def register_computer(code, server):
    with _computers_lock:
        lst = [c for c in load_computers() if c['code'] != code]
        lst.append({'code': code, 'server': server})   # re-register moves it to newest
        lst = lst[-MAX_COMPUTERS:]
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = COMPUTERS_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(lst, f)
        os.replace(tmp, COMPUTERS_FILE)


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def _reply(self, code, obj):
        body = json.dumps(obj).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path, _, query = self.path.partition('?')
        if path != '/computers':
            return super().do_GET()
        code = (parse_qs(query).get('code') or [''])[0]
        if CODE_RE.match(code):
            for c in load_computers():
                if c['code'] == code:
                    return self._reply(200, {'found': True, 'server': c['server']})
        self._reply(200, {'found': False})

    def _post_computers(self):
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            return self._reply(411, {'ok': False, 'error': 'Content-Length required'})
        if length < 0 or length > MAX_COMPUTER_BODY:
            self.close_connection = True
            return self._reply(413, {'ok': False, 'error': 'body too large (max %d bytes)' % MAX_COMPUTER_BODY})
        try:
            body = json.loads(self.rfile.read(length).decode('utf-8'))
        except (UnicodeDecodeError, ValueError) as e:
            return self._reply(400, {'ok': False, 'error': 'malformed JSON: %s' % e})
        code = body.get('code') if isinstance(body, dict) else None
        server = body.get('server') if isinstance(body, dict) else None
        if not isinstance(code, str) or not CODE_RE.match(code):
            return self._reply(400, {'ok': False, 'error': 'code must be 6 digits'})
        if not isinstance(server, int) or isinstance(server, bool):
            return self._reply(400, {'ok': False, 'error': 'server must be an integer'})
        register_computer(code, server)
        self._reply(200, {'ok': True})

    def do_POST(self):
        if self.path.split('?', 1)[0] == '/computers':
            return self._post_computers()
        if self.path.split('?', 1)[0] != '/upload':
            return self._reply(404, {'ok': False, 'error': 'not found'})
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            return self._reply(411, {'ok': False, 'error': 'Content-Length required'})
        if length < 0:
            return self._reply(400, {'ok': False, 'error': 'bad Content-Length'})
        if length > MAX_BYTES:
            self.close_connection = True
            return self._reply(413, {'ok': False, 'error': 'body too large (max %d bytes)' % MAX_BYTES})
        raw = self.rfile.read(length)
        try:
            json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, ValueError) as e:
            return self._reply(400, {'ok': False, 'error': 'malformed JSON: %s' % e})
        os.makedirs(SCAN_DIR, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        name = 'scan-%s.json' % stamp
        with open(os.path.join(SCAN_DIR, name), 'wb') as f:
            f.write(raw)
        self._reply(200, {'ok': True, 'file': name, 'bytes': len(raw)})


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8091
    httpd = ThreadingHTTPServer(('', port), Handler)
    print('Serving HTTP on port %d (POST /upload -> %s) ...' % (port, SCAN_DIR))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\nKeyboard interrupt received, exiting.')


if __name__ == '__main__':
    main()
