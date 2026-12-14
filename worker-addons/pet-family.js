const dinoFamilyInit=new WeakMap();
const FAMILY_DAY=86400000,FAMILY_DURATION=7*FAMILY_DAY;
const FAMILY_SCORE="(SELECT COUNT(*)*4 FROM pet_game_rewards WHERE id_a=?1 AND id_b=?2)";
const FAMILY_ADULTS="(SELECT COUNT(*) FROM pets WHERE telegram_id IN (?1,?2) AND unixepoch(birth_at)*1000<=?5-864000000 AND unixepoch(birth_at)>0)=2";
const FAMILY_NO_EGG="NOT EXISTS(SELECT 1 FROM pet_family_nests WHERE id_a=?1 AND id_b=?2 AND hatch_ms>?5)";
const FAMILY_COUNT="(SELECT COUNT(*) FROM pet_family_babies WHERE id_a=?1 AND id_b=?2)";
const FAMILY_PARTNER="EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=?1 AND id_b=?2 AND status='accepted' AND love_status='accepted')";
function familyNonce(id){return typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);}
async function dinoFamilySchema(db){
 if(!dinoFamilyInit.has(db)){const p=db.batch([
 db.prepare("CREATE TABLE IF NOT EXISTS pet_family_requests(id_a TEXT NOT NULL,id_b TEXT NOT NULL,request_id TEXT NOT NULL,requester TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined','canceled','expired')),created_ms INTEGER NOT NULL,resolved_ms INTEGER,PRIMARY KEY(id_a,id_b,request_id),CHECK(id_a<id_b),CHECK(requester=id_a OR requester=id_b))"),
 db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS pet_family_one_pending ON pet_family_requests(id_a,id_b) WHERE state='pending'"),
 db.prepare("CREATE TABLE IF NOT EXISTS pet_family_babies(id_a TEXT NOT NULL,id_b TEXT NOT NULL,request_id TEXT NOT NULL,birth_ms INTEGER NOT NULL,PRIMARY KEY(id_a,id_b,request_id))"),
 db.prepare("CREATE TABLE IF NOT EXISTS pet_family_nests(id_a TEXT NOT NULL,id_b TEXT NOT NULL,request_id TEXT NOT NULL,hatch_ms INTEGER NOT NULL,skin_a TEXT,skin_b TEXT,PRIMARY KEY(id_a,id_b,request_id))"),
 db.prepare("CREATE TRIGGER IF NOT EXISTS pet_family_nest_v1 AFTER UPDATE OF state ON pet_family_requests WHEN OLD.state='pending' AND NEW.state='accepted' BEGIN INSERT INTO pet_family_nests(id_a,id_b,request_id,hatch_ms,skin_a,skin_b) VALUES(NEW.id_a,NEW.id_b,NEW.request_id,NEW.resolved_ms+86400000,(SELECT color FROM pets WHERE telegram_id=NEW.id_a),(SELECT color FROM pets WHERE telegram_id=NEW.id_b)); END"),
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
 const born=await db.prepare("SELECT telegram_id, birth_at FROM pets WHERE telegram_id IN (?,?)").bind(a,b).all();
 const bothAdult=(born.results||[]).length===2&&(born.results||[]).every(p=>['Adulto','Anciano'].includes(dinoPeerStage(p.birth_at,now)));
 if(verb!=='get'&&!active)return {status:403,error:'Hace falta que la pareja esté aceptada por ambos.'};
 if(!['get','request','accept','decline','cancel'].includes(verb)||verb!=='get'&&!familyNonce(requestId))return {status:400,error:'Solicitud no válida.'};
 if(['request','accept'].includes(verb)&&!bothAdult)return {status:409,error:'Los dos Dinos tienen que ser adultos.'};
 if(verb!=='get'){
 await db.prepare("UPDATE pet_family_requests SET state='expired',resolved_ms=? WHERE id_a=? AND id_b=? AND state='pending' AND created_ms<?").bind(now,a,b,now-FAMILY_DURATION).run();
 if(verb==='request'){
  const sql='INSERT INTO pet_family_requests(id_a,id_b,request_id,requester,created_ms) SELECT ?1,?2,?3,?4,?5 WHERE '+FAMILY_PARTNER+' AND '+FAMILY_ADULTS+' AND '+FAMILY_NO_EGG+' AND '+FAMILY_SCORE+'>=12*('+FAMILY_COUNT+'+1) ON CONFLICT DO NOTHING';
  await db.prepare(sql).bind(a,b,requestId,String(me),now).run();
  const row=await db.prepare('SELECT requester,state FROM pet_family_requests WHERE id_a=? AND id_b=? AND request_id=?').bind(a,b,requestId).first();
  if(!row||row.requester!==String(me))return {status:409,error:'Falta cariño o ya tenéis una propuesta o un huevo pendiente.'};
 }else{
  const state={accept:'accepted',decline:'declined',cancel:'canceled'}[verb];
  const sql="UPDATE pet_family_requests SET state=?6,resolved_ms=?5 WHERE id_a=?1 AND id_b=?2 AND request_id=?3 AND state='pending' AND "+(verb==='cancel'?'requester=?4':'requester<>?4')+' AND '+FAMILY_PARTNER+(verb==='accept'?' AND '+FAMILY_ADULTS+' AND '+FAMILY_NO_EGG+' AND '+FAMILY_SCORE+'>=12*('+FAMILY_COUNT+'+1)':'');
  await db.prepare(sql).bind(a,b,requestId,String(me),now,state).run();
  const row=await db.prepare('SELECT requester,state FROM pet_family_requests WHERE id_a=? AND id_b=? AND request_id=?').bind(a,b,requestId).first();
  if(row?.state!==state||(verb==='cancel')!==(row.requester===String(me)))return {status:409,error:'Esta solicitud ya no se puede actualizar.'};
 }}
 const score=await db.prepare('SELECT '+FAMILY_SCORE+' AS affection').bind(...args).first();
 const kids=await db.prepare('SELECT b.request_id,b.birth_ms,n.hatch_ms,n.skin_a,n.skin_b FROM pet_family_babies b LEFT JOIN pet_family_nests n USING(id_a,id_b,request_id) WHERE b.id_a=? AND b.id_b=? ORDER BY b.birth_ms,b.request_id').bind(...args).all();
 const babies=(kids.results||[]).map((child,i)=>dinoFamilyBaby(child,i,now));
 const pending=active?await db.prepare("SELECT request_id,requester,created_ms FROM pet_family_requests WHERE id_a=? AND id_b=? AND state='pending' AND created_ms>=?").bind(a,b,now-FAMILY_DURATION).first():null;
 return {status:200,family:{active,both_adult:bothAdult,incubating:babies.some(b=>b.stage==='Huevo'),affection:score?.affection||0,next_threshold:12*(babies.length+1),babies,pending:pending?{request_id:pending.request_id,direction:pending.requester===String(me)?'outgoing':'incoming',expires_at:pending.created_ms+FAMILY_DURATION}:null}};
}

function dinoFamilySkin(v){return typeof v==='string'&&/^#[a-f0-9]{6}$/i.test(v)?v.toLowerCase():'#69bd70';}
function dinoFamilyBaby(child,i,now){
 const hatch=child.hatch_ms||child.birth_ms,days=Math.max(0,Math.floor((now-hatch)/FAMILY_DAY));
 const a=dinoFamilySkin(child.skin_a),b=dinoFamilySkin(child.skin_b),n=parseInt(child.request_id.slice(-2),16)%3;
 const mix='#'+[1,3,5].map(k=>Math.round((parseInt(a.slice(k,k+2),16)+parseInt(b.slice(k,k+2),16))/2).toString(16).padStart(2,'0')).join('');
 return {id:child.request_id,name:'Dino '+(i+1),age_days:days,stage:now<hatch?'Huevo':days<3?'Bebé':days<10?'Joven':days<35?'Adulto':'Anciano',hatch_at:hatch,color:n===0?a:n===1?b:mix,markings:n===0?b:a};
}
async function dinoFamilyHome(db,owner,now){
 await dinoFamilySchema(db);
 const pending=await db.prepare(`SELECT i.public_id target,p.name,p.sex,r.request_id FROM pet_family_requests r JOIN pet_friendship f USING(id_a,id_b) JOIN pet_social_identity i ON i.owner_id=r.requester JOIN pets p ON p.telegram_id=r.requester WHERE (r.id_a=?1 OR r.id_b=?1) AND r.requester<>?1 AND r.state='pending' AND r.created_ms>=?2 AND f.status='accepted' AND f.love_status='accepted' AND p.birth_at IS NOT NULL ORDER BY r.created_ms DESC LIMIT 20`).bind(owner,now-FAMILY_DURATION).all();
 const nests=await db.prepare(`SELECT b.request_id,b.birth_ms,n.hatch_ms,n.skin_a,n.skin_b,(SELECT COUNT(*) FROM pet_family_babies p WHERE p.id_a=b.id_a AND p.id_b=b.id_b AND (p.birth_ms<b.birth_ms OR (p.birth_ms=b.birth_ms AND p.request_id<=b.request_id))) AS number FROM pet_family_babies b JOIN pet_family_nests n USING(id_a,id_b,request_id) WHERE b.id_a=?1 OR b.id_b=?1 ORDER BY b.birth_ms DESC,b.request_id DESC LIMIT 12`).bind(owner).all();
 return {requests:pending.results||[],babies:(nests.results||[]).map(row=>dinoFamilyBaby(row,row.number-1,now))};
}
