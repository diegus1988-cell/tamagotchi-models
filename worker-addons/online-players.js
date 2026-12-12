/* Player-visible roster: only in-game names, never account IDs or room location. */
const DINO_MEET_SCHEMA="CREATE TABLE IF NOT EXISTS dino_player_meet (id TEXT PRIMARY KEY, actor TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, room TEXT, status TEXT NOT NULL, created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL)";
const DINO_MEET_TARGET_INDEX="CREATE INDEX IF NOT EXISTS dino_player_meet_target ON dino_player_meet(target,expires_ms)";
const DINO_MEET_ACTOR_INDEX="CREATE INDEX IF NOT EXISTS dino_player_meet_actor ON dino_player_meet(actor,created_ms)";
async function dinoOnlinePlayers(db,actor,offset=0,now=Date.now()){
 await ensureDinoPresence(db);await dinoPlotSchema(db);
 const start=Math.min(100000,Math.max(0,Number.parseInt(offset,10)||0)),size=16;
 const {results}=await db.prepare("SELECT i.public_id,p.telegram_id,p.name,p.sex,p.species,p.stage,COALESCE(s.allow_invites,1) invites,COALESCE(s.allow_visits,1) visits,COALESCE(v.scope,'all') scope FROM pets p JOIN pet_social_identity i ON i.owner_id=p.telegram_id LEFT JOIN pet_social_settings s ON s.owner_id=p.telegram_id LEFT JOIN pet_plot_visit_scope v ON v.owner_id=p.telegram_id WHERE p.telegram_id<>? AND p.birth_at IS NOT NULL AND EXISTS (SELECT 1 FROM dino_online_presence a WHERE a.pet_key=i.public_id AND a.expires_ms>?) ORDER BY p.name COLLATE NOCASE,i.public_id LIMIT ? OFFSET ?").bind(actor,now,size+1,start).all();
 const rows=results??[];
 const pets=await Promise.all(rows.slice(0,size).map(async p=>{
  const allowed=p.visits===1&&(p.scope==='all'||p.scope==='friends'&&await dinoPlotCanVisit(db,actor,p.telegram_id));
  return {id:p.public_id,name:p.name,sex:p.sex,species:p.species,stage:p.stage,canInvite:p.invites===1,
   visit:allowed?'visit':p.visits===1&&p.scope==='friends'&&p.invites===1?'request':'closed'};
 }));
 return {pets,next:rows.length>size?start+size:null};
}
async function dinoMeetInbox(db,actor,now=Date.now()){
 await dinoPlotSchema(db);
 const {results}=await db.prepare("SELECT m.id,m.kind,m.status,m.expires_ms,m.room,p.name,p.sex,i.public_id FROM dino_player_meet m JOIN pets p ON p.telegram_id=CASE WHEN m.target=?1 THEN m.actor ELSE m.target END JOIN pet_social_identity i ON i.owner_id=p.telegram_id WHERE m.expires_ms>?2 AND ((m.target=?1 AND m.status='pending') OR (m.actor=?1 AND m.kind='visit' AND m.status='accepted')) ORDER BY m.created_ms DESC LIMIT 12").bind(actor,now).all();
 return (results??[]).map(x=>({id:x.id,kind:x.kind,accepted:x.status==='accepted',pet:{id:x.public_id,name:x.name,sex:x.sex},country:x.kind==='world'?dinomundoRoomCountry(x.room):null}));
}
const dinoMeetMaintenance=new WeakMap();
async function dinoMeetAction(r,e,actor,now=Date.now()){
 const db=e.DB;await dinoPlotSchema(db);
 if(now-(dinoMeetMaintenance.get(db)??0)>3600000){
  dinoMeetMaintenance.set(db,now);
  await db.prepare('DELETE FROM dino_player_meet WHERE expires_ms<?').bind(now-86400000).run();
 }
 const b=await r.json().catch(()=>({})),act=b?.action;
 if(act==='send'){
  if(!['world','visit'].includes(b.kind))return Response.json({error:'Solicitud no válida.'},{status:400});
  const dst=await dinoTarget(db,b.target);
  if(!dst?.owner_id||String(dst.owner_id)===String(actor))return Response.json({error:'Mascota no disponible.'},{status:404});
  const target=String(dst.owner_id),kind=b.kind;
  const settings=await db.prepare('SELECT allow_invites,allow_visits FROM pet_social_settings WHERE owner_id=?').bind(target).first();
  if(settings?.allow_invites===0)return Response.json({error:'Esta mascota no acepta invitaciones ni solicitudes.'},{status:403});
  if(kind==='visit'&&(settings?.allow_visits===0||(await dinoPlotVisitScope(db,target))==='none'))return Response.json({error:'Esa Tierra no acepta visitas.'},{status:403});
  await ensureDinoPresence(db);
  const online=await db.prepare('SELECT 1 AS yes FROM dino_online_presence WHERE pet_key=? AND expires_ms>? LIMIT 1').bind(b.target,now).first();
  if(!online?.yes)return Response.json({error:'Esa mascota ya no está conectada.'},{status:409});
  const invite=crypto.randomUUID(),room=kind==='world'?dinomundoCountryRoom(r):null;
  const write=await db.prepare("INSERT INTO dino_player_meet(id,actor,target,kind,room,status,created_ms,expires_ms) SELECT ?1,?2,?3,?4,?5,'pending',?6,?7 WHERE NOT EXISTS(SELECT 1 FROM dino_player_meet WHERE actor=?2 AND target=?3 AND kind=?4 AND expires_ms>?6 AND status IN ('pending','accepted')) AND (SELECT COUNT(*) FROM dino_player_meet WHERE actor=?2 AND created_ms>?8)<8").bind(invite,actor,target,kind,room,now,now+180000,now-60000).run();
  if(!write.meta?.changes)return Response.json({error:'Ya hay una solicitud para esa mascota o has enviado varias seguidas.'},{status:429});
  return Response.json({ok:true});
 }
 if(!['accept','decline'].includes(act)||!/^[a-f0-9-]{36}$/i.test(b?.id??''))return Response.json({error:'Solicitud no válida.'},{status:400});
 const row=await db.prepare("SELECT kind,actor FROM dino_player_meet WHERE id=? AND target=? AND expires_ms>? AND status='pending'").bind(b.id,actor,now).first();
 if(!row)return Response.json({error:'La invitación ya no está disponible.'},{status:404});
 if(act==='accept'&&row.kind==='visit'&&(await dinoPlotVisitScope(db,actor))==='none')return Response.json({error:'Has cerrado las visitas. Cambia tus permisos si quieres aceptar.'},{status:403});
 const accepted=act==='accept',expires=accepted?now+1800000:now;
 const write=await db.prepare("UPDATE dino_player_meet SET status=?,expires_ms=? WHERE id=? AND target=? AND status='pending' AND expires_ms>?").bind(accepted?'accepted':'declined',expires,b.id,actor,now).run();
 if(!write.meta?.changes)return Response.json({error:'La invitación caducó.'},{status:409});
 return Response.json({ok:true,join:accepted&&row.kind==='world'?b.id:null});
}
async function dinoMeetingRoom(db,actor,invite,now=Date.now()){
 if(!/^[a-f0-9-]{36}$/i.test(invite??''))return null;
 await dinoPlotSchema(db);
 const row=await db.prepare("SELECT room FROM dino_player_meet WHERE id=? AND target=? AND kind='world' AND status='accepted' AND expires_ms>?").bind(invite,actor,now).first();
 return dinomundoIsCountryRoom(row?.room)?row.room:null;
}
