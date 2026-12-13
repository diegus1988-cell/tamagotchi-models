/* The friendship table is authoritative; Telegram is only a best-effort alert. */
async function dinoFriendInbox(req,env,id){
 if(req.method!=='GET')return dinoSocialError('Método no permitido.',405);
 await dinoSocialDb(env.DB);
 const {results}=await env.DB.prepare("SELECT i.public_id AS target,p.name,p.sex,COUNT(*) OVER() AS total FROM pet_friendship f JOIN pet_social_identity i ON i.owner_id=f.requested_by JOIN pets p ON p.telegram_id=i.owner_id WHERE f.status='pending' AND (f.id_a=?1 OR f.id_b=?1) AND f.requested_by<>?1 AND p.birth_at IS NOT NULL ORDER BY f.updated_at DESC,i.public_id LIMIT 32").bind(id).all();
 const rows=results||[];
 return dinoSocialJson({count:rows[0]?.total||0,requests:rows.map(({target,name,sex})=>({target,name,sex}))});
}
const dinoFriendAlertSchemaReady=new WeakMap();
function ensureFriendAlertSchema(db){
 if(!dinoFriendAlertSchemaReady.has(db)){
  const ready=db.prepare('CREATE TABLE IF NOT EXISTS dino_friend_alerts(actor TEXT NOT NULL,recipient TEXT NOT NULL,sent_ms INTEGER NOT NULL,PRIMARY KEY(actor,recipient))').run().catch(e=>{dinoFriendAlertSchemaReady.delete(db);throw e;});
  dinoFriendAlertSchemaReady.set(db,ready);
 }
 return dinoFriendAlertSchemaReady.get(db);
}
async function dinoFriendTelegramNotice(env,sender,recipient,name,now=Date.now()){
 if(!env.BOT_TOKEN)return;
 const db=env.DB;
 await ensureFriendAlertSchema(db);
 const allowed=await db.prepare("INSERT INTO dino_friend_alerts(actor,recipient,sent_ms) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM pet_friendship WHERE id_a=MIN(?1,?2) AND id_b=MAX(?1,?2) AND status='pending' AND requested_by=?1) AND (SELECT COUNT(*) FROM dino_friend_alerts WHERE actor=?1 AND sent_ms>?3-3600000)<12 ON CONFLICT(actor,recipient) DO UPDATE SET sent_ms=excluded.sent_ms WHERE dino_friend_alerts.sent_ms<=excluded.sent_ms-21600000").bind(sender,recipient,now).run();
 if(!allowed.meta?.changes)return;
 const pet=String(name||'Otra mascota').replace(/[\r\n\t]/g,' ').slice(0,40);
 const res=await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{
  method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(8500),
  body:JSON.stringify({chat_id:recipient,text:'🤝 '+pet+' quiere ser tu amigo en Tamagotchi.',
   reply_markup:{inline_keyboard:[[{text:'🔔 Ver solicitud',web_app:{url:'https://tamagotchi-3d.lalibertadmovil.workers.dev/game?inbox=1'}}]]}})
 });
 if(!res.ok)console.warn('friend_notice_unavailable',res.status);
}
