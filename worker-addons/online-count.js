/* Ephemeral account-level presence across all country worlds and private lands. */
const DINO_PRESENCE_LEASE_MS=55000,DINO_PRESENCE_HEARTBEAT_MS=15000;
const dinoPresenceSchemas=new WeakMap(),dinoPresenceSamples=new WeakMap();
function ensureDinoPresence(db){
 let pending=dinoPresenceSchemas.get(db);
 if(!pending){
  pending=db.batch([
   db.prepare('CREATE TABLE IF NOT EXISTS dino_online_presence (session_id TEXT PRIMARY KEY, pet_key TEXT NOT NULL, expires_ms INTEGER NOT NULL, changed_ms INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0)'),
   db.prepare('CREATE INDEX IF NOT EXISTS dino_online_expiry ON dino_online_presence(expires_ms, pet_key)')
  ]).catch(err=>{dinoPresenceSchemas.delete(db);throw err;});
  dinoPresenceSchemas.set(db,pending);
 }
 return pending;
}
async function dinoPresenceWrite(db,peer,closed=false,now=Date.now()){
 const key=peer?.friendId,session=peer?.presenceSession;
 if(!/^[a-f0-9]{20}$/i.test(key??'')||!session)return;
 await ensureDinoPresence(db);
 if(closed){
  await db.prepare('INSERT INTO dino_online_presence (session_id,pet_key,expires_ms,changed_ms,closed) VALUES (?,?,0,?,1) ON CONFLICT(session_id) DO UPDATE SET expires_ms=0,changed_ms=excluded.changed_ms,closed=1').bind(session,key,now).run();
 }else{
  await db.prepare('INSERT INTO dino_online_presence (session_id,pet_key,expires_ms,changed_ms,closed) VALUES (?,?,?,?,0) ON CONFLICT(session_id) DO UPDATE SET expires_ms=MAX(expires_ms,excluded.expires_ms),changed_ms=MAX(changed_ms,excluded.changed_ms) WHERE closed=0').bind(session,key,now+DINO_PRESENCE_LEASE_MS,now).run();
 }
 dinoPresenceSamples.delete(db);
}
function dinoPresenceKeep(room,ws,peer){
 if(!room.env.DB||!/^[a-f0-9]{20}$/i.test(peer?.friendId??''))return;
 const now=Date.now();if(peer.presenceSession&&now-(peer.presenceAt??0)<DINO_PRESENCE_HEARTBEAT_MS)return;
 peer.presenceSession??=crypto.randomUUID();peer.presenceAt=now;ws.serializeAttachment(peer);
 room.ctx.waitUntil(dinoPresenceWrite(room.env.DB,peer,false,now).catch(()=>{}));
}
function dinoPresenceLeave(room,peer){
 if(peer?.presenceSession&&room.env.DB)room.ctx.waitUntil(dinoPresenceWrite(room.env.DB,peer,true).catch(()=>{}));
}
async function dinoPresenceCount(db,now=Date.now()){
 const saved=dinoPresenceSamples.get(db);if(saved&&now<saved.next)return saved.value;
 await ensureDinoPresence(db);
 const row=await db.prepare('SELECT COUNT(DISTINCT pet_key) AS total FROM dino_online_presence WHERE expires_ms>?').bind(now).first();
 const value={count:Number(row?.total)||0,asOf:now};dinoPresenceSamples.set(db,{value,next:now+1500});
 return value;
}
async function dinoPresenceEndpoint(db,ctx){
 try{
  const result=await dinoPresenceCount(db);
  if(ctx?.waitUntil)ctx.waitUntil(dinoPresencePrune(db).catch(()=>{}));
  return Response.json(result,{headers:{'Cache-Control':'no-store'}});
 }catch(_){return Response.json({error:'Contador no disponible'},{status:503,headers:{'Cache-Control':'no-store'}});}
}
const dinoPresenceLastPrune=new WeakMap();
async function dinoPresencePrune(db){
 const now=Date.now();
 if(now-(dinoPresenceLastPrune.get(db)??0)<300000)return;
 dinoPresenceLastPrune.set(db,now);
 await db.prepare('DELETE FROM dino_online_presence WHERE expires_ms<=? AND changed_ms<?').bind(now,now-300000).run();
}
