/*
 * CapuRex's opt-in Telegram Stars store. Insert in worker.js and wire the two
 * functions as documented. Disabled unless merchant support and webhook are ready.
 */
const SHELTER_TERMS='refugios-v1';
const SHELTER_PRODUCTS=Object.freeze({
 golden_lanterns:{title:'Faroles dorados',stars:25},
 crystal_entry:{title:'Umbral de amatista',stars:50},
 starlight_garland:{title:'Guirnalda estelar',stars:75}
});
const SHELTER_DESC='Adorno exterior permanente. No cambia el cuidado ni la progresión.';
const SHELTER_CHECKOUT_GRACE=30*60*1000;
const SHOP_PAYLOAD=/^sh1_[0-9a-f]{32}$/;
const shopSchemas=new WeakMap();let shopWebhookCache;
function shelterSupport(e){
 const name=String(e.SHELTER_SUPPORT_USERNAME||'').replace(/^@/,'');
 return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name)?'@'+name:'';
}
function shelterTerms(e){
 const h=shelterSupport(e);
 return 'Los adornos son compras únicas con Telegram Stars, sin suscripción. Se desbloquean para tu cuenta tras la confirmación del pago y no afectan al cuidado ni a la progresión de Dino. No gastas las estrellas que ganas jugando. Para pagos o reembolsos, usa /paysupport en el bot'+(h?' o escribe a '+h:'')+'. No envíes contraseñas ni códigos.';
}
function shelterShopSchema(db){
 if(!shopSchemas.has(db)){
  const s=db.batch([
   db.prepare("CREATE TABLE IF NOT EXISTS shelter_star_orders (payload TEXT PRIMARY KEY,owner_id TEXT NOT NULL,sku TEXT NOT NULL,stars INTEGER NOT NULL,terms_version TEXT NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending',checkout_id TEXT,charge_id TEXT UNIQUE,paid_at INTEGER,refunded_at INTEGER,CHECK(state IN ('pending','checking','paid','refunded')))"),
   db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS shelter_star_one_paid_v2 ON shelter_star_orders(owner_id,sku) WHERE state='paid'"),
   db.prepare("DROP INDEX IF EXISTS shelter_star_one_held"),
   db.prepare("CREATE INDEX IF NOT EXISTS shelter_star_approval_v2 ON shelter_star_orders(owner_id,sku,expires_at) WHERE state='checking'"),
   db.prepare("CREATE TABLE IF NOT EXISTS shelter_star_receipts (charge_id TEXT PRIMARY KEY,payload TEXT NOT NULL,owner_id TEXT NOT NULL,sku TEXT NOT NULL,stars INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('received','fulfilled','duplicate','refunded')),recorded_at INTEGER NOT NULL,refunded_at INTEGER)"),
   db.prepare("CREATE INDEX IF NOT EXISTS shelter_star_refund_review_v2 ON shelter_star_receipts(owner_id,sku) WHERE state='duplicate'")
  ]).catch(ex=>{shopSchemas.delete(db);throw ex;});shopSchemas.set(db,s);
 }
 return shopSchemas.get(db);
}
async function shelterBot(e,method,data){
 const r=await fetch('https://api.telegram.org/bot'+e.BOT_TOKEN+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(4200)});
 const j=await r.json();if(!r.ok||!j.ok)throw Error('Telegram '+method+' no disponible');
 return j.result;
}
async function shelterReady(e){
 if(e.SHELTER_STARS_ENABLED!=='true'||!e.WEBHOOK_SECRET||!e.BOT_TOKEN||!e.DB||!shelterSupport(e))return false;
 if(shopWebhookCache?.environment===e&&shopWebhookCache.exp>Date.now())return shopWebhookCache.promise;
 const promise=Promise.all([shelterBot(e,'getWebhookInfo',{}),shelterBot(e,'getMe',{})]).then(([info,bot])=>
  typeof bot?.username==='string'&&bot.username.length>0&&'@'+bot.username.toLowerCase()!==shelterSupport(e).toLowerCase()&&
  info.url==='https://tamagotchi-3d.lalibertadmovil.workers.dev/telegram/webhook'&&
  ['message','pre_checkout_query'].every(type=>info.allowed_updates?.includes(type))
 ).catch(()=>false);
 shopWebhookCache={environment:e,exp:Date.now()+25000,promise};return promise;
}
function shelterUserId(raw){return Number.isSafeInteger(raw)&&raw>0?String(raw):null;}
async function shelterAuth(r,e){
 const raw=r.headers.get('x-telegram-init-data')||'';if(!raw||raw.length>8192)return null;
 const issued=Number(new URLSearchParams(raw).get('auth_date'));
 if(!Number.isSafeInteger(issued)||Math.floor(Date.now()/1000)-issued>86400||issued>Date.now()/1000+60)return null;
 try{return shelterUserId((await auth(raw,e.BOT_TOKEN))?.id);}catch(_){return null;}
}
async function shelterShopRoute(r,e,u){
 const path=u.pathname;if(path!=='/api/shelter-shop'&&path!=='/api/shelter-shop/invoice')return null;
 const list=path==='/api/shelter-shop'&&r.method==='GET',buy=path==='/api/shelter-shop/invoice'&&r.method==='POST';
 if(!list&&!buy)return J({ok:false,error:'Método no permitido'},405);
 const user=await shelterAuth(r,e);if(!user)return J({ok:false,enabled:false,error:'Abre CapuRex dentro de Telegram.'},401);
 try{
  const enabled=await shelterReady(e);
  if(list){
   await shelterShopSchema(e.DB);
   const grants=await e.DB.prepare("SELECT sku FROM shelter_star_orders WHERE owner_id=? AND state='paid'").bind(user).all();
   const owned=new Set(grants.results.map(x=>x.sku));
   const review=await e.DB.prepare("SELECT DISTINCT sku FROM shelter_star_receipts WHERE owner_id=? AND state='duplicate'").bind(user).all();
   const refundReview=new Set(review.results.map(x=>x.sku));
   return J({ok:true,enabled,terms_version:SHELTER_TERMS,terms:shelterTerms(e),items:Object.entries(SHELTER_PRODUCTS).map(([id,item])=>({id,...item,description:SHELTER_DESC,owned:owned.has(id),refund_review:refundReview.has(id)}))});
  }
  if(!enabled)return J({ok:false,error:'La tienda todavía no está activa.'},503);
  let b;try{b=await r.json();}catch(_){return J({ok:false,error:'Solicitud no válida.'},400);}
  if(typeof b?.id!=='string'||!Object.hasOwn(SHELTER_PRODUCTS,b.id)||b.terms_version!==SHELTER_TERMS)return J({ok:false,error:'Elige un adorno y acepta las condiciones vigentes.'},400);
  const item=SHELTER_PRODUCTS[b.id];await shelterShopSchema(e.DB);
  const t=Date.now(),payload='sh1_'+crypto.randomUUID().replace(/-/g,'');
  const held=await e.DB.prepare("SELECT state,expires_at FROM shelter_star_orders WHERE owner_id=? AND sku=? AND (state='paid' OR (state='checking' AND expires_at>=?)) ORDER BY state='paid' DESC,expires_at DESC LIMIT 1").bind(user,b.id,t-SHELTER_CHECKOUT_GRACE).first();
  if(held?.state==='paid')return J({ok:false,error:'Ya tienes este adorno.'},409);
  if(held)return J({ok:false,retry_after_seconds:Math.max(1,Math.ceil((held.expires_at+SHELTER_CHECKOUT_GRACE-t)/1000)),error:'Telegram aún no ha confirmado este pago. Si ves un cargo, no pagues otra vez: usa /paysupport.'},409);
  if(await e.DB.prepare("SELECT 1 AS pending FROM shelter_star_receipts WHERE owner_id=? AND sku=? AND state='duplicate' LIMIT 1").bind(user,b.id).first())return J({ok:false,error:'Hay un cargo duplicado pendiente de revisión. Usa /paysupport antes de volver a pagar.'},409);
  await e.DB.prepare('INSERT INTO shelter_star_orders(payload,owner_id,sku,stars,terms_version,expires_at) VALUES(?,?,?,?,?,?)').bind(payload,user,b.id,item.stars,SHELTER_TERMS,t+600000).run();
  const url=await shelterBot(e,'createInvoiceLink',{title:item.title,description:SHELTER_DESC,payload,provider_token:'',currency:'XTR',prices:[{label:item.title,amount:item.stars}]});
  if(typeof url!=='string'||!/^https:\/\/t\.me\/[A-Za-z0-9_+\-$]+(?:\?.*)?$/.test(url))throw Error('Enlace de factura no válido');
  return J({ok:true,invoice_url:url});
 }catch(_){return J({ok:false,error:'La tienda no está disponible ahora. Si ya pagaste, no vuelvas a pagar: usa /paysupport.'},503);}
}
async function shelterStarsWebhook(payload,e,r){
 const pc=payload?.pre_checkout_query,m=payload?.message,payment=m?.successful_payment,refund=m?.refunded_payment;
 const key=pc?.invoice_payload??payment?.invoice_payload??refund?.invoice_payload??'';
 const command=m?.chat?.type==='private'?m.text?.split(/\s+/)[0]?.split('@')[0]:'';
 const own=typeof key==='string'&&SHOP_PAYLOAD.test(key);
 if(!own&&!['/paysupport','/terms'].includes(command))return null;
 if(!e.WEBHOOK_SECRET||r.headers.get('x-telegram-bot-api-secret-token')!==e.WEBHOOK_SECRET)return J({ok:false},403);
 if(command==='/paysupport'||command==='/terms'){
  const support=shelterSupport(e);
  try{
   let review=false;
   const owner=shelterUserId(m.chat?.id);
   if(command==='/paysupport'&&owner){
    try{await shelterShopSchema(e.DB);review=!!await e.DB.prepare("SELECT 1 AS pending FROM shelter_star_receipts WHERE owner_id=? AND state='duplicate' LIMIT 1").bind(owner).first();}catch(_){}
   }
   await shelterBot(e,'sendMessage',{chat_id:m.chat.id,text:command==='/terms'?shelterTerms(e):support?(review?'Tenemos registrado un cargo duplicado pendiente de revisión. ':'')+'Para ayuda con los pagos de CapuRex, escribe a '+support+' con el nombre del adorno y la fecha del recibo. No envíes contraseñas ni códigos.':'Los cobros del refugio aún no están activos.'});
   return J({ok:true});
  }catch(_){return J({ok:false},503);}
 }
 if(pc){
  let ok=false;
  try{
   if(e.SHELTER_STARS_ENABLED==='true'&&shelterSupport(e)&&pc.currency==='XTR'&&typeof pc.id==='string'&&shelterUserId(pc.from?.id)&&Number.isSafeInteger(pc.total_amount)){
    await shelterShopSchema(e.DB);
    const now=Date.now(),owner=shelterUserId(pc.from.id);
    // Single conditional SQL write: concurrent invoices cannot approve during the live lease.
    await e.DB.prepare("UPDATE shelter_star_orders SET state='checking',checkout_id=? WHERE payload=? AND owner_id=? AND stars=? AND expires_at>=? AND state='pending' AND sku<>'tomatoes_pack' AND NOT EXISTS(SELECT 1 FROM shelter_star_orders held WHERE held.owner_id=shelter_star_orders.owner_id AND held.sku=shelter_star_orders.sku AND (held.state='paid' OR (held.state='checking' AND held.expires_at>=?))) AND NOT EXISTS(SELECT 1 FROM shelter_star_receipts held WHERE held.owner_id=shelter_star_orders.owner_id AND held.sku=shelter_star_orders.sku AND held.state='duplicate')").bind(pc.id,key,owner,pc.total_amount,now,now-SHELTER_CHECKOUT_GRACE).run();
    const row=await e.DB.prepare("SELECT owner_id,sku,stars,checkout_id,state,expires_at,EXISTS(SELECT 1 FROM shelter_star_orders h WHERE h.owner_id=o.owner_id AND h.sku=o.sku AND h.state='paid') AS already_paid FROM shelter_star_orders o WHERE o.payload=?").bind(key).first();
    ok=row?.state==='checking'&&row.sku!=='tomatoes_pack'&&!row.already_paid&&row.expires_at+SHELTER_CHECKOUT_GRACE>=now&&row.checkout_id===pc.id&&row.owner_id===owner&&row.stars===pc.total_amount;
   }
  }catch(_){}
  try{
   await shelterBot(e,'answerPreCheckoutQuery',ok?{pre_checkout_query_id:pc.id,ok:true}:{pre_checkout_query_id:pc.id,ok:false,error_message:'No podemos aceptar este pago. Reabre el juego y comprueba el adorno, o usa /paysupport.'});
   return J({ok:true});
  }catch(_){return J({ok:false},503);}
 }
 try{
  await shelterShopSchema(e.DB);
  const event=payment||refund,charge=event?.telegram_payment_charge_id;
  if(event?.currency!=='XTR'||!Number.isSafeInteger(event?.total_amount)||typeof charge!=='string'||!charge||charge.length>256)return J({ok:true});
  const who=m?.chat?.type==='private'?shelterUserId(m.chat.id):null;
  if(!who||(!refund&&shelterUserId(m?.from?.id)!==who))return J({ok:true});
  const result=await shelterRecordReceipt(e.DB,key,who,event.total_amount,charge,!!refund);
  if(result?.beforeReview)console.warn('shelter_stars_duplicate_charge_review');
  if(result?.ok)return J({ok:true});
  console.error('shelter_stars_reconciliation_required');return J({ok:false},503);
 }catch(_){return J({ok:false},503);}
}


