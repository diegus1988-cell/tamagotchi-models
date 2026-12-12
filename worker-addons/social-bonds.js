const dinoSocialInit=new WeakMap();
function dinoSocialDb(db){
 if(!dinoSocialInit.has(db)){const p=db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS pet_social_identity(public_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL UNIQUE)"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_friendship(id_a TEXT NOT NULL,id_b TEXT NOT NULL,requested_by TEXT NOT NULL,status TEXT NOT NULL,love_by TEXT,love_status TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(id_a,id_b))"),
  db.prepare("CREATE INDEX IF NOT EXISTS pet_friendship_by_b ON pet_friendship(id_b,status)"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_tomatoes(owner_id TEXT PRIMARY KEY,amount INTEGER NOT NULL DEFAULT 0 CHECK(amount>=0))"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_tomato_transfers(request_id TEXT PRIMARY KEY,actor TEXT NOT NULL,target TEXT NOT NULL,created_ms INTEGER NOT NULL)"),
  db.prepare("CREATE TRIGGER IF NOT EXISTS dino_tomato_gift_v1 AFTER INSERT ON pet_tomato_transfers BEGIN UPDATE pet_tomatoes SET amount=amount-1 WHERE owner_id=NEW.actor AND amount>0; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'no tomatoes') END; INSERT INTO pet_tomatoes(owner_id,amount) VALUES(NEW.target,1) ON CONFLICT(owner_id) DO UPDATE SET amount=amount+1; END"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_game_rewards(match_id TEXT PRIMARY KEY,settle_id TEXT NOT NULL UNIQUE,id_a TEXT NOT NULL,id_b TEXT NOT NULL,day INTEGER NOT NULL,mode TEXT NOT NULL,UNIQUE(id_a,id_b,day,mode))"),
  db.prepare("CREATE INDEX IF NOT EXISTS pet_game_rewards_day ON pet_game_rewards(day)"),
  db.prepare("CREATE TABLE IF NOT EXISTS pet_wallets(owner_id TEXT PRIMARY KEY,apples INTEGER NOT NULL DEFAULT 0,diamonds INTEGER NOT NULL DEFAULT 0,stars INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")
 ]).catch(e=>{dinoSocialInit.delete(db);throw e;});dinoSocialInit.set(db,p);}
 return dinoSocialInit.get(db);
}
function dinoPair(a,b){return [String(a),String(b)].sort();}
function dinoSocialJson(body,status=200){return new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});}
const dinoSocialError=(error,status=400)=>dinoSocialJson({error},status);
const dinoSafePublicId=id=>typeof id==='string'&&/^[a-f0-9]{20}$/.test(id);
function dinoSocialCallId(id){return typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);}
async function dinoRecordPublicId(db,id,key){
 if(!dinoSafePublicId(key))throw Error('Missing public id');
 await dinoSocialDb(db);
 await db.prepare('INSERT OR IGNORE INTO pet_social_identity(public_id,owner_id) VALUES(?,?)').bind(key,String(id)).run();
 return key;
}
async function dinoTarget(db,key){
 if(!dinoSafePublicId(key))return null;
 return (await db.prepare("SELECT i.owner_id,p.name,p.sex FROM pet_social_identity i JOIN pets p ON p.telegram_id=i.owner_id WHERE i.public_id=? AND p.birth_at IS NOT NULL").bind(key).first())||null;
}
async function dinoAreFriends(db,a,b){
 await dinoSocialDb(db);const pair=dinoPair(a,b);
 return !!(await db.prepare("SELECT 1 AS ok FROM pet_friendship WHERE id_a=? AND id_b=? AND status='accepted'").bind(...pair).first());
}
function dinoRelationshipState(row,id){
 if(!row)return {friend:'none',love:'none'};
 return {friend:row.status==='accepted'?'friends':row.requested_by===id?'outgoing':'incoming',
  love:row.status!=='accepted'||!row.love_status?'none':row.love_status==='accepted'?'couple':row.love_by===id?'outgoing':'incoming'};
}
const dinoCareText={food:'te ha dado de comer',water:'te ha traído agua',wash:'te ha bañado',clean:'ha limpiado tu casa',comfort:'te ha cuidado'};
async function dinoSocialRoute(req,env,id,path){
 if(path==='/api/social/family'&&(req.method==='GET'||req.method==='POST')){
  const db=env.DB;await dinoSocialDb(db);
  let input;
  try{input=req.method==='GET'?{target:new URL(req.url).searchParams.get('target'),action:'get'}:await req.json();}catch(_){return dinoSocialError('Solicitud no válida.');}
  const target=await dinoTarget(db,input?.target);
  if(!target||target.owner_id===id)return dinoSocialError('Pareja no válida.',404);
  const out=await dinoFamily(db,id,target.owner_id,input.action,input.request_id);
  return out.status===200?dinoSocialJson(out.family):dinoSocialError(out.error,out.status);
 }
 if(!['/api/social/bonds','/api/social/care-friend','/api/social/tomato-gift','/api/social/effects'].includes(path))return null;
 const db=env.DB;await dinoSocialDb(db);await socialSchema(db);
 if(req.method==='GET'&&path==='/api/social/bonds'){
  const rows=await db.prepare("SELECT f.*,i.public_id,p.name,p.sex FROM pet_friendship f JOIN pet_social_identity i ON i.owner_id=CASE WHEN f.id_a=?1 THEN f.id_b ELSE f.id_a END JOIN pets p ON p.telegram_id=i.owner_id WHERE (f.id_a=?1 OR f.id_b=?1) AND p.birth_at IS NOT NULL ORDER BY f.updated_at DESC LIMIT 100").bind(id).all();
  const tomatoes=await db.prepare('SELECT amount FROM pet_tomatoes WHERE owner_id=?').bind(id).first();
  return dinoSocialJson({bonds:(rows.results||[]).map(r=>({target:r.public_id,name:r.name,sex:r.sex,...dinoRelationshipState(r,id)})),tomatoes:tomatoes?.amount||0});
 }
 if(req.method==='GET'&&path==='/api/social/effects'){
  const rows=await db.prepare("SELECT e.id,e.action,p.name FROM pet_social_events e LEFT JOIN pets p ON p.telegram_id=e.actor_id WHERE e.owner_id=? AND e.created_at>=datetime('now','-7 days') AND e.action IN ('social_food','social_water','social_play','social_wash','social_clean','social_comfort','social_tomato_gift','social_mess','social_scare','social_tomato') ORDER BY e.id DESC LIMIT 50").bind(id).all();
  return dinoSocialJson({effects:(rows.results||[]).reverse()});
 }
 if(req.method!=='POST')return dinoSocialError('Método no permitido.',405);
 let body;try{body=await req.json();}catch(_){return dinoSocialError('Solicitud no válida.');}
 const target=await dinoTarget(db,body?.target),other=target?.owner_id;
 if(!other||other===id)return dinoSocialError('No se encontró esa mascota.',404);
 const actor=await db.prepare("SELECT name FROM pets WHERE telegram_id=? AND birth_at IS NOT NULL").bind(id).first();
 if(!actor)return dinoSocialError('Primero crea tu mascota.',403);
 const pair=dinoPair(id,other),now=Date.now();
 if(path==='/api/social/bonds'){
  const kind=body?.kind;
  const get=()=>db.prepare('SELECT * FROM pet_friendship WHERE id_a=? AND id_b=?').bind(...pair).first();
  const before=await get();
  if(kind==='friend_request'){
   const settings=await db.prepare('SELECT allow_invites FROM pet_social_settings WHERE owner_id=?').bind(other).first();
   if(settings?.allow_invites===0)return dinoSocialError('Esta mascota no acepta solicitudes.',403);
   await db.prepare("INSERT INTO pet_friendship(id_a,id_b,requested_by,status,updated_at) SELECT ?,?,?,'pending',? WHERE (SELECT COUNT(*) FROM pet_friendship WHERE requested_by=? AND status='pending')<15 ON CONFLICT(id_a,id_b) DO NOTHING").bind(...pair,id,now,id).run();
   if(!before&&!await get())return dinoSocialError('Tienes demasiadas solicitudes pendientes.',409);
  }else if(kind==='friend_accept'){
   const result=await db.prepare("UPDATE pet_friendship SET status='accepted',updated_at=? WHERE id_a=? AND id_b=? AND status='pending' AND requested_by<>?").bind(now,...pair,id).run();
   if(!result.meta?.changes&&before?.status!=='accepted')return dinoSocialError('Solo la otra mascota puede aceptar.',409);
  }else if(kind==='friend_remove'){
   await dinoFamilySchema(db);
   await db.batch([db.prepare("UPDATE pet_family_requests SET state='canceled',resolved_ms=? WHERE id_a=? AND id_b=? AND state='pending'").bind(now,...pair),db.prepare('DELETE FROM pet_friendship WHERE id_a=? AND id_b=?').bind(...pair)]);
  }else if(kind==='love_request'){
   if(before?.status!=='accepted')return dinoSocialError('Primero tenéis que ser amigos.',403);
   const settings=await db.prepare('SELECT allow_match FROM pet_social_settings WHERE owner_id=?').bind(other).first();
   if(settings?.allow_match===0)return dinoSocialError('Esta mascota no acepta propuestas de pareja.',403);
   await db.prepare("UPDATE pet_friendship SET love_by=?,love_status='pending',updated_at=? WHERE id_a=? AND id_b=? AND status='accepted' AND love_status IS NULL").bind(id,now,...pair).run();
  }else if(kind==='love_accept'){
   const result=await db.prepare("UPDATE pet_friendship SET love_status='accepted',updated_at=? WHERE id_a=? AND id_b=? AND status='accepted' AND love_status='pending' AND love_by<>?").bind(now,...pair,id).run();
   if(!result.meta?.changes&&before?.love_status!=='accepted')return dinoSocialError('La otra mascota debe aceptar la propuesta.',409);
  }else if(kind==='love_remove'){
   await dinoFamilySchema(db);
   await db.batch([db.prepare("UPDATE pet_family_requests SET state='canceled',resolved_ms=? WHERE id_a=? AND id_b=? AND state='pending'").bind(now,...pair),db.prepare("UPDATE pet_friendship SET love_by=NULL,love_status=NULL,updated_at=? WHERE id_a=? AND id_b=?").bind(now,...pair)]);
  }else return dinoSocialError('Acción no válida.');
  return dinoSocialJson(dinoRelationshipState(await get(),id));
 }
 if(!await dinoAreFriends(db,id,other))return dinoSocialError('Esta acción está reservada a amigos.',403);
 const access=await db.prepare('SELECT allow_visits FROM pet_social_settings WHERE owner_id=?').bind(other).first();
 if(access?.allow_visits===0)return dinoSocialError('Esta mascota ha cerrado las interacciones.',403);
 const request=body?.request;
 if(!dinoSocialCallId(request))return dinoSocialError('Solicitud no válida.');
 if(path==='/api/social/tomato-gift'){
  const insert=db.prepare("INSERT INTO pet_tomato_transfers(request_id,actor,target,created_ms) SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM pet_tomatoes WHERE owner_id=?2 AND amount>0) AND EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=MIN(?2,?3) AND id_b=MAX(?2,?3) AND status='accepted') ON CONFLICT(request_id) DO NOTHING").bind(request,id,other,now);
  const event=db.prepare("INSERT INTO pet_social_events(owner_id,actor_id,action,message) SELECT ?,?,'social_tomato_gift',? WHERE changes()=1").bind(other,id,actor.name+' te ha regalado un tomate.');
  await db.batch([insert,event]);
  const sent=await db.prepare('SELECT 1 AS ok FROM pet_tomato_transfers WHERE request_id=? AND actor=? AND target=?').bind(request,id,other).first();
  if(!sent?.ok)return dinoSocialError('Necesitas un tomate. Puedes ganarlo jugando en la plaza.',409);
  return dinoSocialJson({ok:true,message:'🍅 Tomate regalado.'});
 }
 const care=body?.kind;if(!Object.hasOwn(dinoCareText,care))return dinoSocialError('Ese cuidado no existe.');
 const event=await db.prepare("INSERT INTO pet_social_events(owner_id,actor_id,action,message) SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=MIN(?1,?2) AND id_b=MAX(?1,?2) AND status='accepted') AND NOT EXISTS(SELECT 1 FROM pet_social_events WHERE owner_id=?1 AND actor_id=?2 AND action=?3 AND created_at>=datetime('now','-10 minutes'))").bind(other,id,'social_'+care,actor.name+' '+dinoCareText[care]+'.').run();
 if(!event.meta?.changes)return dinoSocialError('Ya le has dado ese cuidado hace poco.',409);
 return dinoSocialJson({ok:true,message:'💚 Ayuda enviada.'});
}
async function dinoAwardGame(db,game,players,now=Date.now()){
 await dinoSocialDb(db);
 const [a,b]=dinoPair(...players);if(!a||!b||a===b)return false;
 const day=Math.floor(now/86400000),settle=crypto.randomUUID();
 const checks="(SELECT COUNT(*) FROM pet_game_rewards WHERE day=?5 AND (id_a=?3 OR id_b=?3))<5 AND (SELECT COUNT(*) FROM pet_game_rewards WHERE day=?5 AND (id_a=?4 OR id_b=?4))<5";
 const insert=db.prepare("INSERT INTO pet_game_rewards(match_id,settle_id,id_a,id_b,day,mode) SELECT ?1,?2,?3,?4,?5,?6 WHERE "+checks+" ON CONFLICT DO NOTHING").bind(game.id,settle,a,b,day,game.mode);
 const award=(table,col,id)=>db.prepare("INSERT INTO "+table+"(owner_id,"+col+") SELECT ?1,1 FROM pet_game_rewards WHERE settle_id=?2 ON CONFLICT(owner_id) DO UPDATE SET "+col+"="+col+"+1").bind(id,settle);
 const result=await db.batch([insert,award('pet_wallets','stars',a),award('pet_wallets','stars',b),award('pet_tomatoes','amount',a),award('pet_tomatoes','amount',b)]);
 return !!result[0].meta?.changes;
}
