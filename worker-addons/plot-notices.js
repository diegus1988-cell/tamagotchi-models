const plotNoticeInit=new WeakMap();
const PLOT_NOTE_PRESET=Object.freeze({compliment:'¡Tu Tierra es preciosa! ✨',affection:'Te dejo un abrazo enorme. 💚'});
const PLOT_ACTION_TEXT=Object.freeze({entry:'ha visitado tu Tierra',mess:'ha dejado una caca',scare:'ha gastado una broma',tomato:'ha lanzado un tomate',note:'te ha dejado una nota',compliment:'te ha dejado un piropo',affection:'te ha dejado una muestra de cariño'});
async function plotNoticeSchema(db){
 if(!plotNoticeInit.has(db)){const p=(async()=>{await dinoPlotSchema(db);await db.batch([
 db.prepare('CREATE TABLE IF NOT EXISTS pet_plot_notice_settings(owner_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL CHECK(enabled IN(0,1)))'),
 db.prepare('CREATE TABLE IF NOT EXISTS pet_plot_arrivals(actor_id TEXT NOT NULL,entry_id TEXT NOT NULL,owner_id TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(actor_id,entry_id))'),
 db.prepare('CREATE TABLE IF NOT EXISTS pet_plot_guest_notes(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL,request_id TEXT NOT NULL,entry_id TEXT NOT NULL,owner_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL,created_ms INTEGER NOT NULL,UNIQUE(actor_id,request_id),UNIQUE(actor_id,entry_id))'),
 db.prepare('CREATE INDEX IF NOT EXISTS pet_plot_guest_notes_owner ON pet_plot_guest_notes(owner_id,id DESC)'),
 db.prepare('CREATE INDEX IF NOT EXISTS pet_plot_guest_notes_actor ON pet_plot_guest_notes(actor_id,created_ms)'),
 db.prepare('CREATE TABLE IF NOT EXISTS pet_plot_notice_claims(owner_id TEXT NOT NULL,actor_id TEXT NOT NULL,kind TEXT NOT NULL,event_key TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(owner_id,actor_id,kind,event_key))'),
 db.prepare('CREATE INDEX IF NOT EXISTS pet_plot_notice_claims_hour ON pet_plot_notice_claims(owner_id,created_ms)'),
 db.prepare("CREATE TABLE IF NOT EXISTS pet_plot_notice_outbox(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,actor_id TEXT NOT NULL,entry_id TEXT NOT NULL,kind TEXT NOT NULL,event_key TEXT NOT NULL,created_ms INTEGER NOT NULL,due_ms INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL DEFAULT 'queued',body TEXT NOT NULL)"),
 db.prepare("CREATE INDEX IF NOT EXISTS pet_plot_notice_due ON pet_plot_notice_outbox(state,due_ms)"),
 db.prepare("CREATE TABLE IF NOT EXISTS pet_plot_notice_pause(id INTEGER PRIMARY KEY CHECK(id=1),until_ms INTEGER NOT NULL)"),
 db.prepare("CREATE TRIGGER IF NOT EXISTS pet_plot_notice_mirror AFTER INSERT ON pet_plot_notice_outbox BEGIN INSERT INTO pet_plot_notice_claims(owner_id,actor_id,kind,event_key,created_ms) VALUES(NEW.owner_id,NEW.actor_id,NEW.kind,NEW.event_key,NEW.created_ms); END"),
 ]);})().catch(err=>{plotNoticeInit.delete(db);throw err;});plotNoticeInit.set(db,p);}return plotNoticeInit.get(db);
}
async function plotNoticesEnabled(db,id){await plotNoticeSchema(db);return (await db.prepare('SELECT enabled FROM pet_plot_notice_settings WHERE owner_id=?').bind(id).first())?.enabled===1;}
async function plotNoticesSet(db,id,on){if(typeof on!=='boolean')return;await plotNoticeSchema(db);await db.prepare('INSERT INTO pet_plot_notice_settings(owner_id,enabled) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled').bind(id,on?1:0).run();if(!on)await db.prepare("DELETE FROM pet_plot_notice_outbox WHERE owner_id=? AND state='queued'").bind(id).run();}
async function plotRecordArrival(db,actor,owner,entry,now=Date.now()){
 await plotNoticeSchema(db);
 if(!await dinoPlotPassValid(db,actor,owner,entry,now))return false;
 const row=await db.prepare('INSERT INTO pet_plot_arrivals(actor_id,entry_id,owner_id,created_ms) VALUES(?,?,?,?) ON CONFLICT(actor_id,entry_id) DO NOTHING').bind(actor,entry,owner,now).run();
 return !!row.meta?.changes;
}
function plotDisplayText(value){return typeof value==='string'?value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/gu,' ').trim():'';}
const PLOT_NOTICE_TTL=2*3600000,PLOT_NOTICE_ATTEMPTS=4;
async function plotNoticeResult(env,row,send=fetch){
 let response,data;
 try{response=await send('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:row.owner_id,text:row.body,link_preview_options:{is_disabled:true}}),signal:AbortSignal.timeout(4200),redirect:'error'});data=await response.json();}catch(_){return {kind:'uncertain'};}
 if(response.ok&&data?.ok===true)return {kind:'sent'};
 const code=data?.error_code;
 if(data?.ok!==false||!Number.isInteger(code)||code!==response.status)return {kind:'uncertain'};
 if(code===429){const seconds=data?.parameters?.retry_after;return {kind:'limited',delay:Number.isSafeInteger(seconds)&&seconds>0?Math.min(seconds,86400)*1000:60000};}
 if(code>=500&&code<=599)return {kind:'temporary',delay:Math.min(15*60000,60000*2**row.attempt)};
 return {kind:'rejected'};
}
async function plotTryOwnerNotice(env,row,send=fetch,now=Date.now()){
 const db=env.DB;
 if(now-row.created_ms>=PLOT_NOTICE_TTL||!await plotNoticesEnabled(db,row.owner_id)||!await dinoPlotPassValid(db,row.actor_id,row.owner_id,row.entry_id,now)){
  await db.prepare("DELETE FROM pet_plot_notice_outbox WHERE id=? AND state='queued'").bind(row.id).run();return 'stopped';
 }
 const take=await db.prepare("UPDATE pet_plot_notice_outbox SET state='uncertain',body='',attempt=attempt+1 WHERE id=?1 AND state='queued' AND attempt=?2 AND due_ms<=?3 AND NOT EXISTS(SELECT 1 FROM pet_plot_notice_pause WHERE id=1 AND until_ms>?3) AND EXISTS(SELECT 1 FROM pet_plot_notice_settings WHERE owner_id=?4 AND enabled=1)").bind(row.id,row.attempt,now,row.owner_id).run();
 if(!take.meta?.changes)return 'skipped';
 const outcome=await plotNoticeResult(env,row,send);
 const ready=Math.max(now,Date.now())+(outcome.delay||0);
 if(outcome.kind==='limited')await db.prepare("INSERT INTO pet_plot_notice_pause(id,until_ms) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)").bind(ready).run();
 if((outcome.kind==='temporary'||outcome.kind==='limited')&&row.attempt+1<PLOT_NOTICE_ATTEMPTS&&ready<row.created_ms+PLOT_NOTICE_TTL){
  await db.prepare("UPDATE pet_plot_notice_outbox SET state='queued',body=?1,due_ms=?2 WHERE id=?3 AND state='uncertain' AND EXISTS(SELECT 1 FROM pet_plot_notice_settings WHERE owner_id=?4 AND enabled=1)").bind(row.body,ready,row.id,row.owner_id).run();
 }else await db.prepare("DELETE FROM pet_plot_notice_outbox WHERE id=? AND state='uncertain'").bind(row.id).run();
 return outcome.kind;
}
async function plotSendOwnerNotice(env,actor,owner,entry,kind,key,note=''){
 const db=env.DB,now=Date.now();
 if(!env.BOT_TOKEN||!Object.hasOwn(PLOT_ACTION_TEXT,kind)||!await plotNoticesEnabled(db,owner)||!await dinoPlotPassValid(db,actor,owner,entry,now))return;
 const pet=await db.prepare('SELECT name FROM pets WHERE telegram_id=? AND birth_at IS NOT NULL').bind(actor).first();
 if(!pet)return;
 const name=Array.from(plotDisplayText(pet.name).replace(/[^\p{L}\p{M}\p{N} _'-]/gu,'')).slice(0,24).join('')||'Una mascota';
 const body='🏡 '+name+' '+PLOT_ACTION_TEXT[kind]+'.'+(note?'\n\n'+note:'');
 const row={id:crypto.randomUUID(),owner_id:owner,actor_id:actor,entry_id:entry,created_ms:now,attempt:0,body};
 const claim=await db.prepare("INSERT INTO pet_plot_notice_outbox(id,owner_id,actor_id,entry_id,kind,event_key,created_ms,due_ms,body) SELECT ?1,?2,?3,?4,?5,?6,?7,?7,?8 WHERE EXISTS(SELECT 1 FROM pet_plot_arrivals WHERE owner_id=?2 AND actor_id=?3 AND entry_id=?4) AND EXISTS(SELECT 1 FROM pet_plot_notice_settings WHERE owner_id=?2 AND enabled=1) AND NOT EXISTS(SELECT 1 FROM pet_plot_notice_claims WHERE owner_id=?2 AND actor_id=?3 AND kind=?5 AND event_key=?6) AND (SELECT COUNT(*) FROM pet_plot_notice_claims WHERE owner_id=?2 AND created_ms>?7-3600000)<12").bind(row.id,owner,actor,entry,kind,key,now,body).run();
 if(claim.meta?.changes)await plotTryOwnerNotice(env,row);
}
async function plotDrainOwnerNotices(env,send=fetch){
 if(!env.DB||!env.BOT_TOKEN)return;
 const db=env.DB;await plotNoticeSchema(db);const now=Date.now();
 await db.prepare("DELETE FROM pet_plot_notice_outbox WHERE id IN (SELECT id FROM pet_plot_notice_outbox WHERE created_ms<=? LIMIT 100)").bind(now-PLOT_NOTICE_TTL).run();
 if(await db.prepare("SELECT 1 FROM pet_plot_notice_pause WHERE id=1 AND until_ms>?").bind(now).first())return;
 const results=(await db.prepare("SELECT id,owner_id,actor_id,entry_id,created_ms,attempt,body FROM pet_plot_notice_outbox WHERE state='queued' AND due_ms<=? ORDER BY due_ms LIMIT 5").bind(now).all()).results||[];
 for(const row of results){
  try{if(await plotTryOwnerNotice(env,row,send)==='limited')break;}catch(_){/* Keep cron independent of care, never log note bodies. */}
 }
}
async function plotMaybeAwait(ctx,job){const p=Promise.resolve(job).catch(()=>{});if(ctx?.waitUntil)ctx.waitUntil(p);else await p;}
async function plotGuestNoteRoute(req,env,id,path,ctx){
 if(path!=='/api/plot/note'&&path!=='/api/plot/notes')return null;
 const db=env.DB;await plotNoticeSchema(db);
 if(path==='/api/plot/notes'&&req.method==='GET'){
  const rows=await db.prepare('SELECT n.id,n.kind,n.body AS text,n.created_ms AS created_at,p.name AS sender FROM pet_plot_guest_notes n LEFT JOIN pets p ON p.telegram_id=n.actor_id WHERE n.owner_id=? ORDER BY n.id DESC LIMIT 50').bind(id).all();
  return dinoSocialJson({notes:(rows.results||[]).map(({sender,...n})=>({...n,from:plotDisplayText(sender)||'Una mascota'}))});
 }
 if(path!=='/api/plot/note'||req.method!=='POST')return dinoSocialError('Método no permitido.',405);
 let body;try{const raw=await req.text();if(raw.length>1600)return dinoSocialError('Nota demasiado larga.',413);body=JSON.parse(raw);}catch(_){return dinoSocialError('Nota no válida.');}
 const target=await dinoTarget(db,body?.target),owner=target?.owner_id;
 const {entry_id:entry,request_id:key,kind}=body||{};
 if(!owner||owner===id||!dinoSocialCallId(entry)||!dinoSocialCallId(key)||(kind!=='note'&&!Object.hasOwn(PLOT_NOTE_PRESET,kind)))return dinoSocialError('Visita o nota no válida.');
 const text=kind==='note'?plotDisplayText(body.text):PLOT_NOTE_PRESET[kind];
 if(!text||Array.from(text).length>160||/(?:https?:|tg:|www\.|t\.me\/|telegram\.me\/|@[\p{L}\p{N}_]{3,})/iu.test(text))return dinoSocialError('Escribe hasta 160 caracteres, sin enlaces ni menciones.');
 const prior=await db.prepare('SELECT owner_id,entry_id,kind,body FROM pet_plot_guest_notes WHERE actor_id=? AND request_id=?').bind(id,key).first();
 if(prior)return prior.owner_id===owner&&prior.entry_id===entry&&prior.kind===kind&&prior.body===text?dinoSocialJson({ok:true}):dinoSocialError('Esta solicitud ya fue utilizada.',409);
 const now=Date.now();
 if(!await dinoPlotPassValid(db,id,owner,entry,now))return dinoSocialError('Solo puedes escribir durante una visita válida a esa Tierra.',403);
 const insert=await db.prepare('INSERT INTO pet_plot_guest_notes(actor_id,request_id,owner_id,entry_id,kind,body,created_ms) SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE '+dinoPlotAllowed+" AND EXISTS(SELECT 1 FROM pet_plot_arrivals WHERE actor_id=?1 AND owner_id=?3 AND entry_id=?4) AND EXISTS(SELECT 1 FROM pet_plot_spends WHERE actor_id=?1 AND target_id=?3 AND request_id=?4 AND kind='entry' AND created_ms>=?8) AND (SELECT COUNT(*) FROM pet_plot_guest_notes WHERE actor_id=?1 AND created_ms>?7-3600000)<3 AND (SELECT COUNT(*) FROM pet_plot_guest_notes WHERE actor_id=?1 AND created_ms>?7-86400000)<10 ON CONFLICT DO NOTHING").bind(id,key,owner,entry,kind,text,now,now-DINO_PLOT_PASS_AGE).run();
 if(!insert.meta?.changes){const dup=await db.prepare('SELECT owner_id,entry_id,kind,body FROM pet_plot_guest_notes WHERE actor_id=? AND request_id=?').bind(id,key).first();if(dup?.owner_id===owner&&dup.entry_id===entry&&dup.kind===kind&&dup.body===text)return dinoSocialJson({ok:true});return dinoSocialError('Solo puedes dejar una nota o gesto por visita. Espera un poco si ya has dejado varias.',409);}
 await plotMaybeAwait(ctx,plotSendOwnerNotice(env,id,owner,entry,kind,key,text));
 return dinoSocialJson({ok:true});
}
