/* Social notices default on without overriding saved opt-outs. No chat text is forwarded to the bot. */
const chatAlertDbReady=new WeakMap();
const CHAT_RECENT_KEY='country-chat-recent-v1',CHAT_PENDING_KEY='country-chat-alert-v1';
const CHAT_KEEP_MS=1800000,CHAT_ALERT_GAP_MS=600000,CHAT_BATCH=20;
function dinoChatAlertsSchema(db){
 if(!chatAlertDbReady.has(db)){
  const ready=db.batch([
   db.prepare('CREATE TABLE IF NOT EXISTS dino_chat_alert_subscriptions(owner_id TEXT PRIMARY KEY,room_name TEXT NOT NULL,enabled_ms INTEGER NOT NULL,last_alert_ms INTEGER NOT NULL DEFAULT 0)'),
   db.prepare('CREATE INDEX IF NOT EXISTS dino_chat_alert_room ON dino_chat_alert_subscriptions(room_name,last_alert_ms)'),
   db.prepare('CREATE TABLE IF NOT EXISTS dino_chat_alert_choices(owner_id TEXT PRIMARY KEY,general_enabled INTEGER NOT NULL DEFAULT 1 CHECK(general_enabled IN (0,1)),private_enabled INTEGER NOT NULL DEFAULT 1 CHECK(private_enabled IN (0,1)),last_private_ms INTEGER NOT NULL DEFAULT 0)')
  ]).catch(e=>{chatAlertDbReady.delete(db);throw e;});
  chatAlertDbReady.set(db,ready);
 }
 return chatAlertDbReady.get(db);
}
async function dinoDefaultPlotNotifications(db,id){
 await plotNoticeSchema(db);
 await db.prepare('INSERT OR IGNORE INTO pet_plot_notice_settings(owner_id,enabled) VALUES(?,1)').bind(id).run();
}
async function dinoChatAlertSettings(req,env,id){
 if(req.method!=='GET'&&req.method!=='POST')return dinoSocialError('Método no permitido.',405);
 const db=env.DB,room=dinomundoCountryRoom(req),now=Date.now();
 await dinoChatAlertsSchema(db);
 if(req.method==='POST'){
  let data;try{data=await req.json();}catch(_){return dinoSocialError('Opción no válida.');}
  const keys=data&&typeof data==='object'?Object.keys(data):[];
  if(!keys.length||keys.some(k=>!['enabled','private_enabled'].includes(k)||typeof data[k]!=='boolean'))return dinoSocialError('Opción no válida.');
  const g=typeof data.enabled==='boolean'?Number(data.enabled):null,p=typeof data.private_enabled==='boolean'?Number(data.private_enabled):null;
  const ops=[db.prepare('INSERT INTO dino_chat_alert_choices(owner_id,general_enabled,private_enabled) VALUES(?1,COALESCE(?2,1),COALESCE(?3,1)) ON CONFLICT(owner_id) DO UPDATE SET general_enabled=COALESCE(?2,general_enabled),private_enabled=COALESCE(?3,private_enabled)').bind(id,g,p)];
  if(g===1)ops.push(db.prepare('INSERT INTO dino_chat_alert_subscriptions(owner_id,room_name,enabled_ms) VALUES(?,?,?) ON CONFLICT(owner_id) DO UPDATE SET room_name=excluded.room_name,enabled_ms=excluded.enabled_ms').bind(id,room,now));
  await db.batch(ops);
 }
 await db.prepare('INSERT INTO dino_chat_alert_subscriptions(owner_id,room_name,enabled_ms) SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM dino_chat_alert_choices WHERE owner_id=?1 AND general_enabled=0) ON CONFLICT(owner_id) DO NOTHING').bind(id,room,now).run();
 await dinoDefaultPlotNotifications(db,id);
 const choice=await db.prepare('SELECT general_enabled,private_enabled FROM dino_chat_alert_choices WHERE owner_id=?').bind(id).first();
 const row=await db.prepare('SELECT room_name FROM dino_chat_alert_subscriptions WHERE owner_id=?').bind(id).first();
 return dinoSocialJson({enabled:choice?.general_enabled!==0,private_enabled:choice?.private_enabled!==0,country:dinomundoRoomCountry(row?.room_name||room)});
}
async function dinoPrivateTelegramNotice(env,recipient,now=Date.now()){
 if(!env.BOT_TOKEN||!recipient)return;
 const db=env.DB;await dinoChatAlertsSchema(db);
 const take=await db.prepare("INSERT INTO dino_chat_alert_choices(owner_id,last_private_ms) SELECT ?1,?2 WHERE COALESCE((SELECT allow_invites FROM pet_social_settings WHERE owner_id=?1),1)=1 ON CONFLICT(owner_id) DO UPDATE SET last_private_ms=excluded.last_private_ms WHERE private_enabled=1 AND last_private_ms<=excluded.last_private_ms-45000").bind(recipient,now).run();
 if(!take.meta?.changes)return;
 const result=await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{
  method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(6000),
  body:JSON.stringify({chat_id:recipient,text:'🔒 Tienes un mensaje privado nuevo en Tamagotchi.',
   reply_markup:{inline_keyboard:[[{text:'Abrir chat privado',web_app:{url:'https://tamagotchi-3d.lalibertadmovil.workers.dev/game?private=1'}}]]}})
 });
 if(!result.ok)console.warn('private_chat_notice_unavailable',result.status);
}
async function dinoRecentCountryChat(room,ws,peer){
 if(peer.countryWorld!==true||!peer._id||!dinomundoIsCountryRoom(peer.worldName))return;
 const now=Date.now();if(now-(peer.lastChatHistory||0)<1500)return;
 ws.serializeAttachment({...peer,lastChatHistory:now});
 const recent=(await room.ctx.storage.get(CHAT_RECENT_KEY)||[]).filter(m=>m.at>now-CHAT_KEEP_MS);
 dinoGameSend(ws,{type:'country_chat_recent',messages:recent});
}
async function dinoScheduleChatAlarm(storage,at){
 const already=await storage.getAlarm();
 if(already===null||already>at)await storage.setAlarm(at);
}
async function dinoStoreCountryChat(room,peer,msg){
 if(peer.countryWorld!==true||!peer._id||!dinomundoIsCountryRoom(peer.worldName))return;
 const storage=room.ctx.storage;
 await storage.transaction(async txn=>{
  const recent=(await txn.get(CHAT_RECENT_KEY)||[]).filter(m=>m.at>msg.at-CHAT_KEEP_MS);
  recent.push(msg);recent.sort((a,b)=>a.at-b.at);await txn.put(CHAT_RECENT_KEY,recent.slice(-25));
  const pending=await txn.get(CHAT_PENDING_KEY);
  if(!pending||pending.at<=msg.at)await txn.put(CHAT_PENDING_KEY,{id:msg.id,actor:peer._id,room:peer.worldName,at:msg.at});
 });
 await dinoScheduleChatAlarm(storage,Date.now()+2200);
}
async function dinoCountryChatAlarm(room){
 const storage=room.ctx.storage,db=room.env.DB,now=Date.now();
 const pending=await storage.get(CHAT_PENDING_KEY);
 let count=0;
 if(pending&&room.env.BOT_TOKEN&&now-pending.at<300000&&dinomundoIsCountryRoom(pending.room)){
  await dinoChatAlertsSchema(db);
  const {results}=await db.prepare('UPDATE dino_chat_alert_subscriptions SET last_alert_ms=?1 WHERE owner_id IN (SELECT sub.owner_id FROM dino_chat_alert_subscriptions sub WHERE sub.room_name=?2 AND sub.owner_id<>?3 AND NOT EXISTS(SELECT 1 FROM dino_chat_alert_choices pref WHERE pref.owner_id=sub.owner_id AND pref.general_enabled=0) AND enabled_ms<=?4 AND last_alert_ms<?4 AND last_alert_ms<=?1-?5 ORDER BY last_alert_ms,owner_id LIMIT ?6) RETURNING owner_id').bind(now,pending.room,pending.actor,pending.at,CHAT_ALERT_GAP_MS,CHAT_BATCH).all();
  const recipients=results||[];count=recipients.length;
  await Promise.allSettled(recipients.map(({owner_id})=>fetch('https://api.telegram.org/bot'+room.env.BOT_TOKEN+'/sendMessage',{
   method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(6000),
   body:JSON.stringify({chat_id:owner_id,text:'💬 Hay actividad nueva en el chat general de tu mundo en Tamagotchi.',
    reply_markup:{inline_keyboard:[[{text:'💬 Abrir chat general',web_app:{url:'https://tamagotchi-3d.lalibertadmovil.workers.dev/game?chat=1'}}]]}})
  })));
 }
 const next=await storage.transaction(async txn=>{
  const latest=await txn.get(CHAT_PENDING_KEY);
  const more=!!latest&&(latest.id!==pending?.id||count===CHAT_BATCH);
  if(latest&&!more)await txn.delete(CHAT_PENDING_KEY);
  const recent=await txn.get(CHAT_RECENT_KEY)||[],kept=recent.filter(m=>m.at>now-CHAT_KEEP_MS);
  if(kept.length<recent.length){if(kept.length)await txn.put(CHAT_RECENT_KEY,kept);else await txn.delete(CHAT_RECENT_KEY);}
  return more?now+1400:kept.length?kept[0].at+CHAT_KEEP_MS:null;
 });
 if(next!==null)await dinoScheduleChatAlarm(storage,next);
}
