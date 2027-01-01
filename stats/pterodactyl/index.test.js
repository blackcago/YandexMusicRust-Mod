const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const create=require('./index')
test('private dashboard, opt-in, validation, persistent counts and version changes',async t=>{
  const dir=fs.mkdtempSync(os.tmpdir()+'/ym-')
  let now=1750000000,server,base
  async function start(opts) {
    if(server) await new Promise(resolve=>server.close(resolve))
    server=create({dir,clock:()=>now,...opts})
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    base='http://127.0.0.1:'+server.address().port
  }
  await start({})
  t.after(()=>server.close(()=>fs.rmSync(dir,{recursive:true})))
  const proxy={'x-forwarded-proto':'https'}
  const headers={...proxy,authorization:'Basic '+Buffer.from('owner:'+fs.readFileSync(dir+'/owner','utf8')).toString('base64')}
  const get=async()=> (await fetch(base+'/api/stats',{headers})).json()
  const event={id:crypto.randomUUID(),version:'5.137.0'}
  const post=async data=>(await fetch(base+'/v1/activity',{method:'POST',headers:{...proxy,'content-type':'application/json'},body:JSON.stringify({...event,...data})})).status
  assert.equal((await fetch(base,{headers})).status,403)
  await start({proxy:true})
  assert.equal(await post(),503)
  for(const route of ['/','/api/stats']) {
    assert.equal((await fetch(base+route,{headers:proxy})).status,401)
    assert.equal((await fetch(base+route,{headers:{...proxy,authorization:'Basic bad'}})).status,401)
  }
  await start({proxy:true,enabled:true})
  for(const bad of [{version:'1.x'},{id:'invalid'},{track:'x'}]) assert.equal(await post(bad),400)
  assert.equal(await post(),204)
  assert.equal(await post(),429)
  now+=300
  assert.equal(await post({version:'5.138.0'}),204)
  assert.equal(await post({id:crypto.randomUUID()}),204)
  await start({proxy:true})
  const data=await get()
  assert.deepEqual(data.versions,[['5.137.0',1],['5.138.0',1]])
  assert.equal(data.days.at(-1)[1],2)
  assert.deepEqual(data.active,{'15m':2,'24h':2,'30d':2})
  const html=await (await fetch(base,{headers})).text()
  for (const value of [event.id,'Сегодня · 2','50%','5.138.0','height:90%']) assert.ok(html.includes(value),value)
  now+=901
  assert.equal((await get()).active['15m'],0)
  now+=86400
  assert.equal((await get()).active['24h'],0)
  now+=30*86400
  assert.equal((await get()).active['30d'],0)
})

test('CloudPub loopback, owner authentication and disabled collection',async t=>{
  const cp=require('./cloudpub')
  assert.equal(cp.published('Service published: http://127.0.0.1:4000 -> https://demo.cloudpub.online:443/'),'https://demo.cloudpub.online')
  assert.equal(cp.published('error: https://cloudpub.ru'),null)
  const dir=fs.mkdtempSync(os.tmpdir()+'/ym-')
  const server=create({dir,tunnel:true})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close(()=>fs.rmSync(dir,{recursive:true})))
  const base='http://127.0.0.1:'+server.address().port
  const headers={authorization:'Basic '+Buffer.from('owner:'+fs.readFileSync(dir+'/owner','utf8')).toString('base64')}
  assert.equal((await fetch(base)).status,401)
  assert.equal((await fetch(base,{headers})).status,200)
  assert.equal((await fetch(base,{headers:{...headers,'x-forwarded-proto':'http'}})).status,403)
  assert.equal((await fetch(base+'/v1/activity',{method:'POST'})).status,503)
  assert.equal((await fetch(base+'/data/owner',{headers})).status,404)
  if (fs.existsSync(__dirname+'/bin/clo-'+process.arch)) {
    const child=cp.launch(dir,'synthetic_token_only',['options'])
    child.stdout.resume()
    child.stderr.resume()
    assert.equal(await new Promise(resolve=>child.once('close',resolve)),0)
  }
})

test('owner test accepts only the paired ID and build',async t=>{
  const dir=fs.mkdtempSync(os.tmpdir()+'/ym-')
  const server=create({dir,tunnel:true,ownerTest:true})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close(()=>fs.rmSync(dir,{recursive:true})))
  const base='http://127.0.0.1:'+server.address().port
  const headers={authorization:'Basic '+Buffer.from('owner:'+fs.readFileSync(dir+'/owner','utf8')).toString('base64')}
  const post=async(id,version)=>(await fetch(base+'/v1/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,version})})).status
  const id=fs.readFileSync(dir+'/test-id.txt','utf8')
  assert.equal(await post(crypto.randomUUID(),'5.138.0'),403)
  assert.equal(await post(id,'5.137.0'),403)
  assert.equal(await post(id,'5.138.0'),204)
  assert.equal(await post(id,'5.138.0'),429)
  assert.equal((await fetch(base+'/data/test-id.txt')).status,404)
  assert.equal((await (await fetch(base+'/api/stats',{headers})).json()).active['15m'],1)
  assert.match(await (await fetch(base,{headers})).text(),/Личный тест/)
})

test('browser approval is authenticated, expires, and upgrades retain one installation',async t=>{
  const dir=fs.mkdtempSync(os.tmpdir()+'/ym-')
  let now=1750000000
  const server=create({dir,tunnel:true,ownerTest:true,clock:()=>now})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close(()=>fs.rmSync(dir,{recursive:true})))
  const base='http://127.0.0.1:'+server.address().port
  const headers={authorization:'Basic '+Buffer.from('owner:'+fs.readFileSync(dir+'/owner','utf8')).toString('base64')}
  const secret=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','')
  const hash=require('node:crypto').createHash('sha256').update(secret).digest('hex')
  const approve=h=>fetch(base+'/pair',{method:'POST',headers:h,body:hash})
  const redeem=body=>fetch(base+'/v1/pair',{method:'POST',body})
  const valid={...headers,'x-ym-pair':'approve'}
  assert.equal((await fetch(base+'/pair')).status,401)
  assert.equal((await fetch(base+'/pair',{headers})).status,200)
  assert.equal((await approve({})).status,401)
  assert.equal((await approve(headers)).status,403)
  assert.equal((await approve(valid)).status,204)
  now+=61
  assert.equal((await redeem(secret)).status,202)
  assert.equal((await approve(valid)).status,204)
  assert.equal((await redeem('b'.repeat(64))).status,202)
  const id=await (await redeem(secret)).text()
  assert.equal(id,fs.readFileSync(dir+'/test-id.txt','utf8'))
  assert.equal((await redeem(secret)).status,202)
  for(const version of ['5.138.0','5.139.0','5.140.0']) {
    now+=300
    const response=await fetch(base+'/v1/activity',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,version})})
    assert.equal(response.status,204)
  }
  const stats=await (await fetch(base+'/api/stats',{headers})).json()
  assert.deepEqual(stats.versions,[['5.140.0',1]])
  assert.equal(stats.active['30d'],1)
})
