/* A compact display-only projection of the owner's in-game album. No chat or player names. */
const DINO_MEMORY_DAY=86400000,DINO_MEMORY_FRESH=36*3600000;
const DINO_MEMORY_FAVORITES=Object.freeze({
 ball:'Me encanta jugar a la pelota contigo.',play:'Me gusta inventar juegos contigo.',
 pet:'Me encantan tus mimos.',butterfly:'Me gusta que me acompañes a ver mariposas.',
 rain:'Me gusta acurrucarme contigo cuando llueve.'
});
const DINO_MEMORY_MOMENTS=Object.freeze({
 ball:'jugamos a la pelota',play:'jugamos juntos',pet:'me diste mimos',butterfly:'fuimos a ver mariposas',
 rain:'nos acurrucamos mientras llovía',shelter:'volvimos al refugio para resguardarnos',
 wash:'me diste un baño',eat:'me diste una manzana',drink:'me diste agua',
 sleep:'me acompañaste a la cama',cleanHome:'dejaste mi rincón limpio',medicine:'me cuidaste cuando estaba enfermo',
 'age-1':'llegué a mi etapa juvenil','age-2':'llegué a mi etapa adulta','age-3':'llegué a mi etapa anciana'
});
const DINO_MEMORY_ALBUM=['ball','play','pet','butterfly','rain','shelter','age-1','age-2','age-3'];
const dinoMemoryDay=(now,offset)=>Math.floor((now+offset*60000)/DINO_MEMORY_DAY);
function normalizeDinoMemory(raw,now=Date.now()){
 if(!raw||!Number.isInteger(raw.offset)||raw.offset< -840||raw.offset>840)return null;
 const offset=raw.offset,today=dinoMemoryDay(now,offset),seen=new Map();
 for(const row of Array.isArray(raw.rows)?raw.rows.slice(0,5):[]){
  if(!Array.isArray(row)||!Number.isSafeInteger(row[0])||row[0]>today||row[0]<today-6||!Array.isArray(row[1]))continue;
  const [day,ids]=row,list=seen.get(day)??new Set();
  for(const id of ids.slice(0,8))if(typeof id==='string'&&DINO_MEMORY_ALBUM.includes(id)&&list.size<6)list.add(id);
  if(list.size)seen.set(day,list);
 }
 const rows=[...seen].sort((a,b)=>b[0]-a[0]).slice(0,3).map(([d,ids])=>[d,[...ids]]);
 const x=raw.latest,latest=x&&typeof x.kind==='string'&&Object.hasOwn(DINO_MEMORY_MOMENTS,x.kind)&&Number.isSafeInteger(x.day)&&x.day<=today&&x.day>=today-6?{kind:x.kind,day:x.day}:null;
 const favorite=typeof raw.favorite==='string'&&Object.hasOwn(DINO_MEMORY_FAVORITES,raw.favorite)?raw.favorite:null;
 return {offset,rows,latest,favorite};
}
async function readDinoMemorySnapshot(env,ownerId,now=Date.now()){
 try{
  const result=await env.DB.prepare('SELECT s.payload,s.updated_at FROM pet_display_snapshot s JOIN pets p ON p.telegram_id=s.owner_id WHERE s.owner_id=? AND p.birth_at IS NOT NULL AND s.updated_at>=unixepoch(p.birth_at)*1000').bind(String(ownerId)).first();
  if(!result||!Number.isFinite(result.updated_at)||result.updated_at>now||now-result.updated_at>DINO_MEMORY_FRESH)return null;
  return normalizeDinoMemory(JSON.parse(result.payload).memory,now);
 }catch(_){return null;}
}
function dinoMemoryIntent(text){
 const plain=String(text||'').trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/^¿/,'').trim();
 if(/^\/gustos(?:@\w+)?(?:\s|$)/.test(plain)||/^(que\s+(?:te gusta|prefieres)|cual\s+es\s+tu\s+(?:plan|juego|actividad|costumbre)\s+favorit[oa]|tienes\s+alguna\s+costumbre\s+favorita)\b/.test(plain))return 'favorite';
 if(/^\/recuerdos(?:@\w+)?(?:\s|$)/.test(plain)||/^(que\s+recuerdas|cuentame\s+(?:un\s+recuerdo|lo\s+que\s+hici(?:mos|ste))|que\s+fue\s+lo\s+ultimo|que\s+(?:hicimos|hiciste|has\s+hecho|hemos\s+hecho|habiamos\s+hecho)|como\s+(?:fue|te\s+fue|ha\s+ido)\s+tu\s+dia)\b/.test(plain)){
  if(/\bayer\b/.test(plain))return 'yesterday';
  if(/\bhoy\b/.test(plain)||/\btu dia\b/.test(plain))return 'today';
  return 'recent';
 }
 return null;
}
function dinoMemoryJoin(items){
 return items.length===1?items[0]:items.slice(0,-1).join(', ')+' y '+items.at(-1);
}
function dinoMemoryReply(intent,view,now=Date.now()){
 if(!intent)return null;
 if(!view)return '🐾 No tengo recuerdos recientes sincronizados. Abre Tamagotchi y volvemos a hablar.';
 if(intent==='favorite')return view.favorite?DINO_MEMORY_FAVORITES[view.favorite]+' 💚':'Todavía no tengo una costumbre favorita. Podemos descubrirla juntos.';
 if(intent==='today'||intent==='yesterday'){
  const today=dinoMemoryDay(now,view.offset),day=intent==='today'?today:today-1;
  const album=view.rows.find(([d])=>d===day)?.[1]??[];
  const values=[...new Set([...(view.latest?.day===day?[view.latest.kind]:[]),...album])].map(k=>DINO_MEMORY_MOMENTS[k]);
  if(!values.length)return 'No me aparece ningún momento guardado '+(intent==='today'?'de hoy':'de ayer')+'. Prefiero no inventármelo. 🐾';
  return 'Tengo apuntado que '+dinoMemoryJoin(values.slice(0,3))+'. 💚';
 }
 if(view.latest)return 'Lo último que recuerdo es que '+DINO_MEMORY_MOMENTS[view.latest.kind]+'. 💚';
 const facts=view.rows[0]?.[1]?.map(k=>DINO_MEMORY_MOMENTS[k])??[];
 return facts.length?'Me acuerdo de que '+dinoMemoryJoin(facts.slice(0,3))+'. 💚':'Todavía no tengo ningún momento guardado en el álbum.';
}
function dinoMemoryPrompt(view){
 if(!view)return ' No tienes recuerdos sincronizados del juego. No inventes partidas, mimos, visitas, regalos ni recuerdos a partir de la conversación.';
 const facts=[...new Set([view.latest?.kind,...view.rows.flatMap(([,ids])=>ids)].filter(Boolean))].slice(0,6).map(k=>DINO_MEMORY_MOMENTS[k]);
 return ' Recuerdos registrados del juego: '+(facts.length?facts.join('; '):'ninguno')+'. Gusto que se ha formado: '+(view.favorite?DINO_MEMORY_FAVORITES[view.favorite]:'ninguno confirmado')+
  ' Solo describe como vividos los recuerdos del juego de esta lista. No añadas fechas, lugares, premios, otros jugadores ni detalles no registrados.';
}
function dinoPrivatePetChat(message){return message?.chat?.type==='private'&&message.from?.id!=null&&String(message.chat.id)===String(message.from.id);}