// This transaction is driven only by the secret-verified Telegram webhook. A lease
// expiring never deletes evidence of a prior approval or authorizes a client grant.
async function shelterRecordReceipt(db,key,owner,stars,charge,refunded,now=Date.now()){
 const eligible="o.payload=? AND o.owner_id=? AND o.stars=? AND (o.checkout_id IS NOT NULL OR o.charge_id=?) AND o.state IN ('checking','paid','refunded')";
 let written;
 if(refunded){
  await db.batch([
   db.prepare("INSERT INTO shelter_star_receipts(charge_id,payload,owner_id,sku,stars,state,recorded_at,refunded_at) SELECT ?,o.payload,o.owner_id,o.sku,o.stars,'refunded',?,? FROM shelter_star_orders o WHERE "+eligible+" ON CONFLICT(charge_id) DO NOTHING").bind(charge,now,now,key,owner,stars,charge),
   db.prepare("UPDATE shelter_star_receipts SET state='refunded',refunded_at=COALESCE(refunded_at,?) WHERE charge_id=? AND payload=? AND owner_id=? AND stars=?").bind(now,charge,key,owner,stars),
   db.prepare("UPDATE shelter_star_orders SET state='refunded',refunded_at=COALESCE(refunded_at,?) WHERE payload=? AND owner_id=? AND stars=? AND charge_id=? AND state='paid'").bind(now,key,owner,stars,charge)
  ]);
 }else{
  const outputs=await db.batch([
   db.prepare("INSERT INTO shelter_star_receipts(charge_id,payload,owner_id,sku,stars,state,recorded_at,refunded_at) SELECT ?,o.payload,o.owner_id,o.sku,o.stars,CASE WHEN o.charge_id=? AND o.state='paid' THEN 'fulfilled' WHEN o.charge_id=? AND o.state='refunded' THEN 'refunded' ELSE 'received' END,?,CASE WHEN o.charge_id=? THEN o.refunded_at ELSE NULL END FROM shelter_star_orders o WHERE "+eligible+" ON CONFLICT(charge_id) DO NOTHING").bind(charge,charge,charge,now,charge,key,owner,stars,charge),
   db.prepare("UPDATE shelter_star_orders SET state='paid',charge_id=?,paid_at=? WHERE payload=? AND owner_id=? AND stars=? AND state='checking' AND EXISTS(SELECT 1 FROM shelter_star_receipts r WHERE r.charge_id=? AND r.payload=shelter_star_orders.payload AND r.owner_id=shelter_star_orders.owner_id AND r.stars=shelter_star_orders.stars AND r.state='received') AND NOT EXISTS(SELECT 1 FROM shelter_star_orders h WHERE h.owner_id=shelter_star_orders.owner_id AND h.sku=shelter_star_orders.sku AND h.state='paid')").bind(charge,now,key,owner,stars,charge),
   db.prepare("UPDATE shelter_star_receipts SET state=CASE WHEN EXISTS(SELECT 1 FROM shelter_star_orders o WHERE o.payload=shelter_star_receipts.payload AND o.charge_id=shelter_star_receipts.charge_id AND o.state='paid') THEN 'fulfilled' ELSE 'duplicate' END WHERE charge_id=? AND payload=? AND owner_id=? AND stars=? AND state='received'").bind(charge,key,owner,stars)
  ]);
  written=!!outputs?.[0]?.meta?.changes;
 }
 const stored=await db.prepare("SELECT state FROM shelter_star_receipts WHERE charge_id=? AND payload=? AND owner_id=? AND stars=?").bind(charge,key,owner,stars).first();
 return stored?.state&&stored.state!=='received'?{ok:true,beforeReview:written&&stored.state==='duplicate'}:{ok:false};
}
