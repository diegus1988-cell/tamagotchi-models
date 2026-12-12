/* Legacy medals were local score, not a balance. Convert the saved amount once
 * per authenticated pet owner. Never use this wallet for Telegram Stars. */
const dinoMedalSchemaReady=new WeakMap();
function dinoMedalSchema(db){
 if(!dinoMedalSchemaReady.has(db)){
  const ready=(async()=>{
   await dinoSocialDb(db);
   await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS dino_medal_conversions(owner_id TEXT PRIMARY KEY,medals INTEGER NOT NULL CHECK(medals BETWEEN 1 AND 10000),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'),
    db.prepare('CREATE TRIGGER IF NOT EXISTS dino_medal_wallet_v1 AFTER INSERT ON dino_medal_conversions BEGIN INSERT INTO pet_wallets(owner_id,stars) VALUES(NEW.owner_id,NEW.medals) ON CONFLICT(owner_id) DO UPDATE SET stars=stars+excluded.stars,updated_at=CURRENT_TIMESTAMP; END')
   ]);
  })().catch(err=>{dinoMedalSchemaReady.delete(db);throw err;});
  dinoMedalSchemaReady.set(db,ready);
 }
 return dinoMedalSchemaReady.get(db);
}
async function dinoConvertMedalRoute(req,env,owner){
 if(req.method!=='POST')return dinoSocialError('Método no permitido.',405);
 let input;try{input=await req.json();}catch(_){return dinoSocialError('Medallas no válidas.');}
 const medals=input?.medals;
 if(!Number.isInteger(medals)||medals<1||medals>10000)return dinoSocialError('Medallas no válidas.');
 const db=env.DB;
 try{
  await dinoMedalSchema(db);
  const rec=await db.prepare('INSERT INTO dino_medal_conversions(owner_id,medals) SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM pets WHERE telegram_id=?1 AND birth_at IS NOT NULL) ON CONFLICT(owner_id) DO NOTHING').bind(owner,medals).run();
  const claim=await db.prepare('SELECT medals FROM dino_medal_conversions WHERE owner_id=?').bind(owner).first();
  if(!claim)return dinoSocialError('Primero conecta tu mascota a Telegram.',409);
  return dinoSocialJson({ok:true,converted:rec.meta?.changes===1?claim.medals:0});
 }catch(_){return dinoSocialError('No se pudieron convertir las medallas. Inténtalo otra vez.',503);}
}
