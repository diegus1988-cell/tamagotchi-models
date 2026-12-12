/* Live visits reuse the host's public valley; they never manufacture a second scene. **/
const dinoMeetSessionSchema=new WeakMap();
function ensureDinoMeetSessions(db){
 let pending=dinoMeetSessionSchema.get(db);
 if(!pending){
  pending=db.prepare("CREATE TABLE IF NOT EXISTS dino_meet_sessions(session_id TEXT PRIMARY KEY, room_name TEXT NOT NULL, created_ms INTEGER NOT NULL)").run().catch(e=>{dinoMeetSessionSchema.delete(db);throw e;});
  dinoMeetSessionSchema.set(db,pending);
 }
 return pending;
}
async function dinoRecordMeetSession(db,peer){
 if(!peer?.presenceSession||!dinomundoIsCountryRoom(peer.worldName))return;
 await ensureDinoMeetSessions(db);
 await db.prepare("INSERT OR REPLACE INTO dino_meet_sessions(session_id,room_name,created_ms) VALUES(?,?,?)").bind(peer.presenceSession,peer.worldName,Date.now()).run();
}
function dinoRendezvousInRoom(room,friend,now=Date.now()){
 if(!/^[a-f0-9]{20}$/i.test(friend??''))return null;
 const matches=[];
 for(const ws of room.ctx.getWebSockets()){
  try{const p=ws.deserializeAttachment();if(p?.friendId===friend&&p.countryWorld&&ws.readyState===1)matches.push(p);}catch(_){}
 }
 matches.sort((a,b)=>(b.joined??0)-(a.joined??0));
 const p=matches[0];
 if(!p||p.positionSet!==true||!Number.isFinite(p.lastMove)||now-p.lastMove>12000)return null;
 if(p.homeInside!==false)return {inside:true,name:p.name};
 if(!Number.isFinite(p.x)||p.x<0||p.x>100)return null;
 return {inside:false,x:p.x,uid:p.uid,name:p.name};
}
async function dinoLiveMeetSpot(e,friend,roomHint=null){
 if(!/^[a-f0-9]{20}$/i.test(friend??''))return null;
 await ensureDinoPresence(e.DB);await ensureDinoMeetSessions(e.DB);
 const {results}=await e.DB.prepare("SELECT m.room_name FROM dino_online_presence a JOIN dino_meet_sessions m USING(session_id) WHERE a.pet_key=? AND a.expires_ms>? ORDER BY m.created_ms DESC LIMIT 3").bind(friend,Date.now()).all();
 const rooms=new Set([...(results??[]).map(r=>r.room_name),roomHint].filter(dinomundoIsCountryRoom));
 for(const room of rooms){
  const u=new URL('https://pet-live/rendezvous');u.searchParams.set('friend',friend);
  const response=await e.PET_LIVE.getByName(room).fetch(u.toString());
  if(!response.ok)continue;
  const {spot}=await response.json();
  if(spot)return {...spot,room};
 }
 return null;
}
async function dinoLiveVisitRequest(e,actor,friend){
 const target=await dinoTarget(e.DB,friend);
 if(!target||String(target.owner_id)===String(actor))return {status:404,error:'No encontré a esa mascota.'};
 const owner=String(target.owner_id);
 if(!await dinoPlotCanVisit(e.DB,actor,owner))return {status:403,error:'Esa mascota no permite esta visita.'};
 const spot=await dinoLiveMeetSpot(e,friend);
 if(!spot)return {status:409,error:'No está en el valle ahora. Invítala a tu mundo cuando esté conectada.'};
 if(spot.inside)return {status:409,error:'Está dentro de su refugio. Espera a que salga al camino; no se ha gastado ningún diamante.'};
 return {status:200,owner:{name:target.name},ownerId:owner,spot};
}
async function dinoMeetInviteHost(db,actor,invite,now=Date.now()){
 if(!/^[a-f0-9-]{36}$/i.test(invite??''))return null;
 await dinoPlotSchema(db);
 return await db.prepare("SELECT i.public_id,p.name FROM dino_player_meet m JOIN pet_social_identity i ON i.owner_id=m.actor JOIN pets p ON p.telegram_id=m.actor WHERE m.id=? AND m.target=? AND m.kind='world' AND m.status='accepted' AND m.expires_ms>?").bind(invite,actor,now).first();
}
