const dinoFamilyInit=new WeakMap();
const FAMILY_DAY=86400000,FAMILY_DURATION=7*FAMILY_DAY;
const FAMILY_SCORE="(SELECT COUNT(*)*4 FROM pet_game_rewards WHERE id_a=?1 AND id_b=?2)";
const FAMILY_COUNT="(SELECT COUNT(*) FROM pet_family_babies WHERE id_a=?1 AND id_b=?2)";
const FAMILY_PARTNER="EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=?1 AND id_b=?2 AND status='accepted' AND love_status='accepted')";
function familyNonce(id){return typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);}
async function dinoFamilySchema(db){
 if(!dinoFamilyInit.has(db)){const p=db.batch([
 db.prepare("CREATE TABLE IF NOT EXISTS pet_family_requests(id_a TEXT NOT NULL,id_b TEXT NOT NULL,request_id TEXT NOT NULL,requester TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined','canceled','expired')),created_ms INTEGER NOT NULL,resolved_ms INTEGER,PRIMARY KEY(id_a,id_b,request_id),CHECK(id_a<id_b),CHECK(requester=id_a OR requester=id_b))"),
 db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS pet_family_one_pending ON pet_family_requests(id_a,id_b) WHERE state='pending'"),
 db.prepare("CREATE TABLE IF NOT EXISTS pet_family_babies(id_a TEXT NOT NULL,id_b TEXT NOT NULL,request_id TEXT NOT NULL,birth_ms INTEGER NOT NULL,PRIMARY KEY(id_a,id_b,request_id))"),
 db.prepare("CREATE TRIGGER IF NOT EXISTS pet_family_birth_v1 AFTER UPDATE OF state ON pet_family_requests WHEN OLD.state='pending' AND NEW.state='accepted' BEGIN INSERT INTO pet_family_babies(id_a,id_b,request_id,birth_ms) VALUES(NEW.id_a,NEW.id_b,NEW.request_id,NEW.resolved_ms); END")
 ]).catch(ex=>{dinoFamilyInit.delete(db);throw ex});dinoFamilyInit.set(db,p);}
 await dinoFamilyInit.get(db);
}
async function dinoFamily(db,me,target,verb,requestId,now=Date.now()){
 if(!me||!target||String(me)===String(target))return {status:400,error:'Pareja no válida.'};
 await dinoFamilySchema(db);
 const [a,b]=[String(me),String(target)].sort(),args=[a,b];
 const pair=await db.prepare('SELECT status,love_status FROM pet_friendship WHERE id_a=? AND id_b=?').bind(...args).first();
 const active=pair?.status==='accepted'&&pair?.love_status==='accepted';
 if(verb!=='get'&&!active)return {status:403,error:'Hace falta que la pareja esté aceptada por ambos.'};
 if(!['get','request','accept','decline','cancel'].includes(verb)||verb!=='get'&&!familyNonce(requestId))return {status:400,error:'Solicitud no válida.'};
 if(verb!=='get'){
 await db.prepare("UPDATE pet_family_requests SET state='expired',resolved_ms=? WHERE id_a=? AND id_b=? AND state='pending' AND created_ms<?").bind(now,a,b,now-FAMILY_DURATION).run();
 if(verb==='request'){
  const sql='INSERT INTO pet_family_requests(id_a,id_b,request_id,requester,created_ms) SELECT ?1,?2,?3,?4,?5 WHERE '+FAMILY_PARTNER+' AND '+FAMILY_SCORE+'>=12*('+FAMILY_COUNT+'+1) ON CONFLICT DO NOTHING';
  await db.prepare(sql).bind(a,b,requestId,String(me),now).run();
  const row=await db.prepare('SELECT requester,state FROM pet_family_requests WHERE id_a=? AND id_b=? AND request_id=?').bind(a,b,requestId).first();
  if(!row||row.requester!==String(me))return {status:409,error:'Aún falta cariño o ya hay una solicitud pendiente.'};
 }else{
  const state={accept:'accepted',decline:'declined',cancel:'canceled'}[verb];
  const sql="UPDATE pet_family_requests SET state=?6,resolved_ms=?5 WHERE id_a=?1 AND id_b=?2 AND request_id=?3 AND state='pending' AND "+(verb==='cancel'?'requester=?4':'requester<>?4')+' AND '+FAMILY_PARTNER+(verb==='accept'?' AND '+FAMILY_SCORE+'>=12*('+FAMILY_COUNT+'+1)':'');
  await db.prepare(sql).bind(a,b,requestId,String(me),now,state).run();
  const row=await db.prepare('SELECT requester,state FROM pet_family_requests WHERE id_a=? AND id_b=? AND request_id=?').bind(a,b,requestId).first();
  if(row?.state!==state||(verb==='cancel')!==(row.requester===String(me)))return {status:409,error:'Esta solicitud ya no se puede actualizar.'};
 }}
 const score=await db.prepare('SELECT '+FAMILY_SCORE+' AS affection').bind(...args).first();
 const kids=await db.prepare('SELECT request_id,birth_ms FROM pet_family_babies WHERE id_a=? AND id_b=? ORDER BY birth_ms,request_id').bind(...args).all();
 const babies=(kids.results||[]).map((child,i)=>{const days=Math.max(0,Math.floor((now-child.birth_ms)/FAMILY_DAY));return {id:child.request_id,name:'Dino '+(i+1),age_days:days,stage:days<3?'Bebé':days<12?'Joven':days<35?'Adulto':'Mayor'};});
 const pending=active?await db.prepare("SELECT request_id,requester,created_ms FROM pet_family_requests WHERE id_a=? AND id_b=? AND state='pending' AND created_ms>=?").bind(a,b,now-FAMILY_DURATION).first():null;
 return {status:200,family:{active,affection:score?.affection||0,next_threshold:12*(babies.length+1),babies,pending:pending?{request_id:pending.request_id,direction:pending.requester===String(me)?'outgoing':'incoming',expires_at:pending.created_ms+FAMILY_DURATION}:null}};
}
