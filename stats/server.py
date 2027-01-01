"""One Waitress process, local SQLite disk. No HTTP access log."""
from contextlib import contextmanager, closing
from datetime import datetime, timezone
from pathlib import Path
import hmac
import json
import logging
import os
import re
import sqlite3
import threading
import time

from flask import Flask, request, render_template, Response

DAY = 86400
ID = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
VERSION = re.compile(r'(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}')


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime('%Y-%m-%d %H:%M:%S')


@contextmanager
def database(path):
    with closing(sqlite3.connect(path, timeout=3)) as db, db:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA secure_delete=ON')
        db.execute('BEGIN')
        yield db


def prune(db, now):
    db.execute('DELETE FROM installs WHERE seen < ?', (now - 30 * DAY,))
    db.execute('DELETE FROM days WHERE day < ?', (now // DAY - 29,))


def unique_fields(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError
    return dict(pairs)


def create_app(path, password, enabled=False, clock=time.time):
    if not re.fullmatch('[a-zA-Z0-9_-]{32,100}', password):
        raise ValueError('Generate a random owner password')
    app = Flask(__name__, static_folder=None)
    app.config['MAX_CONTENT_LENGTH'] = 160
    with database(path) as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS installs(
            id TEXT PRIMARY KEY, version TEXT NOT NULL, seen INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS recent ON installs(seen);
        CREATE TABLE IF NOT EXISTS days(
            day INTEGER, id TEXT REFERENCES installs ON DELETE CASCADE,
            PRIMARY KEY(day,id)) WITHOUT ROWID;
        """)
        prune(db, int(clock()))

    # Process-wide bounds, also effective behind a proxy. Never use client IP.
    lock = threading.Lock()
    writes = threading.Lock()
    counters = {}

    def limited(bucket, maximum):
        minute = int(time.monotonic() // 60)
        with lock:
            start, count = counters.get(bucket, (minute, 0))
            count = count + 1 if start == minute else 1
            counters[bucket] = minute, count
            return count > maximum

    @app.errorhandler(sqlite3.Error)
    def unavailable(_error):
        return "", 503

    @app.after_request
    def headers(response):
        response.headers.update({
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
        })
        return response

    @app.post('/v1/activity')
    def activity():
        if not enabled:
            return '', 503
        if limited('events', 1200):
            return '', 429
        if request.mimetype != 'application/json' or request.query_string:
            return '', 400
        try:
            event = json.loads(request.get_data().decode(), object_pairs_hook=unique_fields)
            if type(event) != dict or event.keys() != {'id', 'version'}:
                return '', 400
            uid, version = event['id'], event['version']
            if not ID.fullmatch(uid) or not VERSION.fullmatch(version):
                return '', 400
        except (ValueError, TypeError):
            return '', 400
        with writes, database(path) as db:
            now = int(clock())
            row = db.execute('SELECT seen FROM installs WHERE id=?', (uid,)).fetchone()
            if row:
                if now - row[0] < 60 and now // DAY == row[0] // DAY:
                    return '', 429
            else:
                if limited("new", 60):
                    return '', 429
            db.execute('''INSERT INTO installs VALUES(?,?,?) ON CONFLICT(id)
                          DO UPDATE SET version=excluded.version, seen=excluded.seen''',
                       (uid, version, now))
            db.execute('INSERT OR IGNORE INTO days VALUES(?,?)', (now // DAY, uid))
        return '', 204

    @app.get('/')
    @app.get('/api/stats')
    def dashboard():
        auth = request.authorization
        if not (auth and auth.type == 'basic' and auth.username == 'owner'
                and hmac.compare_digest((auth.password or '').encode(), password.encode())):
            if limited('denied', 12):
                return '', 429
            return Response(status=401, headers={'WWW-Authenticate': 'Basic realm="YMR owner"'})
        page = min(1000000, max(1, request.args.get('page', 1, type=int)))
        now = int(clock())
        with database(path) as db:
            counts = [db.execute('SELECT count(*) FROM installs WHERE seen>=?',
                                 (now - window,)).fetchone()[0] for window in (900, DAY, 30*DAY)]
            series = dict(db.execute('SELECT day,count(*) FROM days GROUP BY day'))
            versions = db.execute('''SELECT version,count(*) FROM installs WHERE seen>=?
                                     GROUP BY version ORDER BY 2 DESC,1''', (now-30*DAY,)).fetchall()
            rows = db.execute('''SELECT id,version,seen FROM installs WHERE seen>=?
                                 ORDER BY seen DESC,id LIMIT 50 OFFSET ?''',
                              (now-30*DAY, (page-1)*50)).fetchall()
        data = dict(enabled=enabled, timestamp=utc(now), active=dict(zip(('15m','24h','30d'),counts)),
                    days=[(utc(day*DAY)[:10], series.get(day,0))
                          for day in range(now//DAY-29, now//DAY+1)],
                    versions=versions, page=page,
                    installs=[dict(id=i, version=v, seen=utc(t)) for i,v,t in rows])
        if request.path == '/api/stats':
            return data
        return render_template('index.html', **data)

    return app


if __name__ == '__main__':
    from waitress import serve
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    root = Path(os.environ.get('STATS_DIR', 'data'))
    path = root / 'stats.sqlite'
    app = create_app(path, (root / 'owner').read_text().strip(), os.getenv('ACCEPT_ACTIVITY') == '1')

    def cleanup():
        while True:
            time.sleep(3600)
            try:
                with database(path) as db:
                    prune(db, int(time.time()))
            except sqlite3.Error:
                print('Retention cleanup failed', flush=True)

    threading.Thread(target=cleanup, daemon=True).start()
    serve(app, host='127.0.0.1', port=8765, max_request_body_size=512,
          max_request_header_size=8192, connection_limit=80, channel_timeout=15)
