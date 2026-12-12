/* Credit and pickup receipt commit together. Replaying a receipt returns the current wallet. */
const dinoPickupDbReady=new WeakMap();
const DINO_PICKUP_GEMS=new Set([1450,3440,6150,8350,10800,13200].map(x=>'gem:'+x));
const DINO_PICKUP_APPLES=new Set(Array.from({length:100},(_,i)=>260+i*128+(i%3)*17).filter(x=>x<=3900||x>=4320).map(x=>'apple:'+x));
function dinoPickupSchema(db){
 if(!dinoPickupDbReady.has(db)){
  const init=(async()=>{await dinoSocialDb(db);await db.batch([
   db.prepare('CREATE TABLE IF NOT EXISTS pet_wallet_events(owner_id TEXT NOT NULL,event_key TEXT NOT NULL,item TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(owner_id,event_key))')

  ]);})().catch(err=>{dinoPickupDbReady.delete(db);throw err;});
  dinoPickupDbReady.set(db,init);
 }
 return dinoPickupDbReady.get(db);
}
async function dinoPickupRoute(r,e,id){
 if(r.method!=='POST')return dinoSocialError('Método no permitido.',405);
 let b;try{b=await r.json();}catch(_){return dinoSocialError('Recompensa no válida.');}
 const item=b?.item,key=b?.key;
 if(!(item==='apples'&&DINO_PICKUP_APPLES.has(key)||item==='diamonds'&&DINO_PICKUP_GEMS.has(key)))return dinoSocialError('Recompensa no válida.');
 try{
  await dinoPickupSchema(e.DB);
  const [,rec]=await e.DB.batch([
   e.DB.prepare('INSERT OR IGNORE INTO pet_wallets(owner_id) VALUES(?)').bind(id),
   e.DB.prepare('INSERT OR IGNORE INTO pet_wallet_events(owner_id,event_key,item) VALUES(?,?,?)').bind(id,key,item),
   e.DB.prepare('UPDATE pet_wallets SET apples=apples+?,diamonds=diamonds+?,updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND changes()=1').bind(item==='apples'?1:0,item==='diamonds'?1:0,id)
  ]);
  const wallet=await e.DB.prepare('SELECT apples,diamonds,stars FROM pet_wallets WHERE owner_id=?').bind(id).first();
  return dinoSocialJson({ok:true,credited:!!rec.meta?.changes,wallet});
 }catch(_){return dinoSocialError('No se pudo sincronizar la recogida. Reintentando.',503);}
}
