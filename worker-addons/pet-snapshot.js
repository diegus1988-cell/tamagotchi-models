// Display-only, short-lived context for a player's Telegram bot.
// Never changes gameplay stats, alert scheduling, inventory, or purchases.
const PET_SNAPSHOT_FRESH_MS=6*60000;
const PET_SNAPSHOT_KEYS=['hunger','thirst','clean','energy','happiness'];
const DINO_SNAPSHOT_CONDITIONS=Object.freeze({sick:'🏥 Está enfermo',recovery:'🤍 Se está recuperando',crying:'😢 Está llorando',sad:'🥺 Está triste',bored:'🎾 Está aburrido',dirty:'🫧 Está manchado',odor:'🟢 La casa huele mal',hunger:'🍎 Tiene hambre',thirst:'💧 Tiene sed',cold:'🥶 Tiene frío',hot:'🥵 Tiene calor',tired:'😴 Está cansado',wet:'💦 Está mojado',sleeping:'💤 Está durmiendo'});
function snapshotConditionText(snapshot){
 return (snapshot.conditions??[]).filter(key=>Object.hasOwn(DINO_SNAPSHOT_CONDITIONS,key)).map(key=>DINO_SNAPSHOT_CONDITIONS[key]).join(' · ');
}
function normalizePetSnapshot(input,now=Date.now()){
 if(!input||!['cold','hot','comfortable','unknown'].includes(input.feeling)||!input.meter)return null;
 const conditions=Array.isArray(input.conditions)?[...new Set(input.conditions.slice(0,20).filter(key=>typeof key==='string'&&Object.hasOwn(DINO_SNAPSHOT_CONDITIONS,key)))]:[];
 const meter={};
 for(const k of PET_SNAPSHOT_KEYS){
  const v=input.meter[k];if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>100)return null;
  meter[k]=Math.round(v);
 }
 const memory=typeof normalizeDinoMemory==='function'?normalizeDinoMemory(input.memory,now):null;
 return {feeling:input.feeling,...(memory?{memory}:{}),conditions,indoors:input.indoors===true,wet:input.wet===true,sleeping:input.sleeping===true,sick:input.sick===true,treated:input.sick===true&&input.treated===true,meter};
}
async function readTinyPetSnapshot(request){
 const reader=request.body?.getReader();if(!reader)return null;
 const decoder=new TextDecoder();let size=0,text='';
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2048){await reader.cancel();return null;}text+=decoder.decode(value,{stream:true});}
  return normalizePetSnapshot(JSON.parse(text+decoder.decode()));
 }catch(_){return null;}
}
async function savePetSnapshot(request,env,ownerId){
 const snapshot=await readTinyPetSnapshot(request);
 if(!snapshot)return new Response('Datos no válidos',{status:400});
 const owned=await env.DB.prepare('SELECT birth_at FROM pets WHERE telegram_id=?').bind(ownerId).first();
 if(!owned?.birth_at)return new Response(null,{status:404});
 await env.DB.prepare('CREATE TABLE IF NOT EXISTS pet_display_snapshot(owner_id TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at INTEGER NOT NULL)').run();
 const now=Date.now();
 await env.DB.prepare('INSERT INTO pet_display_snapshot(owner_id,payload,updated_at) VALUES (?,?,?) ON CONFLICT(owner_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at WHERE pet_display_snapshot.updated_at<=excluded.updated_at-5000').bind(ownerId,JSON.stringify(snapshot),now).run();
 return new Response(null,{status:204,headers:{'cache-control':'no-store'}});
}
async function readFreshPetSnapshot(env,ownerId,now=Date.now()){
 try{
  const result=await env.DB.prepare('SELECT s.payload,s.updated_at FROM pet_display_snapshot s JOIN pets p ON p.telegram_id=s.owner_id WHERE s.owner_id=? AND p.birth_at IS NOT NULL AND s.updated_at>=unixepoch(p.birth_at)*1000').bind(String(ownerId)).first();
  if(!result||!Number.isFinite(result.updated_at)||result.updated_at>now||now-result.updated_at>PET_SNAPSHOT_FRESH_MS)return null;
  const snapshot=normalizePetSnapshot(JSON.parse(result.payload),result.updated_at);
  return snapshot?{...snapshot,updatedAt:result.updated_at}:null;
 }catch(_){return null;}
}
function petSnapshotSensation(snapshot){
 return ({cold:'🥶 Tiene frío',hot:'🥵 Tiene calor',comfortable:'🌡️ Está a gusto con la temperatura',unknown:'🌡️ Sensación térmica sin confirmar'})[snapshot.feeling];
}
function petSnapshotText(name,snapshot,now=Date.now()){
 if(!snapshot)return '🐾 No tengo datos recientes de la partida. Abre Tamagotchi en Telegram para actualizar el estado de tu Dino.';
 const m=snapshot.meter,age=Math.max(0,Math.floor((now-snapshot.updatedAt)/60000));
 return ['🦖 '+name+' · Último estado del juego',petSnapshotSensation(snapshot)+(snapshot.wet?' · Está mojado':''),
  (snapshot.indoors?'🏡 A cubierto':'🌿 Al aire libre')+(snapshot.sleeping?' · Durmiendo':'')+(snapshot.sick?(snapshot.treated?' · Recuperándose':' · Está enfermo'):''),
  ...(snapshotConditionText(snapshot)?[snapshotConditionText(snapshot)]:[]),
  '🍎 Hambre: '+(100-m.hunger)+'% · 💧 Sed: '+(100-m.thirst)+'%',
  '🫧 Aseo: '+m.clean+'% · ⚡ Energía: '+m.energy+'% · 💚 Felicidad: '+m.happiness+'%',
  age===0?'Actualizado hace menos de un minuto.':'Actualizado hace '+age+' min.'].join('\n');
}
function isPetSnapshotCommand(message){return String(message?.text||'').trim().split(/\s+/,1)[0].split('@')[0].toLowerCase()==='/estado';}
async function replyWithPetSnapshot(env,message){
 if(message.chat?.type!=='private'||String(message.chat.id)!==String(message.from?.id))return;
 const [snapshot,pet]=await Promise.all([readFreshPetSnapshot(env,message.from.id),env.DB.prepare('SELECT name FROM pets WHERE telegram_id=?').bind(String(message.from.id)).first()]);
 await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:message.chat.id,text:petSnapshotText(pet?.name||'Dino',snapshot)})});
}
function petSnapshotPrompt(snapshot){
 if(!snapshot)return ' No tienes un estado reciente del juego. No inventes si tu Dino está ahora mismo en casa, mojado o con frío o calor.';
 const m=snapshot.meter;
 return ' Estado reciente del juego: '+petSnapshotSensation(snapshot)+(snapshot.indoors?', a cubierto':', al aire libre')+(snapshot.wet?', mojado':'')+(snapshot.sleeping?', dormido':'')+(snapshot.sick?(snapshot.treated?', recuperándose':', enfermo'):', sin enfermedad registrada')+
  (snapshotConditionText(snapshot)?'. También se ve: '+snapshotConditionText(snapshot):'')+'. Saciedad '+m.hunger+', hidratación '+m.thirst+', aseo '+m.clean+', energía '+m.energy+' y felicidad '+m.happiness+' (0 a 100, más alto es mejor). Si preguntan por lo que sientes ahora, usa este estado del juego en vez de las otras cifras.';
}
