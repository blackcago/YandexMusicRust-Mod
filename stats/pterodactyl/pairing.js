'use strict'
const crypto=require('node:crypto')
const fs=require('node:fs')

async function code(req) {
  let body=''
  for await (const chunk of req) {
    if (chunk.length+body.length>64) return null
    body+=chunk.toString('latin1')
  }
  return /^[a-f0-9]{64}$/.test(body) ? body : null
}

module.exports=function pairing(file,clock,limited) {
  let approval
  return {
    async redeem(req,finish) {
      if (limited('pair',120)) return finish(429)
      const secret=await code(req)
      if (!secret) return finish(400)
      if (!approval || approval.expires<=clock() ||
          crypto.createHash('sha256').update(secret).digest('hex')!==approval.hash) return finish(202)
      approval=null
      return finish(200,fs.readFileSync(file,'utf8').trim())
    },
    async authorize(req,res,finish) {
      if (req.method==='POST') {
        // Cross-origin forms cannot send this header. No CORS preflight is allowed.
        if (req.headers['x-ym-pair']!=='approve' ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin')) return finish(403)
        const hash=await code(req)
        if (!hash) return finish(400)
        approval={hash,expires:clock()+60}
        return finish(204)
      }
      const nonce=crypto.randomBytes(18).toString('base64')
      res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return finish(200,`<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Привязка ПК</title>
<style>body{background:#141318;color:white;font:18px/1.5 system-ui;margin:10vh auto;max-width:28rem;padding:1rem}
strong{font: bold 32px monospace;letter-spacing:4px}button{background:#ffdf60;color:#241e08;font:inherit;border:0;border-radius:12px;padding:12px;cursor:pointer}a{color:#ffdf60}</style>
<h1>Привязка ПК</h1><strong id="code"></strong>
<p id="info">Подтвердите, только если сами открыли привязку в клиенте и код в его окне совпадает.</p>
<button disabled>Код совпадает, привязать</button><p><a href="/">Статистика</a></p>
<script nonce="${nonce}">
const hash=location.hash.slice(1),btn=document.querySelector('button'),info=document.querySelector('#info')
history.replaceState(null,'','/pair')
if (/^[a-f0-9]{64}$/.test(hash)) {
  document.querySelector('#code').textContent=hash.slice(0,8)
  btn.disabled=false
} else info.textContent='Запустите привязку в клиенте через меню в трее.'
btn.onclick=async()=>{
  btn.disabled=true
  try {
    const r=await fetch('/pair',{method:'POST',headers:{'X-YM-Pair':'approve'},body:hash})
    if(r.status!==204) throw Error()
    info.textContent='Подтверждено. Через несколько секунд обновите статистику. Если прошло больше трёх минут, повторите привязку из трея.'
  } catch { info.textContent='Ошибка подключения. Попробуйте ещё раз.'; btn.disabled=false }
}
</script></html>`)
    }
  }
}
