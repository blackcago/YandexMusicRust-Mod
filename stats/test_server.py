import tempfile
import unittest
import uuid
from pathlib import Path
from secrets import token_urlsafe
from server import DAY, create_app, database, prune


class Stats(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'test.sqlite'
        self.now = 20000 * DAY + 3600
        self.auth = ('owner', token_urlsafe())
        self.event = dict(id=str(uuid.uuid4()), version='5.137.0')
        self.client = self.open()

    def open(self, enabled=True):
        return create_app(self.path, self.auth[1], enabled, lambda: self.now).test_client()

    def stats(self):
        return self.client.get('/api/stats', auth=self.auth).get_json()

    def post(self, **fields):
        return self.client.post('/v1/activity', json={**self.event, **fields}).status_code

    def test_owner(self):
        for route in ['/', '/api/stats']:
            self.assertEqual(self.client.get(route).status_code, 401)
            self.assertEqual(self.client.get(route, auth=('owner', 'wrong')).status_code, 401)
            self.assertEqual(self.client.get(route, auth=self.auth).status_code, 200)
        for _ in range(10):
            response = self.client.get('/')
        self.assertEqual(response.status_code, 429)
        self.assertEqual(self.client.get('/', auth=self.auth).status_code, 200)

    def test_privacy(self):
        self.assertEqual(self.open(False).post('/v1/activity',json=self.event).status_code,503)
        for bad in [dict(id='x'),dict(version='5.01.0'),dict(version=1),dict(token='test'),
                    dict(version='5.1.0\n'),dict(ip='127.0.0.1')]:
            self.assertEqual(self.post(**bad),400)
        self.assertEqual(self.post(),204)
        self.assertEqual(self.post(),429)
        with database(self.path) as db:
            for table, names in [('installs',['id','version','seen']),('days',['day','id'])]:
                self.assertEqual([r[1] for r in db.execute(f'pragma table_info({table})')],names)

    def test_new_id_limit(self):
        from unittest.mock import patch
        with patch("server.time.monotonic",return_value=60):
            for _ in range(60):
                self.assertEqual(self.post(id=str(uuid.uuid4())),204)
            self.assertEqual(self.post(),429)
            self.assertEqual(self.stats()["active"]["30d"],60)

    def test_unique_and_upgrade(self):
        self.assertEqual(self.post(),204)
        self.now += 300
        self.assertEqual(self.post(version='5.138.0'),204)
        self.assertEqual(self.post(id=str(uuid.uuid4())),204)
        self.client = self.open()
        data = self.stats()
        self.assertEqual(data['versions'],[['5.137.0',1],['5.138.0',1]])
        self.assertEqual(len(data['days']),30)
        self.assertEqual(data['days'][-1][1],2)
        self.assertEqual(len(data['installs']),2)
        self.assertIn(self.event['id'],self.client.get('/',auth=self.auth).text)
        self.now += 900
        self.assertEqual(self.stats()['active']['15m'],2)
        self.now += 1
        self.assertEqual(self.stats()['active'],{'15m':0,'24h':2,'30d':2})
        self.now += DAY
        self.assertEqual(self.stats()['active']['24h'],0)
        self.assertEqual(self.post(),204)
        self.assertEqual([r[1] for r in self.stats()['days'][-2:]],[2,1])
        self.assertEqual(self.stats()['active']['30d'],2)
        self.now += 30*DAY+1
        with database(self.path) as db:
            prune(db,self.now)
            for table in ('installs','days'):
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone()[0],0)
