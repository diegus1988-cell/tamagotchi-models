/** Telegram Login: isolated browser sign-in. No write permission on pet data. */
const issuer='https://oauth.telegram.org';
export const origin='https://capurex.lalibertadmovil.workers.dev';
const base='/cuenta-web',callback=origin+base+'/volver';
const txCookie='__Host-capu-web-flow',sessionCookie='__Host-capu-web-session';
const flowSeconds=600,sessionSeconds=30*86400;
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const isToken=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s);
const baseHeaders={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
const schemaCache=new WeakMap();
function encode(bytes){return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=*$/,'');}
function decode(s){if(!/^[A-Za-z0-9_-]+$/.test(s))throw Error('encoding');return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
function random(){return encode(crypto.getRandomValues(new Uint8Array(32)));}
async function digest(s){return encode(await crypto.subtle.digest('SHA-256',encoder.encode(s)));}
function cookie(name,value,age){return name+'='+value+'; Path=/; Max-Age='+age+'; Secure; HttpOnly; SameSite=Lax';}
function existingCookie(req,name){const all=(req.headers.get('cookie')||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(name+'='));return all.length===1?all[0].slice(name.length+1):null;}
function redirect(path,cookies=[]){const headers=new Headers({...baseHeaders,Location:path});for(const value of cookies)headers.append('Set-Cookie',value);return new Response(null,{status:303,headers});}
function configOIDC(env){return env.CAPUREX_WEB_LOGIN==='on'&&/^[1-9][0-9]{4,15}$/.test(env.CAPUREX_LOGIN_CLIENT_ID||'')&&/^[\x21-\x7e]{16,512}$/.test(env.CAPUREX_LOGIN_SECRET||'');}
const pairEnabled=env=>env.CAPUREX_WEB_PAIR==='on'&&/^[1-9][0-9]{0,15}$/.test(env.CAPUREX_WEB_PAIR_OWNER||'');
const config=env=>pairEnabled(env)||configOIDC(env);
const pairCookie='__Host-capu-web-pair', alphabet='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function makeCode(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>alphabet[n&31]).join('');}
function withSchema(db){
 let p=schemaCache.get(db);if(p)return p;
 p=db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS capurex_web_login_flow_v1(browser_hash TEXT PRIMARY KEY,state_hash TEXT NOT NULL,verifier TEXT NOT NULL,expires INTEGER NOT NULL)'),
  db.prepare('CREATE INDEX IF NOT EXISTS capu_web_flow_exp_v1 ON capurex_web_login_flow_v1(expires)'),
  db.prepare('CREATE TABLE IF NOT EXISTS capurex_web_pair_v1(browser_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, owner_id TEXT)'),
  db.prepare('CREATE INDEX IF NOT EXISTS capu_web_pair_exp_v1 ON capurex_web_pair_v1(expires)'),
  db.prepare('CREATE TABLE IF NOT EXISTS capurex_web_resume_v1(ticket_hash TEXT PRIMARY KEY,browser_hash TEXT NOT NULL,owner_id TEXT NOT NULL,expires INTEGER NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS capurex_web_session_v1(session_hash TEXT PRIMARY KEY,owner_id TEXT NOT NULL,expires INTEGER NOT NULL)'),
  db.prepare('CREATE INDEX IF NOT EXISTS capu_web_session_exp_v1 ON capurex_web_session_v1(expires)')
 ]).catch(e=>{schemaCache.delete(db);throw e});schemaCache.set(db,p);return p;
}
export async function verifyIdToken(jwt,clientId,fetcher,now){
 if(typeof jwt!=='string'||jwt.length>12000)throw Error('invalid token');
 const parts=jwt.split('.');if(parts.length!==3)throw Error('invalid token');
 const head=JSON.parse(decoder.decode(decode(parts[0])));
 if(head.alg!=='RS256'||typeof head.kid!=='string'||head.kid.length>120||!head.kid||head.crit||head.jku||head.jwk||head.x5u)throw Error('invalid header');
 const resp=await fetcher(issuer+'/.well-known/jwks.json',{redirect:'error',signal:AbortSignal.timeout(6000)});
 if(!resp.ok)throw Error('provider keys');
 const set=await resp.json();
 const keys=Array.isArray(set.keys)?set.keys.filter(k=>k.kid===head.kid&&k.kty==='RSA'&&(!k.use||k.use==='sig')&&(!k.alg||k.alg==='RS256')):[];
 if(keys.length!==1)throw Error('signing key');
 const key=await crypto.subtle.importKey('jwk',keys[0],{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
 const ok=await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,decode(parts[2]),encoder.encode(parts[0]+'.'+parts[1]));
 if(!ok)throw Error('signature');
 const data=JSON.parse(decoder.decode(decode(parts[1])));
 if(data.iss!==issuer||data.aud!==clientId||!Number.isInteger(data.iat)||data.iat>now+60||data.iat<now-flowSeconds||!Number.isInteger(data.exp)||data.exp<=now||data.exp<=data.iat||
  (data.nbf!=null&&(!Number.isInteger(data.nbf)||data.nbf>now+30))||typeof data.sub!=='string'||!data.sub||data.sub.length>160)throw Error('claims');
 // The documented profile.id maps to the existing Mini App ID. Never use OIDC sub or username as a Telegram ID.
 const owner=typeof data.id==='number'&&Number.isSafeInteger(data.id)?String(data.id):data.id;
 if(typeof owner!=='string'||!/^[1-9][0-9]{0,15}$/.test(owner)||!Number.isSafeInteger(Number(owner)))throw Error('missing Telegram ID');
 return owner;
}
export async function readBrowserSession(req,env,now=Math.floor(Date.now()/1000)){
 if(!config(env)||!env.DB)return null;
 const token=existingCookie(req,sessionCookie);if(!isToken(token))return null;
 await withSchema(env.DB);
 const row=await env.DB.prepare('SELECT owner_id FROM capurex_web_session_v1 WHERE session_hash=? AND expires>?').bind(await digest(token),now).first();
 return pairEnabled(env)&&row?.owner_id!==env.CAPUREX_WEB_PAIR_OWNER?null:row?.owner_id||null;
}
const esc=s=>String(s).replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[x]);
function page({title,note,body='',status=200,cookies=[],scriptHash=null}){
 const headers=new Headers({...baseHeaders,'Referrer-Policy':scriptHash?'no-referrer':'same-origin','Content-Type':'text/html; charset=utf-8'});
 if(scriptHash)headers.set('Content-Security-Policy',baseHeaders['Content-Security-Policy']+"; script-src 'sha256-"+scriptHash+"'");
 for(const value of cookies)headers.append('Set-Cookie',value);
 return new Response(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#17253a"><title>CapuRex · Cuenta web</title><style>:root{color-scheme:dark;font:16px/1.5 system-ui;background:#17253a;color:#fff4d8}body{margin:0;min-height:100dvh;display:grid;place-items:center}main{box-sizing:border-box;width:min(93vw,29rem);padding:2rem 1.4rem;background:#22334a;border:1px solid #536e79;border-radius:20px}h1{font-size:clamp(1.7rem,8vw,2.4rem);line-height:1.04;margin:.7rem 0}small{color:#8fddc2;font-weight:800;letter-spacing:.08em}p{color:#d9e8e5}button{background:#96e0c3;color:#132b2c;padding:.85rem 1rem;min-height:48px;width:100%;border:0;border-radius:10px;font:700 1rem system-ui;cursor:pointer}a{color:#a7e8d4}form{margin:1rem 0 0}</style><main><small>CAPUREX · ACCESO WEB</small><h1>${esc(title)}</h1><p>${esc(note)}</p>${body}</main></html>`,{status,headers});
}
export async function approveBrowserPair(env,owner,text,now=Math.floor(Date.now()/1000)){
 if(!pairEnabled(env)||!env.DB)return null;
 const match=/^\/vincular(?:@CapuRexbot)?(?:\s+([2-9A-HJ-NP-Z]{16}))?$/i.exec(String(text).trim());
 if(!match||!match[1])return {ok:false,help:true};
 if(owner!==env.CAPUREX_WEB_PAIR_OWNER)return {ok:false};
 await withSchema(env.DB);
 const pair=await env.DB.prepare('UPDATE capurex_web_pair_v1 SET owner_id=? WHERE code_hash=? AND expires>? AND owner_id IS NULL RETURNING browser_hash,expires').bind(owner,await digest(match[1].toUpperCase()),now).first();
 if(!pair)return {ok:false};
 const ticket=random();
 await env.DB.batch([
  env.DB.prepare('DELETE FROM capurex_web_resume_v1 WHERE expires<=?').bind(now),
  env.DB.prepare('INSERT INTO capurex_web_resume_v1(ticket_hash,browser_hash,owner_id,expires) VALUES(?,?,?,?)').bind(await digest(ticket),pair.browser_hash,owner,Math.min(pair.expires,now+300))
 ]);
 return {ok:true,url:origin+base+'?continuar=1#'+ticket};
}
function landing(configured,error=false,pair=false){
 return page({title:'Abre tu partida',note:!configured?'El acceso web todavía no está activado. Puedes seguir jugando desde Telegram.':error?'No se completó el inicio de sesión. Puedes intentarlo de nuevo.':'Usa tu cuenta de Telegram para comprobar que podemos recuperar tu mascota existente.',
 body:(configured?`<form action="${base}/${pair?'vincular':'iniciar'}" method="post"><button>Entrar con Telegram</button></form>`:'')+'<p><a href="https://t.me/CapuRexbot">Abrir en Telegram</a></p>'});
}
const methods=new Map([[base,'GET'],[base+'/iniciar','POST'],[base+'/volver','GET'],[base+'/salir','POST'],[base+'/vincular','POST'],[base+'/confirmar','POST'],[base+'/mover-refugio','POST']]);
export async function browserAuthRoute(req,env,{fetcher=fetch,pilotRead=null,pilotMove=null,now=Math.floor(Date.now()/1000)}={}){
 const u=new URL(req.url),method=methods.get(u.pathname);
 if(!method)return null;
 if(req.method!==method)return new Response('Método no permitido',{status:405,headers:{...baseHeaders,Allow:method}});
 if(req.method==='POST'){
  const supplied=req.headers.get('origin');
  const sameBrowserForm=(supplied===null||supplied==='null')&&req.headers.get('sec-fetch-site')==='same-origin'&&req.headers.get('sec-fetch-mode')==='navigate';
  if(supplied!==origin&&!sameBrowserForm)return new Response('Origen no permitido',{status:403,headers:baseHeaders});
 }
 const ready=config(env)&&env.DB;const clearTx=cookie(txCookie,'',0);
 if(!ready)return u.pathname===base?landing(false):page({title:'Acceso no disponible',note:'Todavía no está habilitado el acceso web.',status:503});
 try{
  if(u.pathname===base){
   if(u.searchParams.get('continuar')==='1'&&pairEnabled(env)){
    const script="(()=>{const t=location.hash.slice(1);const f=document.querySelector('form');history.replaceState(null,'','/cuenta-web?continuar=1');if(!/^[A-Za-z0-9_-]{43}$/.test(t)){document.querySelector('#continuarAviso').textContent='Abre otra vez el botón de confirmación del bot.';return;}f.elements.continuar.value=t;f.querySelector('button').disabled=false;})();";
    const scriptHash=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(script)))));
    return page({title:'Telegram ya confirmó tu cuenta',note:'Pulsa continuar para abrir la prueba en este navegador.',body:'<p id="continuarAviso"></p><form action="/cuenta-web/confirmar" method="post"><input type="hidden" name="continuar"><button disabled>Continuar en este navegador</button></form><script>'+script+'</'+'script>',scriptHash});
   }
   const owner=await readBrowserSession(req,env,now);if(!owner)return landing(true,u.searchParams.get('error')==='1',pairEnabled(env));
   const pet=await env.DB.prepare('SELECT name FROM pets WHERE telegram_id=? AND birth_at IS NOT NULL').bind(owner).first();
   if(pet&&env.CAPUREX_SYNC_PILOT==='on'&&pilotRead){
    const progress=await pilotRead(req,env).then(r=>r.ok?r.json():null).catch(()=>null);
    if(progress?.ready&&progress.rev>0){
     const label=progress.value.homeInside?'Dentro del refugio':'Fuera del refugio';
     const actions=env.CAPUREX_WEB_WRITE==='on'?
      '<form action="/cuenta-web/mover-refugio" method="post"><input type="hidden" name="rev" value="'+progress.rev+'"><input type="hidden" name="inside" value="'+(!progress.value.homeInside?'1':'0')+'"><button>'+
      (progress.value.homeInside?'Salir del refugio':'Entrar al refugio')+'</button></form>':'';
     const msg=u.searchParams.get('conflicto')==='1'?'La partida cambió en otro dispositivo. Te mostramos dónde está ahora.':'Prueba de sincronización. No cambia el saldo ni los artículos.';
     return page({title:'Hola, '+pet.name,note:msg,body:'<p><b>'+label+'</b></p>'+actions+'<form action="/cuenta-web/salir" method="post"><button>Cerrar sesión</button></form>'});
    }
   }
   return page({title:pet?'Hola, '+pet.name:'No se encontró mascota',note:pet?'Esta cuenta coincide con tu mascota de Telegram. Esta prueba solo comprueba la cuenta: no cambia ni sincroniza tu partida.':'Revisa que sea la misma cuenta con la que juegas en Telegram. Aquí no se creará otra mascota.',
    body:`<form action="${base}/salir" method="post"><button>Cerrar sesión</button></form><p><a href="https://t.me/CapuRexbot">Volver a CapuRex en Telegram</a></p>`});
  }
  if(u.pathname===base+'/mover-refugio'){
   if(!pilotMove||env.CAPUREX_WEB_WRITE!=='on')return redirect(base);
   const ct=req.headers.get('content-type')||'',reader=req.body?.getReader();
   if(!/^application\/x-www-form-urlencoded(?:;|$)/i.test(ct)||!reader)return redirect(base+'?conflicto=1');
   const decoder=new TextDecoder();let raw='',size=0;
   try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>256){await reader.cancel();return redirect(base+'?conflicto=1');}raw+=decoder.decode(value,{stream:true});}raw+=decoder.decode();}
   catch(_){return redirect(base+'?conflicto=1');}
   const form=new URLSearchParams(raw),rev=form.get('rev'),inside=form.get('inside');
   if(!/^[1-9][0-9]{0,14}$/.test(rev||'')||!['0','1'].includes(inside)||[...form.keys()].length!==2)return redirect(base+'?conflicto=1');
   const result=await pilotMove(req,env,{rev:Number(rev),inside:inside==='1'});
   return redirect(result.ok?base:base+'?conflicto=1');
  }
  await withSchema(env.DB);
  if(u.pathname===base+'/vincular'){
   if(!pairEnabled(env))return landing(false);
   const browser=random(),cmd=makeCode(),prior=existingCookie(req,pairCookie);
   const stmts=[env.DB.prepare('DELETE FROM capurex_web_pair_v1 WHERE expires<=?').bind(now)];
   if(isToken(prior))stmts.push(env.DB.prepare('DELETE FROM capurex_web_pair_v1 WHERE browser_hash=? AND owner_id IS NULL').bind(await digest(prior)));
   stmts.push(env.DB.prepare('INSERT INTO capurex_web_pair_v1(browser_hash,code_hash,expires) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM capurex_web_pair_v1)<120').bind(await digest(browser),await digest(cmd),now+flowSeconds));
   const written=await env.DB.batch(stmts);
   if(written.at(-1)?.meta?.changes===0)return page({title:'Prueba ocupada',note:'Inténtalo de nuevo en unos minutos.',status:429});
   return page({title:'Confirma en Telegram',note:'Envía este comando solamente a @CapuRexbot. Usa únicamente el código que esta pantalla acaba de generarte. Caduca en 10 minutos.',
    body:'<p><code>/vincular '+cmd+'</code></p><p><a href="https://t.me/CapuRexbot?text='+encodeURIComponent('/vincular '+cmd)+'">Abrir el bot con el comando</a></p><form action="/cuenta-web/confirmar" method="post"><button>Ya envié el comando</button></form>',cookies:[cookie(pairCookie,browser,flowSeconds)]});
  }
  if(u.pathname===base+'/confirmar'){
   if(!pairEnabled(env))return landing(false);
   const browser=existingCookie(req,pairCookie);
   let ticket=null;
   const body=req.body?.getReader();
   if(body&&/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers.get('content-type')||'')){
    let raw='',size=0;const rd=new TextDecoder();
    try{for(;;){const {done,value}=await body.read();if(done)break;size+=value.length;if(size>256){await body.cancel();return redirect(base+'?error=1');}raw+=rd.decode(value,{stream:true});}raw+=rd.decode();}
    catch(_){return redirect(base+'?error=1');}
    const form=new URLSearchParams(raw);
    if(form.has('continuar')){
     if([...form.keys()].length!==1||!isToken(form.get('continuar')))return redirect(base+'?error=1');
     ticket=await digest(form.get('continuar'));
    }
   }
   if(!ticket&&!isToken(browser))return redirect(base+'?error=1');
   const key=ticket?null:await digest(browser),token=random(),session=await digest(token),old=existingCookie(req,sessionCookie);
   // Consume exactly once, in the same D1 batch that grants the browser session.
   const stmts=ticket?[
    env.DB.prepare('INSERT INTO capurex_web_session_v1(session_hash,owner_id,expires) SELECT ?,p.owner_id,? FROM capurex_web_resume_v1 t JOIN capurex_web_pair_v1 p ON p.browser_hash=t.browser_hash AND p.owner_id=t.owner_id WHERE t.ticket_hash=? AND t.expires>? AND p.expires>? AND p.owner_id=?').bind(session,now+sessionSeconds,ticket,now,now,env.CAPUREX_WEB_PAIR_OWNER),
    env.DB.prepare('DELETE FROM capurex_web_pair_v1 WHERE browser_hash=(SELECT browser_hash FROM capurex_web_resume_v1 WHERE ticket_hash=?) AND EXISTS(SELECT 1 FROM capurex_web_session_v1 WHERE session_hash=?)').bind(ticket,session),
    env.DB.prepare('DELETE FROM capurex_web_resume_v1 WHERE ticket_hash=?').bind(ticket)
   ]:[
    env.DB.prepare('INSERT INTO capurex_web_session_v1(session_hash,owner_id,expires) SELECT ?,owner_id,? FROM capurex_web_pair_v1 WHERE browser_hash=? AND expires>? AND owner_id=?').bind(session,now+sessionSeconds,key,now,env.CAPUREX_WEB_PAIR_OWNER),
    env.DB.prepare('DELETE FROM capurex_web_pair_v1 WHERE browser_hash=? AND EXISTS(SELECT 1 FROM capurex_web_session_v1 WHERE session_hash=?)').bind(key,session)
   ];
   if(isToken(old))stmts.push(env.DB.prepare('DELETE FROM capurex_web_session_v1 WHERE session_hash=? AND EXISTS(SELECT 1 FROM capurex_web_session_v1 WHERE session_hash=?)').bind(await digest(old),session));
   await env.DB.batch(stmts);
   if(!await env.DB.prepare('SELECT owner_id FROM capurex_web_session_v1 WHERE session_hash=?').bind(session).first()){
    if(ticket)return redirect(base+'?error=1');
    const pair=await env.DB.prepare('SELECT expires FROM capurex_web_pair_v1 WHERE browser_hash=? AND expires>?').bind(key,now).first();
    if(!pair)return redirect(base+'?error=1',[cookie(pairCookie,'',0)]);
    return page({title:'Falta confirmar',note:'No hemos recibido el comando en el bot todavía.',body:'<p><a href="https://t.me/CapuRexbot">Volver a CapuRex en Telegram</a></p><form action="/cuenta-web/confirmar" method="post"><button>Ya envié el comando</button></form><p><a href="/cuenta-web">Empezar de nuevo</a></p>'});
   }
   return redirect(base,[cookie(pairCookie,'',0),cookie(sessionCookie,token,sessionSeconds)]);
  }
  if(u.pathname===base+'/salir'){
   const token=existingCookie(req,sessionCookie);
   if(isToken(token))await env.DB.prepare('DELETE FROM capurex_web_session_v1 WHERE session_hash=?').bind(await digest(token)).run();
   return redirect(base,[cookie(sessionCookie,'',0),clearTx]);
  }
  if(!configOIDC(env))return landing(false);
  if(u.pathname===base+'/iniciar'){
   const state=random(),verifier=random(),browser=random();
   await env.DB.batch([
    env.DB.prepare('DELETE FROM capurex_web_login_flow_v1 WHERE expires<=?').bind(now),
    env.DB.prepare('DELETE FROM capurex_web_session_v1 WHERE expires<=?').bind(now),
    env.DB.prepare('INSERT INTO capurex_web_login_flow_v1(browser_hash,state_hash,verifier,expires) VALUES(?,?,?,?)').bind(await digest(browser),await digest(state),verifier,now+flowSeconds)
   ]);
   const authorize=new URL(issuer+'/auth');authorize.search=new URLSearchParams({response_type:'code',client_id:env.CAPUREX_LOGIN_CLIENT_ID,redirect_uri:callback,scope:'openid profile',state,code_challenge:await digest(verifier),code_challenge_method:'S256'}).toString();
   return redirect(authorize.href,[cookie(txCookie,browser,flowSeconds)]);
  }
  const state=u.searchParams.get('state'), code=u.searchParams.get('code'), browser=existingCookie(req,txCookie);
  if(!isToken(state)||!isToken(browser)||u.searchParams.getAll('state').length!==1)return redirect(base+'?error=1');
  const flow=await env.DB.prepare('DELETE FROM capurex_web_login_flow_v1 WHERE browser_hash=? AND state_hash=? AND expires>? RETURNING verifier').bind(await digest(browser),await digest(state),now).first();
  if(!flow||u.searchParams.has('error')||u.searchParams.getAll('code').length!==1||!code||!/^[-A-Za-z0-9._~]{1,2048}$/.test(code))return redirect(base+'?error=1',[clearTx]);
  const resp=await fetcher(issuer+'/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(6500),
   headers:{Authorization:'Basic '+btoa(env.CAPUREX_LOGIN_CLIENT_ID+':'+env.CAPUREX_LOGIN_SECRET),'Content-Type':'application/x-www-form-urlencoded'},
   body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:callback,client_id:env.CAPUREX_LOGIN_CLIENT_ID,code_verifier:flow.verifier})});
  if(!resp.ok)throw Error('exchange');
  const owner=await verifyIdToken((await resp.json()).id_token,env.CAPUREX_LOGIN_CLIENT_ID,fetcher,now);
  const old=existingCookie(req,sessionCookie),token=random(),stmts=[];
  if(isToken(old))stmts.push(env.DB.prepare('DELETE FROM capurex_web_session_v1 WHERE session_hash=?').bind(await digest(old)));
  stmts.push(env.DB.prepare('INSERT INTO capurex_web_session_v1(session_hash,owner_id,expires) VALUES(?,?,?)').bind(await digest(token),owner,now+sessionSeconds));
  await env.DB.batch(stmts);
  return redirect(base,[clearTx,cookie(sessionCookie,token,sessionSeconds)]);
 }catch(_){return u.pathname===base+'/volver'?redirect(base+'?error=1',[clearTx]):page({title:'No se pudo abrir',note:'No se cambió tu partida. Inténtalo más tarde.',status:503});}
}
