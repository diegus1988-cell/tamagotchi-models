const dinoCareInit=new WeakMap();
function ensureDinoCareSettlement(db){
 if(!dinoCareInit.has(db)){const ready=(async()=>{
  await dinoSocialDb(db);await socialSchema(db);
  await db.prepare("CREATE TABLE IF NOT EXISTS pet_care_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,care_type TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',helper_id TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  await db.prepare("CREATE TRIGGER IF NOT EXISTS dino_care_award_v1 AFTER UPDATE OF status ON pet_care_requests WHEN OLD.status='open' AND NEW.status='helped' BEGIN UPDATE pets SET hunger=MIN(100,hunger+CASE NEW.care_type WHEN 'food' THEN 22 ELSE 0 END),thirst=MAX(0,thirst-CASE NEW.care_type WHEN 'water' THEN 28 ELSE 0 END),hygiene=MIN(100,hygiene+CASE NEW.care_type WHEN 'clean' THEN 25 ELSE 0 END),happiness=MIN(100,happiness+CASE NEW.care_type WHEN 'play' THEN 14 ELSE 3 END),energy=MAX(0,energy-CASE NEW.care_type WHEN 'play' THEN 4 ELSE 0 END) WHERE telegram_id=NEW.owner_id; INSERT INTO pet_wallets(owner_id,stars) VALUES(NEW.helper_id,1) ON CONFLICT(owner_id) DO UPDATE SET stars=stars+1,updated_at=CURRENT_TIMESTAMP; INSERT INTO pet_social_events(owner_id,actor_id,action,message) VALUES(NEW.owner_id,NEW.helper_id,'social_'||NEW.care_type,'Tu amistad ha cuidado de tu mascota.'); END").run();
 })().catch(error=>{dinoCareInit.delete(db);throw error;});dinoCareInit.set(db,ready);}
 return dinoCareInit.get(db);
}
let cachedDinoLaunch=null;
async function dinoBotLaunch(env){
 const now=Date.now();
 if(cachedDinoLaunch&&now-cachedDinoLaunch.at<3600000)return dinoSocialJson({url:cachedDinoLaunch.url});
 try{
  const result=await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/getMe',{signal:AbortSignal.timeout(6000)});
  const data=await result.json(),username=data?.result?.username;
  if(!result.ok||data.ok!==true||data.result.is_bot!==true||typeof username!=='string'||!/^[a-zA-Z0-9_]{5,32}$/.test(username))return dinoSocialError('El acceso de Telegram no está disponible ahora.',503);
  const url='https://t.me/'+username+'?start=dinomundo';cachedDinoLaunch={at:now,url};
  return dinoSocialJson({url});
 }catch(_){return dinoSocialError('El acceso de Telegram no está disponible ahora.',503);}
}
