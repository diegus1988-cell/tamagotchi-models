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
 db.prepare('CREATE INDEX IF NOT EXISTS pet_plot_notice_claims_hour ON pet_plot_notice_claims(owner_id,created_ms)')
 ]);})().catch(err=>{plotNoticeInit.delete(db);throw err;});plotNoticeInit.set(db,p);}return plotNoticeInit.get(db);
}
async function plotNoticesEnabled(db,id){await plotNoticeSchema(db);return (await db.prepare('SELECT enabled FROM pet_plot_notice_settings WHERE owner_id=?').bind(id).first())?.enabled===1;}
async function plotNoticesSet(db,id,on){if(typeof on!=='boolean')return;await plotNoticeSchema(db);await db.prepare('INSERT INTO pet_plot_notice_settings(owner_id,enabled) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled').bind(id,on?1:0).run();}
async function plotRecordArrival(db,actor,owner,entry,now=Date.now()){
 await plotNoticeSchema(db);
 if(!await dinoPlotPassValid(db,actor,owner,entry,now))return false;
 const row=await db.prepare('INSERT INTO pet_plot_arrivals(actor_id,entry_id,owner_id,created_ms) VALUES(?,?,?,?) ON CONFLICT(actor_id,entry_id) DO NOTHING').bind(actor,entry,owner,now).run();
 return !!row.meta?.changes;
}
function plotDisplayText(value){return typeof value==='string'?value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/gu,' ').trim():'';}
async function plotSendOwnerNotice(env,actor,owner,entry,kind,key,note=''){
 const db=env.DB,now=Date.now();
 if(!env.BOT_TOKEN||!Object.hasOwn(PLOT_ACTION_TEXT,kind)||!await plotNoticesEnabled(db,owner)||!await dinoPlotPassValid(db,actor,owner,entry,now))return;
 const pet=await db.prepare('SELECT name FROM pets WHERE telegram_id=? AND birth_at IS NOT NULL').bind(actor).first();
 if(!pet)return;
 const claim=await db.prepare('INSERT INTO pet_plot_notice_claims(owner_id,actor_id,kind,event_key,created_ms) SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM pet_plot_arrivals WHERE owner_id=?1 AND actor_id=?2 AND entry_id=?6) AND EXISTS(SELECT 1 FROM pet_plot_notice_settings WHERE owner_id=?1 AND enabled=1) AND (SELECT COUNT(*) FROM pet_plot_notice_claims WHERE owner_id=?1 AND created_ms>?5-3600000)<12 ON CONFLICT DO NOTHING').bind(owner,actor,kind,key,now,entry).run();
 if(!claim.meta?.changes||!await plotNoticesEnabled(db,owner)||!await dinoPlotPassValid(db,actor,owner,entry))return;
 const name=Array.from(plotDisplayText(pet.name).replace(/[^\p{L}\p{M}\p{N} _'-]/gu,'')).slice(0,24).join('')||'Una mascota';
 const text='🏡 '+name+' '+PLOT_ACTION_TEXT[kind]+'.'+(note?'\n\n'+note:'');
 try{await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:owner,text,link_preview_options:{is_disabled:true}}),signal:AbortSignal.timeout(4200)});}catch(_){}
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
