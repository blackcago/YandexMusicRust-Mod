'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawn} = require('node:child_process')
const crypto = require('node:crypto')
const readline = require('node:readline')

const hashes = {
  x64:'d8fcac96c53d301f92467e8d82da1588e5af57bc3b0cf429fa851166360ca26c',
  arm64:'2e0b794a679da7b72addaa8e48bd889d92347c25bc08416273e1045fb7207b30'
}

function executable() {
  const file=path.join(__dirname,'bin','clo-'+process.arch)
  if (process.platform!=='linux'||!hashes[process.arch]) throw Error('CloudPub requires Linux x64 or arm64')
  if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==hashes[process.arch])
    throw Error('CloudPub binary checksum mismatch')
  fs.chmodSync(file,0o700)
  return file
}

function readToken(dir) {
  const file=path.join(dir,'cloudpub.token')
  let token=process.env.CLOUDPUB_TOKEN
  if (!token && fs.existsSync(file)) {
    fs.chmodSync(file,0o600)
    token=fs.readFileSync(file,'utf8')
  }
  if (token===undefined) return null
  token=token.trim()
  if (!/^[A-Za-z0-9._=-]{16,512}$/.test(token)) throw Error('Check data/cloudpub.token format')
  return token
}

// The CLI reads a private, already unlinked descriptor. No token in argv or logs.
function launch(dir,token,args) {
  const binary=executable()
  const agent=path.join(dir,'cloudpub.id')
  if (!fs.existsSync(agent)) fs.writeFileSync(agent,crypto.randomUUID(),{flag:'wx',mode:0o600})
  const config=[
    'agent_id = '+JSON.stringify(fs.readFileSync(agent,'utf8').trim()),
    'token = '+JSON.stringify(token),
    'server = "https://cloudpub.ru/"','heartbeat_timeout = 40',
    '[transport]','type = "websocket"','[transport.tcp]','[transport.tls]',
    '[transport.websocket]','tls = true'
  ].join('\n')
  const tmp=path.join(dir,'.cloudpub-'+crypto.randomUUID())
  const fd=fs.openSync(tmp,'wx+',0o600)
  try {
    fs.unlinkSync(tmp)
    fs.writeFileSync(fd,config)
    return spawn(binary,['-r','-l','off','-c','/proc/self/fd/3',...args],{
      stdio:['ignore','pipe','pipe',fd],
      env:{HOME:path.resolve(dir),PATH:'/usr/bin:/bin',LANG:'C.UTF-8',
        RUST_LOG:'hyper=off,tokio_postgres=off,pingora_core=off,pingora_pool=off,tungstenite=off'}
    })
  } finally { fs.closeSync(fd) }
}

function published(line) {
  const match=line.match(/->\s+(https:\/\/[a-zA-Z0-9.-]+(?::\d+)?)(?:\/|\s|$)/)
  if (!match) return null
  try {return new URL(match[1]).origin} catch {return null}
}

function start(server,port,token) {
  let stopping=false, child, timer, delay=5000
  function connect() {
    child=launch('data',token,['publish','http','127.0.0.1:'+port])
    let reason='Check CloudPub token, account limits and outgoing HTTPS'
    child.on('error',()=>{reason='Cannot run clo. Use a Debian Node.js 24 image with executable files'})
    readline.createInterface({input:child.stderr}).on('line',line=>{
      if (/unauthori|token|forbidden|401/i.test(line)) reason='Check CloudPub token'
    })
    readline.createInterface({input:child.stdout}).on('line',line=>{
      const url=published(line)
      if (url) {
        delay=5000
        console.log('CloudPub HTTPS:',url)
      }
    })
    child.once('close',()=>{
      if (stopping) return
      console.warn('CloudPub stopped.',reason,'Retry in',delay/1000,'s')
      timer=setTimeout(connect,delay)
      delay=Math.min(120000,delay*2)
    })
  }
  function stop() {
    stopping=true
    clearTimeout(timer)
    child?.kill('SIGTERM')
    server.close()
    setTimeout(()=>{child?.kill('SIGKILL'); process.exit(0)},4000).unref()
  }
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  connect()
}
module.exports={start,readToken,launch,published}
