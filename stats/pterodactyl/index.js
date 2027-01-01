'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const nunjucks = require('nunjucks')

const DAY = 86400
const utc = t => new Date(t * 1000).toISOString().slice(0,19).replace('T',' ')
const template = fs.existsSync(path.join(__dirname,'templates/index.html'))
  ? 'templates/index.html' : '../templates/index.html'
const html = fs.readFileSync(path.join(__dirname,template),'utf8')
  .replace('days|map(attribute=1)|max','maximum')
  .replace('days[-1]', 'days[29]')
const view = new nunjucks.Environment(null,{autoescape:true})

function create({dir, enabled=false, ownerTest=false, tls, proxy=false, tunnel=false, clock=()=>Math.floor(Date.now()/1000)}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const pairing = path.join(dir,'test-id.txt')
  if (ownerTest && !fs.existsSync(pairing)) {
    fs.writeFileSync(pairing,crypto.randomUUID(),{flag:'wx',mode:0o600})
  }
  const file = path.join(dir,'owner')
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file,crypto.randomBytes(32).toString('base64url'),{flag:'wx',mode:0o600})
  }
  const password = fs.readFileSync(file,'utf8').trim()
  if (!/^[\w-]{32,100}$/.test(password)) throw Error('Invalid owner file')
  const expected = Buffer.from('Basic '+Buffer.from('owner:'+password).toString('base64'))
  const db = new DatabaseSync(path.join(dir,'stats.sqlite'))
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS installs(id TEXT PRIMARY KEY, version TEXT NOT NULL, seen INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS recent ON installs(seen);
    CREATE TABLE IF NOT EXISTS days(day INTEGER, id TEXT REFERENCES installs ON DELETE CASCADE,
      PRIMARY KEY(day,id)) WITHOUT ROWID;`)
  function prune() {
    const now = clock()
    db.prepare('DELETE FROM installs WHERE seen < ?').run(now-30*DAY)
    db.prepare('DELETE FROM days WHERE day < ?').run(Math.floor(now/DAY)-29)
  }
  prune()
  const timer = setInterval(prune,3600000).unref()
  let minute, counts
  function limited(key,max) {
    const tick = Math.floor(process.uptime()/60)
    if (minute !== tick) { minute=tick; counts={} }
    counts[key]=(counts[key]||0)+1
    return counts[key]>max
  }
  function stats(page) {
    const now=clock(), today=Math.floor(now/DAY)
    const count=db.prepare('SELECT count(*) AS n FROM installs WHERE seen>=?')
    const active={'15m':count.get(now-900).n,'24h':count.get(now-DAY).n,'30d':count.get(now-30*DAY).n}
    const series=new Map(db.prepare('SELECT day,count(*) AS n FROM days GROUP BY day').all().map(r=>[r.day,r.n]))
    const days=Array.from({length:30},(_,i)=>{
      const day=today-29+i
      return [utc(day*DAY).slice(0,10),series.get(day)||0]
    })
    const versions=db.prepare('SELECT version,count(*) AS n FROM installs WHERE seen>=? GROUP BY version ORDER BY 2 DESC,1')
      .all(now-30*DAY).map(r=>[r.version,r.n])
    const installs=db.prepare('SELECT id,version,seen FROM installs WHERE seen>=? ORDER BY seen DESC,id LIMIT 50 OFFSET ?')
      .all(now-30*DAY,(page-1)*50).map(r=>({...r,seen:utc(r.seen)}))
    return {enabled,ownerTest,timestamp:utc(now),page,active,days,versions,installs}
  }
  async function record(req) {
    if (!enabled && !ownerTest) return 503
    if (limited('events',1200)) return 429
    if (req.headers['content-type']?.split(';')[0]!=='application/json') return 400
    let body=''
    for await (const chunk of req) {
      if (body.length+chunk.length>160) return 413
      body+=chunk.toString('latin1')
    }
    let event
    try { event=JSON.parse(body) } catch { return 400 }
    if (!event || Object.keys(event).length!==2 || body.split(':').length!==3) return 400
    const {id,version}=event
    if (typeof id!=='string'||typeof version!=='string'||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)||
        !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version)) return 400
    if (ownerTest) {
      const [major,minor]=version.split('.').map(Number)
      if (major<5 || (major===5 && minor<138) || id!==fs.readFileSync(pairing,'utf8').trim()) return 403
    }
    const now=clock(), day=Math.floor(now/DAY)
    const old=db.prepare('SELECT seen FROM installs WHERE id=?').get(id)
    if (old ? now-old.seen<60 && Math.floor(old.seen/DAY)===day : limited('new',60)) return 429
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO installs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,seen=excluded.seen').run(id,version,now)
      db.prepare('INSERT OR IGNORE INTO days VALUES(?,?)').run(day,id)
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    return 204
  }
  const pair=ownerTest && require('./pairing')(pairing,clock,limited)
  const server=(tls?require('node:https'):require('node:http')).createServer({
    ...tls,requestTimeout:15000,headersTimeout:10000,maxHeaderSize:8192
  },async(req,res)=>{
    const finish=(code,body='')=>{res.writeHead(code);res.end(body)}
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    try {
      if (req.url==='/health') return finish(204)
      if (tunnel && (req.socket.remoteAddress!=='127.0.0.1' ||
          (req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto']!=='https'))) return finish(403)
      if (!tunnel && !tls && (!proxy || req.headers['x-forwarded-proto']!=='https')) return finish(403)
      if (req.method==='POST' && req.url==='/v1/activity') return finish(await record(req))
      if (pair && req.method==='POST' && req.url==='/v1/pair') return await pair.redeem(req,finish)
      const pairingRequest=pair && req.url==='/pair' && ['GET','POST'].includes(req.method)
      const [route,query]=req.url.split('?')
      if (!pairingRequest && (req.method!=='GET'||!['/','/api/stats'].includes(route))) return finish(404)
      const auth=Buffer.from(req.headers.authorization||'')
      if (auth.length!==expected.length || !crypto.timingSafeEqual(auth,expected)) {
        if (limited('denied',12)) return finish(429)
        res.setHeader('WWW-Authenticate','Basic realm="YMR owner"')
        return finish(401)
      }
      if (pairingRequest) return await pair.authorize(req,res,finish)
      const page=Number(new URLSearchParams(query).get('page'))
      const data=stats(Number.isSafeInteger(page)&&page>0&&page<=1000000?page:1)
      if (route==='/api/stats') {
        res.setHeader('Content-Type','application/json')
        return finish(200,JSON.stringify(data))
      }
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return finish(200,view.renderString(html,{...data,maximum:Math.max(...data.days.map(d=>d[1]))}))
    } catch { finish(503) }
  })
  server.on('close',()=>{ clearInterval(timer); db.close() })
  return server
}

module.exports=create
if (require.main===module) {
  process.umask(0o077)
  const config=fs.existsSync('config.json')?JSON.parse(fs.readFileSync('config.json','utf8')):{}
  const port=Number(process.env.SERVER_PORT||process.env.PORT||config.port)
  if (!Number.isInteger(port)||port<1||port>65535) throw Error('Set SERVER_PORT or config.json port')
  const cloudpub=require('./cloudpub')
  const token=cloudpub.readToken('data')
  const ownerTest=fs.existsSync('owner-test.flag')
  if (ownerTest) console.log('Owner test only: automatic pairing')
  if (token) {
    const server=create({dir:'data',tunnel:true,ownerTest,enabled:false})
    server.maxConnections=80
    server.listen(port,'127.0.0.1',()=>{
      console.log('Listening on port',port,'CloudPub local only. General collection disabled.')
      cloudpub.start(server,port,token)
    })
    return
  }
  console.log('CloudPub inactive. Set CLOUDPUB_TOKEN or data/cloudpub.token')
  const tls=fs.existsSync('data/key.pem')?{key:fs.readFileSync('data/key.pem'),cert:fs.readFileSync('data/fullchain.pem')}:null
  const proxy=config.trustedHttpsProxy===true
  const server=create({dir:'data',tls,proxy,ownerTest,enabled:!ownerTest && process.env.ACCEPT_ACTIVITY==='1'})
  server.maxConnections=80
  server.listen(port,'0.0.0.0',()=>{
    console.log('Listening on port',port,tls?'HTTPS':proxy?'HTTPS proxy':'Health only: configure HTTPS')
  })
}
