
/* UTC daily missions. Currency is minted only from distinct, authenticated live actions. */
const dinoDailyDbReady=new WeakMap(), DINO_DAILY_DAY_MS=86400000;
const DINO_DAILY_TASKS=Object.freeze([
 {kind:'apples',title:'Recoge 5 manzanas',target:5},
 {kind:'greet',title:'Saluda a 2 dinosaurios',target:2},
 {kind:'explore',title:'Descubre 3 regiones',target:3}
]);
const DINO_DAILY_APPLES=new Set(Array.from({length:100},(_,i)=>260+i*128+(i%3)*17).filter(x=>x<=3900||x>=4320));
const DINO_DAILY_NPCS=Object.freeze({pipo:[225,1150],luna:[2310,3590],tito:[4350,5190],nube:[5550,7510],roco:[8760,10460],brisa:[11980,13580],menta:[285,1060]});
function dinoDailyTask(now=Date.now()){const n=Math.floor(now/DINO_DAILY_DAY_MS);return {...DINO_DAILY_TASKS[(n%3+3)%3],day:new Date(n*DINO_DAILY_DAY_MS).toISOString().slice(0,10)};}
function dinoDailyZone(x){
 if(x>=3900&&x<=4320)return 'river';
 return x>11800?'grotto':x>8500?'canyon':x>4320?'forest':x>530&&x<1170?'lake':x>2500?'hills':'valley';
}
function dinoDailyEvidence(task,peer,packet,now=Date.now()){
 if(packet?.kind!==task.kind||peer?.countryWorld!==true||peer.homeInside!==false||peer.positionSet!==true||peer.state==='sleep'||!Number.isFinite(peer.x)||peer.x<0||peer.x>100||!Number.isFinite(peer.lastMove)||peer.lastMove>now+1000||now-peer.lastMove>6500)return null;
 const x=peer.x*140;
 if(task.kind==='explore')return 'zone:'+dinoDailyZone(x);
 if(task.kind==='apples'){
  const apple=packet.apple;
  return Number.isInteger(apple)&&DINO_DAILY_APPLES.has(apple)&&Math.abs(x-apple)<=90?'apple:'+apple:null;
 }
 if(task.kind==='greet'){
  const npc=packet.npc;
  if(typeof npc!=='string'||!Object.hasOwn(DINO_DAILY_NPCS,npc))return null;
  const [lo,hi]=DINO_DAILY_NPCS[npc];
  return x>=lo-125&&x<=hi+125?'npc:'+npc:null;
 }
 return null;
}
function dinoDailySchema(db){
 if(!dinoDailyDbReady.has(db)){
  const p=(async()=>{await dinoSocialDb(db);await db.batch([
   db.prepare("CREATE TABLE IF NOT EXISTS pet_daily_activity(owner_id TEXT NOT NULL,day TEXT NOT NULL,activity_key TEXT NOT NULL,kind TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(owner_id,day,activity_key))"),
   db.prepare("CREATE TABLE IF NOT EXISTS pet_daily_rewards(owner_id TEXT NOT NULL,day TEXT NOT NULL,kind TEXT NOT NULL,completion_key TEXT NOT NULL,credited_ms INTEGER NOT NULL,PRIMARY KEY(owner_id,day))"),
   db.prepare("CREATE TRIGGER IF NOT EXISTS dino_daily_wallet_v1 AFTER INSERT ON pet_daily_rewards BEGIN INSERT INTO pet_wallets(owner_id,diamonds) VALUES(NEW.owner_id,5) ON CONFLICT(owner_id) DO UPDATE SET diamonds=diamonds+5,updated_at=CURRENT_TIMESTAMP; END")
  ]);})().catch(err=>{dinoDailyDbReady.delete(db);throw err;});
  dinoDailyDbReady.set(db,p);
 }
 return dinoDailyDbReady.get(db);
}
async function dinoDailyRead(db,owner,task){
 await dinoDailySchema(db);
 const row=await db.prepare("SELECT (SELECT COUNT(*) FROM pet_daily_activity WHERE owner_id=?1 AND day=?2 AND kind=?3) AS progress,(SELECT completion_key FROM pet_daily_rewards WHERE owner_id=?1 AND day=?2) AS completion_key").bind(owner,task.day,task.kind).first();
 const wallet=await db.prepare("SELECT apples,diamonds,stars FROM pet_wallets WHERE owner_id=?").bind(owner).first();
 return {quest:{...task,progress:Math.min(task.target,row?.progress??0),claimed:!!row?.completion_key,diamonds:5},wallet:wallet||{apples:0,diamonds:0,stars:0}};
}
async function dinoDailyRecord(db,owner,peer,packet,now=Date.now()){
 const task=dinoDailyTask(now);
 const key=dinoDailyEvidence(task,peer,packet,now);
 if(!key)return {...await dinoDailyRead(db,owner,task),counted:false,newlyCredited:false};
 await dinoDailySchema(db);
 const params=[owner,task.day,key,task.kind,now];
 const [activity,reward]=await db.batch([
  db.prepare("INSERT INTO pet_daily_activity(owner_id,day,activity_key,kind,created_ms) SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM pets WHERE telegram_id=?1 AND birth_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM pet_daily_rewards WHERE owner_id=?1 AND day=?2) ON CONFLICT(owner_id,day,activity_key) DO NOTHING").bind(...params),
  db.prepare("INSERT INTO pet_daily_rewards(owner_id,day,completion_key,kind,credited_ms) SELECT ?1,?2,?3,?4,?5 WHERE (SELECT COUNT(*) FROM pet_daily_activity WHERE owner_id=?1 AND day=?2 AND kind=?4)>=?6 ON CONFLICT(owner_id,day) DO NOTHING").bind(...params,task.target)
 ]);
 return {...await dinoDailyRead(db,owner,task),counted:!!activity.meta?.changes,newlyCredited:!!reward.meta?.changes};
}
async function dinoDailyRoute(req,env,owner){
 if(req.method!=='GET')return dinoSocialError('Método no permitido.',405);
 return dinoSocialJson({ok:true,...await dinoDailyRead(env.DB,owner,dinoDailyTask())});
}
async function dinoDailySocket(room,ws,peer,packet,now=Date.now()){
 if(!peer?._id||dinoSocketPeer(room,peer.uid)?.ws!==ws)return;
 if(now-(peer.lastDailyAction||0)<180)return;
 peer.lastDailyAction=now;ws.serializeAttachment(peer);
 try{const state=await dinoDailyRecord(room.env.DB,peer._id,peer,packet,now);dinoGameSend(ws,{type:'pet_daily_state',...state});}
 catch(_){dinoGameSend(ws,{type:'pet_daily_unavailable'});}
}

/* The public Home button returns to this fixed landmark; never open a general warp. */
function dinoLiveMayAnchorHome(peer,data,x,now){
 return peer?.countryWorld===true&&data?.homeAnchor===true&&Math.abs(Number(x)-1600/140)<=.5&&now-(peer.lastHomeAnchor||0)>=1200;
}
