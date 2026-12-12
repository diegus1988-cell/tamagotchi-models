const dinoMealInit=new WeakMap();
function dinoMealSchema(db){
 if(!dinoMealInit.has(db)){const p=(async()=>{
  await dinoSocialDb(db);
  await db.batch([
   db.prepare("CREATE TABLE IF NOT EXISTS pet_play_meals(owner_id TEXT NOT NULL,request_id TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(owner_id,request_id))"),
   db.prepare("CREATE TRIGGER IF NOT EXISTS game_meal_apply_v1 AFTER INSERT ON pet_play_meals BEGIN UPDATE pet_wallets SET apples=apples-1,updated_at=CURRENT_TIMESTAMP WHERE owner_id=NEW.owner_id AND apples>=1; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'no apples') END; END")
  ]);
 })().catch(err=>{dinoMealInit.delete(db);throw err;});dinoMealInit.set(db,p);}
 return dinoMealInit.get(db);
}
async function dinoEatFromBag(req,env,owner){
 let body;try{body=await req.json();}catch(_){return dinoSocialError('Solicitud no válida.');}
 if(!dinoSocialCallId(body?.request))return dinoSocialError('Solicitud no válida.');
 const db=env.DB;
 const pet=await db.prepare("SELECT 1 AS ok FROM pets WHERE telegram_id=? AND birth_at IS NOT NULL").bind(owner).first();
 if(!pet?.ok)return dinoSocialError('Primero crea tu mascota.',403);
 await dinoMealSchema(db);
 const now=Date.now();
 await db.prepare("INSERT INTO pet_play_meals(owner_id,request_id,created_ms) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM pet_wallets WHERE owner_id=?1 AND apples>=1) ON CONFLICT(owner_id,request_id) DO NOTHING").bind(owner,body.request,now).run();
 const receipt=await db.prepare("SELECT created_ms FROM pet_play_meals WHERE owner_id=? AND request_id=?").bind(owner,body.request).first();
 if(!receipt)return dinoSocialError('No quedan manzanas en la mochila. Recoge alguna en el valle.',409);
 if(receipt.created_ms<now-30*60000)return dinoSocialError('Ese intento de comer ha caducado. Pulsa Comer de nuevo.',409);
 const wallet=await db.prepare("SELECT apples,diamonds,stars FROM pet_wallets WHERE owner_id=?").bind(owner).first();
 return dinoSocialJson({ok:true,wallet});
}
